import {
  ChannelType,
  ChannelFlags,
  Client,
  PermissionFlagsBits as Permission,
  REST,
  Routes,
  type APIMessage,
  type APIThreadChannel
} from 'discord.js';
import { discordToken } from './install.js';
import type { Config } from './config.js';
import { discordNotFound } from './chat.js';
import { InvalidPipelinePlan, RejectedForumPost, UnconfirmedPlanPost, type PipelineForum } from './pipeline-planner.js';

type Threads = { threads: APIThreadChannel[]; has_more?: boolean };

export function discordPlanPublisher(client: Client, config: Config): PipelineForum {
  // Forum-post creation has no documented idempotency key, so this client makes one attempt and a
  // transport error is settled by the lookup below.
  const writes = new REST({ retries: 0 });
  const destination = async (channel: string, launcher: string) => {
    const origin = await client.channels.fetch(channel, { force: true });
    if (
      origin?.type !== ChannelType.PublicThread ||
      origin.guildId !== config.guildId ||
      origin.parentId !== config.boardForumId
    )
      {throw new InvalidPipelinePlan('The original planning post is unavailable.');}
    const forum = await client.channels.fetch(origin.parentId!, { force: true });
    if (forum?.type !== ChannelType.GuildForum) throw new InvalidPipelinePlan('The task forum is unavailable.');
    const bot = client.user!.id;
    const members = await Promise.all(
      [...new Set([launcher, bot])].map((user) => forum.guild.members.fetch({ user, force: true }))
    );
    await forum.guild.roles.fetch();
    if (
      !members.every(
        (m) =>
          !m.isCommunicationDisabled() &&
          forum
            .permissionsFor(m)
            .has([
              Permission.ViewChannel,
              Permission.ReadMessageHistory,
              Permission.SendMessages,
              Permission.SendMessagesInThreads
            ])
      )
    )
      {throw new InvalidPipelinePlan('The launcher and the bot need permission to create posts in this forum.');}
    const tags = forum.availableTags
      .filter(
        (tag) =>
          origin.appliedTags.includes(tag.id) &&
          (!tag.moderated || members.every((m) => forum.permissionsFor(m).has(Permission.ManageThreads)))
      )
      .map((tag) => tag.id);
    if (forum.flags.has(ChannelFlags.RequireTag) && !tags.length)
      {throw new InvalidPipelinePlan('The original post needs a forum tag the launcher and bot can apply.');}
    return { origin, forum, bot, tags };
  };
  return {
    check: async (origin, launcher) => {
      await destination(origin, launcher);
    },
    publish: async (step, begin, authorize) => {
      const { origin, forum, bot, tags } = await destination(step.origin, step.launcher);
      const body = step.marker + '\nReplies in this post are recorded in the task work log.';
      const content = 'Diswarm ' + body;
      const knownStarters = new Set([content, 'Agent Disboard ' + body, 'Discordex ' + body]);
      const eligible = (t: APIThreadChannel) =>
        t.type === ChannelType.PublicThread &&
        t.guild_id === config.guildId &&
        t.parent_id === forum.id &&
        t.owner_id === bot &&
        BigInt(t.id) > BigInt(step.origin);
      const matches = async (t: APIThreadChannel) => {
        if (!eligible(t)) return false;
        let m: APIMessage;
        try {
          m = (await client.rest.get(Routes.channelMessage(t.id, t.id))) as APIMessage;
        } catch (e) {
          if (discordNotFound(e, 10008) || discordNotFound(e, 10003)) return false;
          throw e;
        }
        return m.author.id === bot && m.id === t.id && m.channel_id === t.id && knownStarters.has(m.content);
      };
      await authorize();
      // Obtain the configured bot credential before recording an attempt.
      const token = client.token ?? discordToken();
      if (!token) throw new Error('The forum publisher is disconnected.');
      if (begin()) {
        let t: APIThreadChannel;
        try {
          t = (await writes.setToken(token).post(Routes.threads(forum.id), {
            body: {
              name: step.title,
              applied_tags: tags,
              message: {
                content,
                allowed_mentions: { parse: [] },
                ...(step.buttons?.length
                  ? {
                      components: [
                        {
                          type: 1,
                          components: step.buttons.map((b) => ({
                            type: 2,
                            style: 2,
                            label: b.label,
                            custom_id: b.id
                          }))
                        }
                      ]
                    }
                  : {})
              }
            }
          })) as APIThreadChannel;
        } catch (e) {
          const status = (e as { status?: number }).status;
          if (status && status >= 400 && status < 500 && ![408,425,429].includes(status))
            {throw new RejectedForumPost('Discord rejected the forum post (HTTP ' + status + ').');}
          throw e;
        }
        if (!(await matches(t))) throw new Error('Discord has not confirmed the planned post’s starter.');
        return t.id;
      }
      // Names can be edited. Match the bot's exact starter in active and archived public posts.
      const found = new Set<string>();
      const scan = async (threads: APIThreadChannel[]) => {
        for (const t of threads) if (await matches(t)) found.add(t.id);
      };
      await scan(((await client.rest.get(Routes.guildActiveThreads(config.guildId))) as Threads).threads);
      let before: string | undefined;
      for (;;) {
        const query = new URLSearchParams({ limit: '100' });
        if (before) query.set('before', before);
        const page = (await client.rest.get(Routes.channelThreads(forum.id, 'public'), { query })) as Threads;
        await scan(page.threads);
        const last = page.threads.at(-1)?.thread_metadata?.archive_timestamp;
        if (!page.has_more || (last && origin.createdTimestamp && Date.parse(last) < origin.createdTimestamp)) break;
        if (!last || last === before) throw new Error('Discord archive lookup returned an incomplete page.');
        before = last;
      }
      if (found.size > 1) throw new InvalidPipelinePlan('More than one forum post matches this planned task.');
      const id = found.values().next().value;
      if (!id)
        {throw new UnconfirmedPlanPost(
          'Planned forum post creation is unconfirmed. Checking its original starter again.'
        );}
      return id;
    }
  };
}
