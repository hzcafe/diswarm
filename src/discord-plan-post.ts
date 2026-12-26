import {
  ChannelType,
  ChannelFlags,
  type Client,
  type ForumChannel,
  type GuildMember,
  PermissionFlagsBits as Permission,
  REST,
  Routes,
  type APIThreadChannel
} from 'discord.js';
import { discordToken } from './install.js';
import type { Config } from './config.js';
import { discordNotFound, discordStatus } from './chat.js';
import { InvalidPipelinePlan, RejectedForumPost, UnconfirmedPlanPost, type PipelineForum } from './pipeline-planner.js';

type Threads = { threads: APIThreadChannel[]; has_more?: boolean };
type Step = Parameters<PipelineForum['publish']>[0];
interface Publisher { client: Client; config: Config; writes: REST }
type Destination = Awaited<ReturnType<typeof destination>>;
interface Starter { id: string; channel_id: string; author: { id: string }; content: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
function isThread(value: unknown): value is APIThreadChannel {
  return isRecord(value) && typeof value.id === 'string' && typeof value.type === 'number';
}
function isThreads(value: unknown): value is Threads {
  return isRecord(value) && Array.isArray(value.threads) && value.threads.every(isThread);
}
function isStarter(value: unknown): value is Starter {
  return isRecord(value) && typeof value.id === 'string' && typeof value.channel_id === 'string'
    && isRecord(value.author) && typeof value.author.id === 'string' && typeof value.content === 'string';
}
async function threadList(client: Client, route: `/${string}`, query?: URLSearchParams) {
  const page: unknown = await client.rest.get(route, query ? { query } : {});
  if (!isThreads(page)) throw new Error('Discord archive lookup returned an incomplete page.');
  return page;
}

const postRights = [Permission.ViewChannel, Permission.ReadMessageHistory, Permission.SendMessages, Permission.SendMessagesInThreads];

async function postingMembers(client: Client, forum: ForumChannel, launcher: string) {
  if (!client.user) throw new Error('The forum publisher is disconnected.');
  const bot = client.user.id;
  const members = await Promise.all(
    [...new Set([launcher, bot])].map((user) => forum.guild.members.fetch({ user, force: true }))
  );
  await forum.guild.roles.fetch();
  if (!members.every(m => !m.isCommunicationDisabled() && forum.permissionsFor(m).has(postRights)))
    {throw new InvalidPipelinePlan('The launcher and the bot need permission to create posts in this forum.');}
  return { bot, members };
}

function applicableTags(forum: ForumChannel, applied: string[], members: GuildMember[]) {
  const tags = forum.availableTags
    .filter(tag => applied.includes(tag.id) &&
      (!tag.moderated || members.every(m => forum.permissionsFor(m).has(Permission.ManageThreads))))
    .map(tag => tag.id);
  if (forum.flags.has(ChannelFlags.RequireTag) && !tags.length)
    {throw new InvalidPipelinePlan('The original post needs a forum tag the launcher and bot can apply.');}
  return tags;
}

async function destination({ client, config }: Publisher, channel: string, launcher: string) {
  const origin = await client.channels.fetch(channel, { force: true });
  if (origin?.type !== ChannelType.PublicThread || origin.guildId !== config.guildId || !origin.parentId || origin.parentId !== config.boardForumId)
    {throw new InvalidPipelinePlan('The original planning post is unavailable.');}
  const forum = await client.channels.fetch(origin.parentId, { force: true });
  if (forum?.type !== ChannelType.GuildForum) throw new InvalidPipelinePlan('The task forum is unavailable.');
  const { bot, members } = await postingMembers(client, forum, launcher);
  return { origin, forum, bot, tags: applicableTags(forum, origin.appliedTags, members) };
}

interface Search { publisher: Publisher; place: Destination; step: Step; knownStarters: Set<string> }

function eligible({ publisher, place, step }: Search, t: APIThreadChannel) {
  return t.type === ChannelType.PublicThread && t.guild_id === publisher.config.guildId && t.parent_id === place.forum.id &&
    t.owner_id === place.bot && BigInt(t.id) > BigInt(step.origin);
}

async function matches(search: Search, t: APIThreadChannel) {
  if (!eligible(search, t)) return false;
  let m: unknown;
  try {
    m = await search.publisher.client.rest.get(Routes.channelMessage(t.id, t.id));
  } catch (e) {
    if (discordNotFound(e, 10008) || discordNotFound(e, 10003)) return false;
    throw e;
  }
  return isStarter(m) && m.author.id === search.place.bot && m.id === t.id && m.channel_id === t.id && search.knownStarters.has(m.content);
}

function starterButtons(step: Step) {
  if (!step.buttons?.length) return {};
  return { components: [{ type: 1, components: step.buttons.map(b => ({ type: 2, style: 2, label: b.label, custom_id: b.id })) }] };
}

async function createPost(search: Search, token: string, content: string) {
  const { publisher, place, step } = search;
  let t: unknown;
  try {
    t = await publisher.writes.setToken(token).post(Routes.threads(place.forum.id), {
      body: { name: step.title, applied_tags: place.tags, message: { content, allowed_mentions: { parse: [] }, ...starterButtons(step) } }
    });
  } catch (e) {
    const status = discordStatus(e);
    if (status && status >= 400 && status < 500 && ![408, 425, 429].includes(status))
      {throw new RejectedForumPost('Discord rejected the forum post (HTTP ' + status + ').');}
    throw e;
  }
  if (!isThread(t) || !(await matches(search, t))) throw new Error('Discord has not confirmed the planned post’s starter.');
  return t.id;
}

function archiveDone(page: Threads, last: string | undefined, created: number | null) {
  return !page.has_more || Boolean(last && created && Date.parse(last) < created);
}

// Names can be edited. Match the bot's exact starter in active and archived public posts.
async function findPost(search: Search) {
  const { client, config } = search.publisher;
  const found = new Set<string>();
  const scan = async (threads: APIThreadChannel[]) => {
    for (const t of threads) if (await matches(search, t)) found.add(t.id);
  };
  await scan((await threadList(client, Routes.guildActiveThreads(config.guildId))).threads);
  let before: string | undefined;
  for (;;) {
    const query = new URLSearchParams({ limit: '100' });
    if (before) query.set('before', before);
    const page = await threadList(client, Routes.channelThreads(search.place.forum.id, 'public'), query);
    await scan(page.threads);
    const last = page.threads.at(-1)?.thread_metadata?.archive_timestamp;
    if (archiveDone(page, last, search.place.origin.createdTimestamp)) break;
    if (!last || last === before) throw new Error('Discord archive lookup returned an incomplete page.');
    before = last;
  }
  if (found.size > 1) throw new InvalidPipelinePlan('More than one forum post matches this planned task.');
  const id = found.values().next().value;
  if (!id) throw new UnconfirmedPlanPost('Planned forum post creation is unconfirmed. Checking its original starter again.');
  return id;
}

export function discordPlanPublisher(client: Client, config: Config): PipelineForum {
  // Forum-post creation has no documented idempotency key, so this client makes one attempt and a
  // transport error is settled by the lookup below.
  const publisher: Publisher = { client, config, writes: new REST({ retries: 0 }) };
  return {
    check: async (origin, launcher) => {
      await destination(publisher, origin, launcher);
    },
    publish: async (step, begin, authorize) => {
      const place = await destination(publisher, step.origin, step.launcher);
      const body = step.marker + '\nReplies in this post are recorded in the task work log.';
      const content = 'Diswarm ' + body;
      const search: Search = { publisher, place, step, knownStarters: new Set([content, 'Agent Disboard ' + body, 'Discordex ' + body]) };
      await authorize();
      // Obtain the configured bot credential before recording an attempt.
      const token = client.token ?? discordToken();
      if (!token) throw new Error('The forum publisher is disconnected.');
      return begin() ? createPost(search, token, content) : findPost(search);
    }
  };
}
