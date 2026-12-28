import { ChannelType, MessageFlags, type Client } from 'discord.js';
import { BoardService } from '../../src/board-service.js';
import { DiscordAdapter } from '../../src/discord.js';
import { discordBoardAccess } from '../../src/discord-inbox-access.js';
import { Store } from '../../src/store.js';
import { alice, type discord, forum, guild, other, owner } from './forum.js';

type Button = {
  label: string; custom_id?: string; url?: string;
  options?: Array<{ label: string; value: string }>; max_values?: number;
};
type Response = {
  content: string; flags?: number; allowedMentions?: { parse: string[] };
  embeds?: Array<{ description?: string }>; modal?: string; value?: string;
  components?: Array<{ toJSON: () => { components: Button[] } }>;
};
const config = {
  guildId: guild, boardForumId: forum, channelId: 'parent', allowedUserIds: [owner, other], approverUserIds: [], boardOperatorUserIds: [other],
  stateDir: '/unused', projectRoots: [], socketPath: '/unused', autoDiscover: false
};

export function phone(d: ReturnType<typeof discord>, { bot = alice, path = ':memory:', allowAnswers = false, forumPlanPublishers = [] as string[], forumQuestionOwners = {}, boardNotes = true, channelId: origin = forum } = {}) {
  const store = new Store(path);
  const access = { member: true, bot: true, locked: false, muted: '' };
  const group = {
    members: { fetch: async ({ user }: { user: string }) => ({ id: user, isCommunicationDisabled: () => access.muted === user }) },
    roles: { fetch: async () => [] }
  };
  const client = {
    user: { id: bot },
    channels: { fetch: async (id: string) => {
      if (id === forum) {return { id, guildId: guild, guild: group, type: ChannelType.GuildForum, name: 'Pilot',
        permissionsFor: ({ id: actor }: { id: string }) => ({ has: () => actor === bot ? access.bot : access.member }) };}
      const post = d.posts.get(id)?.thread;
      return post && { ...post, guild: group, parentId: post.parent_id, guildId: post.guild_id,
        archived: post.thread_metadata.archived, locked: access.locked,
        messages: { fetch: async ({ message }: { message: string }) =>
          d.posts.get(id)?.messages.some(m => m.id === message) && { id: message, channelId: id } } };
    } }
  };
  const board = new BoardService({ store, forum, flush: () => {}, config, discordAccess: discordBoardAccess(client as unknown as Client, config) });
  const adapter = new DiscordAdapter({ ...config, sessionForumId: config.boardForumId, forumPlanPublishers, forumQuestionOwners, boardNotes }, store, board);
  const rest = d.api(bot);
  if (!allowAnswers) rest.post = async () => { throw new Error('Unexpected public write'); };
  const interact = async (control = 'forum', member = owner, ephemeral = true, data?: string | string[] | { channelId: string } | { fields: Record<string,string> }) => {
    const fields = typeof data === "object" && "fields" in data ? data.fields : undefined;
    const value = fields ? "" : typeof data === 'string' ? data : undefined;
    const channelId = typeof data === "object" && "channelId" in data ? data.channelId : origin;
    const values = Array.isArray(data) ? data : undefined;
    let reply: Response | undefined; let deferred = 0; let updates = 0;
    const slash = !control.startsWith('dx:');
    const respond = async (response: Response) => { reply = response; };
    await (adapter as unknown as { interact: (input: unknown) => Promise<void> }).interact({
      client: { rest }, commandName: 'diswarm', guildId: guild, user: { id: member }, channelId, customId: control,
      message: { flags: { has: (flag: MessageFlags) => ephemeral && flag === MessageFlags.Ephemeral } },
      isChatInputCommand: () => slash, isButton: () => !slash && value === undefined && !values,
      isStringSelectMenu: () => !!values, values,
      isModalSubmit: () => value !== undefined, isFromMessage: () => true, fields: { getTextInputValue: (name:string) => fields ? fields[name] ?? "" : value },
      showModal: async (modal: { toJSON: () => { custom_id: string; title: string; components: Array<{ components: Array<{ value?: string }> }> } }) => {
        const form = modal.toJSON();
        await respond({ content: form.title, modal: form.custom_id, value: form.components[0]?.components[0]?.value });
      },
      options: { getSubcommandGroup: () => 'board', getSubcommand: () => 'inbox', getString: () => control },
      deferReply: async ({ flags }: Response) => { deferred = flags ?? 0; },
      deferUpdate: async () => { updates++; }, reply: respond, editReply: respond
    });
    if (!reply) throw new Error('No response from the Discord interaction');
    const buttons = reply.components?.flatMap(row => row.toJSON().components) ?? [];
    const press = (name: string) => {
      const id = buttons.find(b => b.label === name)?.custom_id;
      if (!id) throw new Error('Missing ' + name + ' button in ' + reply?.content);
      return id;
    };
    const menu = buttons.find(c => c.options);
    const select = (...labels: string[]) => {
      if (!menu?.custom_id) throw new Error('Missing menu in ' + reply?.content);
      const picked = labels.map(name => {
        const option = menu.options?.find(item => item.label === name);
        if (!option) throw new Error('Missing ' + name + ' option');
        return option.value;
      });
      return [menu.custom_id, member, ephemeral, picked] as const;
    };
    return { ...reply, buttons, press, menu, select, deferred, updates };
  };
  return { board, store, access, interact, rest, async [Symbol.asyncDispose]() { await adapter.close(); store.close(); } };
}
