import { randomBytes } from 'node:crypto';
import { ChannelType, type Client } from 'discord.js';
import { BoardService } from '../../src/board-service.js';
import { defaultInbox } from '../../src/board-decisions.js';
import { discordBoardAccess } from '../../src/discord-inbox-access.js';
import { Store } from '../../src/store.js';

export const owner = '110000000000000001'; export const bot = '110000000000000002'; export const moderator = '110000000000000003';
export const forum = '220000000000000001';
const config = { guildId: 'guild', boardForumId: forum, allowedUserIds: [owner, moderator], boardOperatorUserIds: [moderator] };
const immediate = async (_route: string) => {};

export function inboxFixture(serial = false) {
  const store = new Store(':memory:');
  const requests: string[] = [];
  const denied = new Set<string>();
  let active = 0; let peak = 0;
  let onRead = immediate;
  const request = async (route: string) => {
    requests.push(route);
    peak = Math.max(peak, ++active);
    try { await onRead(route); }
    finally { active--; }
  };
  const guild = {
    members: { fetch: async ({ user, force }: { user: string; force: boolean }) => {
      if (!force) throw new Error('Expected a live member lookup');
      await request('member/' + user);
      return { id: user, isCommunicationDisabled: () => false };
    } },
    roles: { fetch: () => request('roles') }
  };
  const parent = { id: forum, guild, guildId: config.guildId, name: 'Design', type: ChannelType.GuildForum,
    permissionsFor: ({ id }: { id: string }) => ({ has: () => !denied.has(id) }) };
  const posts = new Map<string, { id: string; name: string; guildId: string; parentId: string; type: ChannelType }>();
  const client = {
    user: { id: bot },
    channels: { fetch: async (id: string, options: { force: boolean }) => {
      if (!options.force) throw new Error('Expected a live channel lookup');
      await request(id);
      if (id === forum) return parent;
      const post = posts.get(id);
      return post ? { ...post, guild } : null;
    } }
  };
  const access = discordBoardAccess(client as unknown as Client, config);
  const board = new BoardService({ store, forum, flush: () => {}, config: { ...config, projectRoots: [] },
    discordAccess: serial ? (member, channel, mode, message) => access(member, channel, mode, message) : access });
  const token = randomBytes(32).toString('base64url');
  const { agent } = board.decisions.pair(token, owner, 'author');
  const add = async (name: string) => {
    const channel = String(BigInt(forum) + BigInt(posts.size + 1));
    posts.set(channel, { id: channel, name, guildId: config.guildId, parentId: forum, type: ChannelType.PublicThread });
    const task = board.act('discord:' + owner, 'task-' + channel,
      { action: 'create', text: name, needs: [], channel, recordAfter: '100' });
    const grant = await board.decisions.link(owner, agent, channel, 'link-' + channel);
    return { task: task.id, channel, grant: grant.grantId };
  };
  const propose = (task: string, title: string, sources: Array<{ task: string; seq: number }> = [], version?: number) =>
    board.decisions.proposal(token, task, 'preview', { title, choices: ['First frame', 'No preview'], sources: [], details: { sources }, version });
  return {
    board, agent, posts, requests, denied, add, propose,
    get peak() { return peak; },
    reset(hook = immediate) { onRead = hook; requests.length = peak = 0; },
    async seed(count: number) {
      for (let i = 0; i < count; i++) {
        const { task } = await add('Post ' + String(count - i).padStart(3, '0'));
        await propose(task, 'Question ' + i);
      }
    },
    page: (page = 0) => board.decisions.page(owner, { ...defaultInbox, sort: 'channel', page }),
    async [Symbol.asyncDispose]() { await board.close(); store.close(); }
  };
}
