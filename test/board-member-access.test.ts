import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { MessageType, type Interaction, type Message, type ThreadChannel } from 'discord.js';
import { fixture, alice, bob, forum, config } from './board-navigation-fixture.js';
import { verifyMemberAccess } from '../scripts/swarm-member-access-fixture.js';
import { BoardInbox } from '../src/board-inbox.js';
import { DiscordBoardReactions } from '../src/discord-reactions.js';
import { DiscordAdapter } from '../src/discord.js';
import type { Bridge } from '../src/bridge.js';

const operator = '333333333333333333';
  const cfg = {
    ...config,
    channelId: 'sessions',
    boardDirectMessages: true,
    allowedUserIds: [alice, bob, operator],
    boardOperatorUserIds: [operator, alice]
  };
type InboxMessage = {
  id: string;
  author: { id: string };
  guildId: string;
  channelId: string;
  channel: unknown;
  attachments: Map<string, unknown>;
  type: MessageType;
  content: string;
  editedTimestamp: number | null;
};
const snow = (ms: number, serial = 0) => String(((BigInt(ms) - 1420070400000n) << 22n) | BigInt(serial));

test('a saved panel keeps its kind and audience across a restart', async () => {
  const f = fixture(undefined, cfg);
  try {
    const actor = 'discord:' + alice;
    const panel = { kind: 'memberAccessList', after: bob } as const;
    const token = f.board.browser.save(actor, forum, panel);
    await f.restart();
    const browser = f.board.browser;
    expect(browser.load(actor, forum, token, 'Reopen members', 'memberAccess', 'memberAccessList')).toEqual(panel);
    expect(() => browser.load(actor, forum, token, 'Reopen editor', 'editor')).toThrow('Reopen editor');
    for (const [member, channel] of [['discord:' + bob, forum], [actor, 'another-channel']] as const) {
      expect(() => browser.load(member, channel, token, 'Reopen editor', 'editor')).toThrow('This view is unavailable');
    }
    f.store.db.query('UPDATE board_browser_controls SET expires = 0 WHERE token = ?').run(token);
    expect(() => browser.load(actor, forum, token, 'Reopen members', 'memberAccessList')).toThrow('This view is unavailable');
  } finally {
    await f.close();
  }
});

test('member suspension cascades through worker credentials and controls, preserves independent disables and persists across restart', async () => {
  const f = fixture(undefined, cfg);
  try {
    const key = join(f.dir, 'primary.key');
      const disabled = join(f.dir, 'disabled.key');
      const other = join(f.dir, 'other.key');
    const { agent } = await f.run('pair', alice, 'primary', '--credential-file', key);
    const sibling = await f.run('pair', alice, 'disabled', '--credential-file', disabled);
    await f.run('pair', bob, 'other', '--credential-file', other);
    const disable = await f.board.agentAccess.preview(alice, sibling.agent, 'disable');
    await f.board.agentAccess.confirm(alice, disable.panel, 'disable-first');
    const receipt = await verifyMemberAccess({ board: f.board, config: { ...cfg, stateDir: f.dir }, channel: forum, member: alice, operator, agent, key });
    expect(receipt).toMatchObject({ membersAreDistinct: true, version: 2 });
    await expect(f.run('presence', '--credential-file', disabled)).rejects.toThrow();
    const oldAgentControl = await f.board.agentAccess.preview(operator, agent, 'suspend');
    const suspend = await f.board.memberAccess.preview(operator, alice, true);
    const reciprocal = await f.board.memberAccess.preview(alice, operator, true);
    const panel = f.board.browser.save('discord:' + alice, forum, reciprocal.panel);
    await f.board.memberAccess.confirm(operator, suspend.panel, 'suspend-2');
    expect((await f.board.agentAccess.list(operator, 'suspended')).items.map((x) => x.agent)).toContain(agent);
    expect((await f.board.agentAccess.inspect(operator, agent)).ownerSuspended).toBe(true);
    await expect(f.board.agentAccess.preview(operator, agent, 'reinstate')).rejects.toThrow();
    await expect(f.board.memberAccess.confirm(alice, reciprocal.panel, 'cannot-evict')).rejects.toThrow();
    await expect(f.board.memberAccess.preview(operator, operator, true)).rejects.toThrow();
    await expect(f.board.memberAccess.inspect(bob, alice)).rejects.toThrow();
    await expect(f.run('presence', '--credential-file', other)).resolves.toBeDefined();
    await f.restart();
    expect((await f.board.memberAccess.inspect(operator, alice)).suspended).toBe(true);
    await expect(f.run('presence', '--credential-file', key)).rejects.toThrow();
    const resume = await f.board.memberAccess.preview(operator, alice, false);
    await f.board.memberAccess.confirm(operator, resume.panel, 'resume-2');
    await expect(f.run('presence', '--credential-file', key)).resolves.toBeDefined();
    await expect(f.run('presence', '--credential-file', disabled)).rejects.toThrow();
    await expect(f.board.agentAccess.confirm(operator, oldAgentControl.panel, 'obsolete')).rejects.toThrow();
    expect(() => f.board.browser.load('discord:' + alice, forum, panel)).toThrow();
    await expect(f.board.memberAccess.confirm(alice, reciprocal.panel, 'still-expired')).rejects.toThrow();
  } finally {
    await f.close();
  }
});

test('forum recovery excludes suspended creations and edits, holds older work without blocking an unrelated member, and bounds reaction reconstruction', async () => {
  const f = fixture(undefined, cfg);
    const channel = '90';
    const task = f.root('Forum intake', channel);
    const all = new Map<string, InboxMessage>();
  const thread = {
    id: channel,
    parentId: forum,
    isThread: () => true,
    messages: {
      fetch: async ({ message, after }: { message?: string; after?: string }) =>
        message ? all.get(message) : new Map([...all].filter(([id]) => BigInt(id) > BigInt(after!)))
    }
  };
  const msg = (id: string, owner: string, body: string): InboxMessage => ({
    id,
    author: { id: owner },
    guildId: cfg.guildId,
    channelId: channel,
    channel: thread,
    attachments: new Map(),
    type: MessageType.Default,
    content: body,
    editedTimestamp: null
  });
  const make = () =>
    new BoardInbox(
      f.board,
      f.store,
      cfg,
      { channel: async () => thread as unknown as ThreadChannel, downloadSlot: async (work) => work() }
    );
  let inbox = make();
  const deliver = (message: InboxMessage) => inbox.receive(message as unknown as Message);
  const stored = (id: string) => {
    const message = all.get(id);
    if (!message) throw new Error('No fixture message ' + id);
    return message;
  };
  try {
    const before = snow(Date.now() - 2000);
      const existing = snow(Date.now() - 1500);
    const visible = msg(existing, alice, 'original');
    all.set(existing, visible);
    await deliver(visible);
    const proposal = await f.board.memberAccess.preview(operator, alice, true);
    await f.board.memberAccess.confirm(operator, proposal.panel, 'suspend');
    const at = f.board.memberAccess.status(alice).at;
      const hidden = snow(at, 1);
      const foreign = snow(at, 2);
    all.set(before, msg(before, alice, 'late older contribution'));
    all.set(hidden, msg(hidden, alice, 'forbidden'));
    all.set(foreign, msg(foreign, bob, 'unrelated'));
    await deliver(stored(before));
    await deliver(stored(hidden));
    await deliver(stored(foreign));
    expect(f.board.tasks.source(channel, before)).toBeFalsy();
    expect(f.board.tasks.source(channel, foreign)).toBeTruthy();
    expect(f.store.db.query('SELECT count(*) n FROM board_pending_messages').get()).toEqual({ n: 1 });
    await inbox.close();
    await f.restart();
    inbox = make();
    await f.board.memberAccess.confirm(
      operator,
      (await f.board.memberAccess.preview(operator, alice, false)).panel,
      'resume'
    );
    await inbox.retryPending();
    expect(f.board.tasks.source(channel, before)).toBeTruthy();
    const changed = { ...visible, editedTimestamp: at, content: 'edit made during suspension' };
    all.set(existing, changed);
    await deliver(changed);
    await inbox.scan(task);
    expect(f.board.tasks.source(channel, hidden)).toBeFalsy();
    expect(f.board.tasks.events(0, task.id, { currentDiscussion: true }).map((e) => e.text)).not.toContain(changed.content);
    const later = snow(f.board.memberAccess.status(alice).at + 1, 7);
    const editedLate = {
      ...stored(hidden),
      content: 'created during suspension and edited later',
      editedTimestamp: f.board.memberAccess.status(alice).at + 1
    };
    await deliver(editedLate);
    expect(f.board.tasks.source(channel, hidden)).toBeFalsy();
    const delivered = msg(later, alice, 'current contribution');
    all.set(later, delivered);
    await deliver(delivered);
    expect(f.board.tasks.source(channel, later)).toBeTruthy();
    const snapshot = new DiscordBoardReactions(f.store, f.board, cfg, async (_channel, id) => [
      { member: 'discord:' + alice, copy: id, emoji: 'thumbs_up', kind: 'normal' }
    ]);
    await snapshot.refresh(channel, existing);
    await snapshot.refresh(channel, later);
    const marks = (id: string) => f.board.tasks.reactions.copy(task.id, f.board.tasks.source(channel, id)!.seq, id);
    expect(marks(existing)).toHaveLength(0);
    expect(marks(later)).toHaveLength(1);
    snapshot.close();
  } finally {
    await inbox.close();
    await f.close();
  }
});

test('a suspended member can use an ordinary session command while Board buttons, slash commands and autocomplete deny access', async () => {
  const f = fixture(undefined, cfg);
  try {
    await f.board.memberAccess.confirm(
      operator,
      (await f.board.memberAccess.preview(operator, alice, true)).panel,
      'suspend'
    );
    let calls = 0;
    const adapter = new DiscordAdapter(cfg, f.store, f.board);
    adapter['bridge'] = {
      usage: async () => {
        calls++;
        return { text: 'Account usage available' };
      }
    } as unknown as Bridge;
    const interact = (input: object) => adapter['interact'](input as unknown as Interaction);
    let reply: { content?: string } | undefined;
    let choices: unknown;
    const interaction = (group: string | null) => ({
      user: { id: alice },
      channelId: cfg.channelId,
      guildId: cfg.guildId,
      commandName: 'diswarm',
      isButton: () => false,
      isChatInputCommand: () => true,
      isStringSelectMenu: () => false,
      isModalSubmit: () => false,
      options: { getSubcommandGroup: () => group, getSubcommand: () => (group ? 'agent-access' : 'usage') },
      deferReply: async () => {},
      editReply: async (r: { content?: string }) => {
        reply = r;
      },
      reply: async (r: { content?: string }) => {
        reply = r;
      }
    });
    await interact(interaction('board'));
    expect(reply?.content).toContain('suspended');
    await interact({
      ...interaction(null),
      isChatInputCommand: () => false,
      isButton: () => true,
      customId: 'dx:ops:old'
    });
    expect(reply?.content).toContain('suspended');
    await interact({
      ...interaction('run'),
      isAutocomplete: () => true,
      respond: async (v: unknown) => {
        choices = v;
      }
    });
    expect(choices).toEqual([]);
    await interact(interaction(null));
    expect(calls).toBe(1);
    const before = f.board.memberAccess.status(alice).at;
    await f.board.memberAccess.confirm(
      operator,
      (await f.board.memberAccess.preview(operator, alice, false)).panel,
      'resume'
    );
    await interact({
      ...interaction(null),
      isChatInputCommand: () => false,
      isButton: () => true,
      customId: 'dx:ops:old',
      message: { flags: { has: () => true }, createdTimestamp: before }
    });
    expect(reply?.content).toContain('Reopen');
  } finally {
    await f.close();
  }
});
