import { expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChannelType, Collection, ComponentType, ContainerComponent, Events, MessageFlags, type AnyThreadChannel, type ClientEvents, type Client, type ForumChannel, type Interaction, type Message, type SlashCommandBuilder } from 'discord.js';
import type { TopicPickup } from '../src/topic-pickup.js';
import { DiscordAdapter } from '../src/discord.js';
import { Bridge } from '../src/bridge.js';
import { RpcError } from '../src/codex.js';
import { Store } from '../src/store.js';
import { MissingMessageError, MissingThreadError } from '../src/chat.js';
import type { Config } from '../src/config.js';
import type { Binding, CodexPort, Delivery, JsonObject, ThreadGoal } from '../src/types.js';
import { defaultArtifacts } from '../src/config.js';
import { approvalDelivery } from '../src/approval-card.js';

/** The parts of a built component or modal that these tests read back. */
type Component = { type?: number; content?: string; value?: string; custom_id?: string; components: Component[] };
type File = { name: string; attachment: Buffer | string };
/** A message payload as the adapter hands it to a channel. */
type Payload = {
  content?: string | null; flags?: number; nonce?: string; enforceNonce?: boolean;
  files: File[]; attachments?: Array<{ id: string; filename: string }>;
  components: Array<{ toJSON(): Component }>; allowedMentions?: { parse?: string[] };
};
type Upload = { id: string; name: string };
type ChannelFetch = Client['channels']['fetch'];
type ThreadCreate = { name: string; message?: unknown };

const Container = ContainerComponent as unknown as new (data: object) => ContainerComponent;
const fakeFetch = (fetch: (id: string, options?: { force?: boolean }) => Promise<unknown>) => fetch as unknown as ChannelFetch;
const interact = (adapter: DiscordAdapter, event: object) => adapter['interact'](event as unknown as Interaction);
const receiveIn = (adapter: DiscordAdapter, message: object) => adapter['receive'](message as unknown as Message);
const useForum = (adapter: DiscordAdapter, forum: object) => { adapter['sessionForum'] = forum as unknown as ForumChannel; };
const useBridge = (adapter: DiscordAdapter, bridge: object) => { adapter['bridge'] = bridge as unknown as Bridge; };
const eligibleBridge = () => ({ eligible: () => true, runtimes: { canUse: () => true } });
const missing = (code: number) => Object.assign(new Error('Not found'), { code, status: 404 });
const uploads = (files: File[]) => new Collection<string, Upload>(files.map((file, i) => [String(i), { id: String(i), name: file.name }]));
const rejectFiles = (payload: Payload) => {
  if (payload.files.length) throw Object.assign(new Error('Too large'), { status: 413 });
  return { id: 'message', attachments: new Collection() };
};
const replyWith = (payload: Payload) => ({ id: 'reply', attachments: uploads(payload.files) });
const forumMessage = (channelId: string) => ({ id: '900', guildId: 'guild', channelId, author: { id: 'alice', bot: false }, content: 'hi',
  attachments: new Map(), channel: { isThread: () => true, parentId: 'forum' } });
const starter = (id: string, author: string, content = 'New question') =>
  ({ ...forumMessage(id), id, author: { id: author, bot: false }, content });

test('Board routes match the component type and the full action segment in custom IDs', async () => {
  const store = new Store(':memory:');
  const config: Config = { guildId: 'guild', channelId: 'parent', sessionForumId: 'parent', allowedUserIds: ['alice'], approverUserIds: [],
    autoDiscover: false, projectRoots: ['/work'], socketPath: '/unused', stateDir: '/unused' };
  const adapter = new DiscordAdapter(config, store);
  try {
    const unlinked = 'Use the configured Diswarm channel or a linked thread.';
    for (const [kind, customId, expected] of [
      ['button', 'dx:board/guest:open', unlinked], ['select', 'dx:guest:open', unlinked],
      ['modal', 'dx:history:open', unlinked], ['button', 'dx:guest', unlinked]
    ] as const) {
      const replies: string[] = [];
      const record = async ({ content }: { content: string }) => { replies.push(content); };
      await interact(adapter,  {
        guildId: 'guild', channelId: 'unlinked', user: { id: 'alice' }, customId,
        isChatInputCommand: () => false, isButton: () => kind === 'button',
        isModalSubmit: () => kind === 'modal', isStringSelectMenu: () => kind === 'select',
        deferUpdate: async () => {}, editReply: record, reply: record
      });
      expect(replies).toEqual([expected]);
    }
  } finally { await adapter.close(); store.close(); }
});

test('steer and stop show acceptance, rejection, and idle state on the original public card', async () => {
  const store = new Store(':memory:');
  const config: Config = { guildId: 'guild', channelId: 'parent', sessionForumId: 'parent', allowedUserIds: ['alice'], approverUserIds: [],
    autoDiscover: false, projectRoots: ['/work'], socketPath: '/unused', stateDir: '/unused' };
  store.saveBinding({ threadId: 'session', channelId: 'thread', cwd: '/work', label: 'Project', parentThreadId: null, checkpoint: null, initialTurnId: null });
  const calls: Array<JsonObject | undefined> = [];
  let active = true;
  const codex = Object.assign(new EventEmitter(), { connected: true, epoch: 'one', request: async (method: string, params?: JsonObject) => {
    if (method === 'thread/turns/list') return { data: [{ id: 'turn', status: active ? 'inProgress' : 'completed' }] };
    if (method === 'turn/interrupt') { calls.push(params); return {}; }
    if (method !== 'turn/steer') throw new Error(`Unexpected method ${method}`);
    calls.push(params);
    if (params?.clientUserMessageId === 'rejected') throw new RpcError(-32602, 'Turn already ended');
    if (params?.clientUserMessageId === 'lost') throw new Error('Connection lost');
    return { turnId: 'turn' };
  }, respond: async () => {} }) as CodexPort;
  const adapter = new DiscordAdapter(config, store);
  const bridge = new Bridge({ config, codex, store, chat: adapter, log: () => {} });
  adapter['bridge'] = bridge;
  const posts: Payload[] = [];
  const repairs: Array<{ id: string; payload: Payload }> = [];
  const lostReceiptWrites: string[] = [];
  adapter.client.channels.fetch = fakeFetch(async () => ({ isThread: () => true, guildId: 'guild', parentId: 'parent',
    messages: { edit: async (id: string, payload: Payload) => { repairs.push({ id, payload }); lostReceiptWrites.push('repair'); } },
    send: async (payload: Payload) => { posts.push(payload); return { id: 'record', attachments: new Collection() }; } }));
  const instruction = 'Keep the draft.\nReview `notes.md` with @everyone.';
  type Reply = { flags?: number; content?: string };
  async function invoke(id: string, action = 'steer', userId = 'alice', beforeEdit?: () => Promise<void>) {
    const responses: { deferred?: Reply; reply?: Reply; followUp?: Payload; edits: Payload[] } = { edits: [] };
    const interaction = { id, commandName: 'diswarm', guildId: 'guild', channelId: 'thread', user: { id: userId, username: 'Alice' },
      deferred: false, isChatInputCommand: () => true, isButton: () => false,
      options: { getSubcommand: () => action, getString: () => instruction },
      deferReply: async (payload: Reply) => { responses.deferred = payload; interaction.deferred = true;
        return { interaction: { responseMessageId: id === 'accepted' ? null : `response-${id}` } }; },
      fetchReply: async () => ({ id: `response-${id}` }),
      reply: async (payload: Reply) => { responses.reply = payload; },
      followUp: async (payload: Payload) => { responses.followUp = payload; },
      editReply: async (payload: Payload) => {
        await beforeEdit?.();
        responses.edits.push(payload);
        if (id === 'lost') lostReceiptWrites.push('initial reply');
      } };
    await interact(adapter,  interaction);
    await bridge.flush();
    return responses;
  }
  function expectPublicCard(response: Awaited<ReturnType<typeof invoke>>, content: string) {
    expect(response.deferred!.flags).toBeUndefined();
    expect(response.edits).toHaveLength(1);
    const payload = response.edits[0]!;
    expect(payload.flags).toBe(MessageFlags.IsComponentsV2);
    expect(payload.components[0]!.toJSON()).toMatchObject({
      type: ComponentType.Container, components: [{ type: ComponentType.TextDisplay, content }],
    });
    expect(response.followUp).toBeUndefined();
  }
  try {
    const denied = await invoke('denied', 'steer', 'someone-else');
    expect(denied.reply!.flags).toBe(MessageFlags.Ephemeral);
    expect(denied.reply!.content).toContain('not configured');
    expect(denied.deferred).toBeUndefined();
    expectPublicCard(await invoke('rejected'), 'Turn already ended');
    for (const [id, action] of [['accepted', 'steer'], ['accepted', 'steer'], ['stop', 'stop']] as const) {
      expectPublicCard(await invoke(id, action), 'Accepted');
    }
    active = false;
    expectPublicCard(await invoke('idle-steer', 'steer'), 'This session has no active turn. Send a message instead.');
    expectPublicCard(await invoke('idle-stop', 'stop'), 'This session has no active turn.');
    expectPublicCard(await invoke('accepted'), 'Accepted');
    expect(calls).toHaveLength(3);
    expect(calls[0]!.clientUserMessageId).toBe('rejected');
    expect(calls[1]).toMatchObject({ threadId: 'session', expectedTurnId: 'turn', input: [{ type: 'text', text: `[Discord: Alice; user ID: alice]\n${instruction}` }] });
    expect(calls[2]).toEqual({ threadId: 'session', turnId: 'turn' });
    active = true;
    let started!: () => void; let release!: () => void;
    const writing = new Promise<void>(resolve => { started = resolve; });
    const canFinish = new Promise<void>(resolve => { release = resolve; });
    const lost = invoke('lost', 'steer', 'alice', async () => { started(); await canFinish; });
    await writing;
    expect(posts).toHaveLength(0);
    await bridge.serial(() => bridge.codexSessions.notification({ method: 'item/completed', params: {
      threadId: 'session', turnId: 'turn', item: { type: 'userMessage', id: 'input', clientId: 'lost' },
    } }));
    const recovery = bridge.flush();
    expect(store.steerStatus('lost')).toBe('Accepted');
    expect(repairs).toHaveLength(0);
    release();
    expectPublicCard(await lost, 'Unconfirmed');
    await recovery;
    expect(lostReceiptWrites).toEqual(['initial reply', 'repair']);
    expect(repairs).toHaveLength(1);
    expect(repairs[0]!.id).toBe('response-lost');
    expect(repairs[0]!.payload.flags).toBe(MessageFlags.IsComponentsV2);
    expect(repairs[0]!.payload.content).toBeNull();
    expect(repairs[0]!.payload.components[0]!.toJSON().components[0]!.content).toBe('Accepted');
    expect(posts).toHaveLength(1);
    expect(posts[0]!.components[0]!.toJSON().components[0]!.content).toBe('Working…');
  } finally { await adapter.close(); await bridge.stop(); store.close(); }
});

test('goal commands render controls on their own public replies and goal updates edit the latest reply', async () => {
  const store = new Store(':memory:');
  const config: Config = { guildId: 'guild', channelId: 'parent', sessionForumId: 'parent', allowedUserIds: ['alice'], approverUserIds: ['alice'],
    autoDiscover: false, projectRoots: [], socketPath: '/unused', stateDir: '/unused' };
  store.saveBinding({ threadId: 't1', channelId: 'thread', parentThreadId: null, cwd: '/work', label: 'Project', since: 0, initialTurnId: null, checkpoint: null });
  let goal: ThreadGoal | null = null;
  const mutations: Array<{ method: string; params?: JsonObject }> = [];
  const codex = Object.assign(new EventEmitter(), { connected: true, epoch: 'one', request: async (method: string, params?: JsonObject) => {
    if (method === 'thread/goal/get') return { goal: structuredClone(goal) };
    mutations.push({ method, params });
    if (method === 'thread/goal/clear') { goal = null; return { cleared: true }; }
    if (method !== 'thread/goal/set') throw new Error(`Unexpected method ${method}`);
    goal = { threadId: 't1', objective: '', status: 'active', tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 1,
      ...goal, ...params };
    return { goal: structuredClone(goal) };
  }, respond: async () => {} }) as CodexPort;
  const adapter = new DiscordAdapter(config, store);
  const sent: Delivery[] = []; const edits: Array<{ id: string; delivery: Delivery }> = [];
  const chat = { checkThread: async () => {}, createThread: async () => 'thread', send: async (_channel: string, delivery: Delivery) => { sent.push(delivery); return `goal-${sent.length}`; },
    edit: async (_channel: string, id: string, delivery: Delivery) => { edits.push({ id, delivery }); } };
  const bridge = new Bridge({ config, codex, store, chat, log: () => {} });
  adapter['bridge'] = bridge;
  let nextId = 0;
  const interaction = (kind: 'command' | 'button' | 'modal', customId = '', values: Record<string, string> = {}, privateSource = false) => {
    const id = 'response-' + ++nextId;
    const responses: { deferred?: object; updated?: boolean; edited?: Payload; deleted?: boolean; modal?: Component; reply?: Payload; followUp?: Payload } = {};
    const event = { id: String(nextId), isChatInputCommand: () => kind === 'command', isButton: () => kind === 'button', isModalSubmit: () => kind === 'modal',
      commandName: 'diswarm', guildId: 'guild', channelId: 'thread', user: { id: 'alice' }, customId,
      message: { flags: { has: (flag: MessageFlags) => privateSource && flag === MessageFlags.Ephemeral } },
      options: { getSubcommand: () => 'goal' }, fields: { getTextInputValue: (key: string) => values[key] },
      deferred: false, replied: false,
      deferReply: async (payload?: object) => { event.deferred = true; responses.deferred = payload ?? {}; },
      deferUpdate: async () => { event.deferred = true; responses.updated = true; },
      followUp: async (payload: Payload) => { responses.followUp = payload; },
      deleteReply: async () => { responses.deleted = true; },
      editReply: async (payload: Payload) => { responses.edited = payload; return { id }; },
      showModal: async (modal: { toJSON(): Component }) => { event.replied = true; responses.modal = modal.toJSON(); },
      reply: async (payload: Payload) => { responses.reply = payload; },
    };
    return { event, responses, id };
  };
  const control = (action: string) => `dx:goal:t1:${store.goalCard('t1')!.version}:${action}`;
  try {
    const command = interaction('command'); await interact(adapter, command.event);
    expect(command.responses.deferred).toEqual({});
    expect(sent).toHaveLength(0); expect(mutations).toHaveLength(0);
    expect(JSON.stringify(command.responses.edited)).toContain('Create goal');
    const createId = control('create');
    const button = interaction('button', createId); await interact(adapter, button.event);
    expect(button.responses.deferred).toBeUndefined();
    expect(button.responses.modal!.custom_id).toBe(createId);
    expect(button.responses.modal!.components).toHaveLength(2);
    expect(mutations).toHaveLength(0);
    const submit = interaction('modal', createId, { objective: 'Ship it', budget: '10000' });
    await interact(adapter, submit.event);
    expect(submit.responses).toEqual({ updated: true });
    expect(edits.at(-1)).toMatchObject({ id: command.id, delivery: { card: { subtitle: 'Active' } } });
    expect(mutations[0]).toEqual({ method: 'thread/goal/set', params: { threadId: 't1', origin: 'user', objective: 'Ship it', tokenBudget: 10000, status: 'active' } });
    const budgetId = control('budget');
    const edit = interaction('button', budgetId); await interact(adapter, edit.event);
    expect(edit.responses.modal!.components).toHaveLength(1);
    expect(edit.responses.modal!.components[0]!.components[0]!.value).toBe('10000');
    const removeBudget = interaction('modal', budgetId, { budget: '' }); await interact(adapter, removeBudget.event);
    expect(removeBudget.responses).toEqual({ updated: true });
    expect(mutations.at(-1)!.params).toEqual({ threadId: 't1', origin: 'user', tokenBudget: null });
    const clear = interaction('button', control('clear')); await interact(adapter, clear.event);
    expect(mutations.at(-1)).toEqual({ method: 'thread/goal/clear', params: { threadId: 't1', origin: 'user' } });
    store.db.query('UPDATE outbox SET nextAttempt = 0').run(); await bridge.flush();
    expect(sent).toHaveLength(0);
    expect(edits.at(-1)!.id).toBe(command.id);
    expect(edits.at(-1)!.delivery.card?.subtitle).toBe('Cleared');
    expect(edits.at(-1)!.delivery.buttons).toEqual([]);
    expect(clear.responses).toEqual({ updated: true });
    const stale = interaction('modal', budgetId, { budget: '100' }); await interact(adapter, stale.event);
    expect(stale.responses.followUp!.flags).toBe(MessageFlags.IsComponentsV2);
    expect(JSON.stringify(stale.responses.followUp!.components)).toContain('The goal changed');
    expect(stale.responses.edited).toBeUndefined();
    const privateStale = interaction('modal', budgetId, { budget: '100' }, true); await interact(adapter, privateStale.event);
    expect(privateStale.responses.followUp!.flags! & MessageFlags.Ephemeral).toBe(MessageFlags.Ephemeral);
    const setup = interaction('command'); await interact(adapter, setup.event);
    const next = interaction('modal', control('create'), { objective: 'Second goal', budget: '' });
    await interact(adapter, next.event);
    const reopen = interaction('command'); await interact(adapter, reopen.event);
    const moved = interaction('command'); await interact(adapter, moved.event);
    for (const current of [reopen, moved]) {
      expect(current.responses.deferred).toEqual({});
      expect(JSON.stringify(current.responses.edited)).toContain('Second goal');
      expect(JSON.stringify(current.responses.edited)).toContain('Pause');
      expect(current.responses.followUp).toBeUndefined();
      expect(current.responses.deleted).toBeUndefined();
    }
    expect(store.messageId(store.goalCard('t1')!.deliveryKey!)).toBe(moved.id);
    await interact(adapter, interaction('button', control('pause')).event);
    store.db.query('UPDATE outbox SET nextAttempt = 0').run(); await bridge.flush();
    expect(edits.at(-1)).toMatchObject({ id: moved.id, delivery: { card: { subtitle: 'Paused' } } });
    Object.assign(goal!, { status: 'complete' });
    const completed = interaction('command'); await interact(adapter, completed.event);
    expect(JSON.stringify(completed.responses.edited)).toContain('New goal');
    const createNew = interaction('modal', control('create'), { objective: 'Third goal', budget: '' });
    await interact(adapter, createNew.event);
    expect(JSON.stringify(createNew.responses.edited)).toContain('Third goal');
    expect(store.messageId(store.goalCard('t1')!.deliveryKey!)).toBe(createNew.id);
    store.db.query('UPDATE outbox SET nextAttempt = 0').run(); await bridge.flush();
    expect(edits.find(e => e.id === completed.id)?.delivery.card?.subtitle).toBe('Complete');
    expect(sent).toHaveLength(0);
  } finally { await adapter.close(); await bridge.stop(); store.close(); }
});

test('usage is an ephemeral Components V2 card and an account read never occupies the bridge work queue', async () => {
  const store = new Store(':memory:');
  const config: Config = { guildId: 'guild', channelId: 'parent', sessionForumId: 'parent', allowedUserIds: ['alice'], approverUserIds: ['alice'],
    autoDiscover: false, projectRoots: [], socketPath: '/unused', stateDir: '/unused' };
  let release!: (value: unknown) => void;
  const methods: string[] = [];
  const codex = Object.assign(new EventEmitter(), { connected: true, epoch: 'one', request: async (method: string) => {
    methods.push(method); return await new Promise(resolve => { release = resolve; });
  }, respond: async () => {} }) as CodexPort;
  const adapter = new DiscordAdapter(config, store);
  const bridge = new Bridge({ config, codex, store, chat: adapter, log: () => {} });
  adapter['bridge'] = bridge;
  const seen: { deferred?: { flags?: number }; edited?: Payload } = {};
  const interaction = {
    isChatInputCommand: () => true, isButton: () => false, commandName: 'diswarm',
    guildId: 'guild', channelId: 'parent', sessionForumId: 'parent', user: { id: 'alice' }, options: { getSubcommand: () => 'usage' },
    deferReply: async (payload: { flags?: number }) => { seen.deferred = payload; },
    editReply: async (payload: Payload) => { seen.edited = payload; },
  };
  try {
    const pending = interact(adapter, interaction);
    await Bun.sleep(0);
    expect(seen.deferred!.flags).toBe(MessageFlags.Ephemeral);
    expect(await bridge.serial(async () => 'approval can proceed')).toBe('approval can proceed');
    release({ rateLimits: { primary: { usedPercent: 35, windowDurationMins: 10080, resetsAt: null } } });
    await pending;
    expect(methods).toEqual(['account/rateLimits/read']);
    const edited = seen.edited!;
    expect(edited.flags).toBe(MessageFlags.IsComponentsV2);
    const container = edited.components[0]!.toJSON();
    expect(container.type).toBe(ComponentType.Container);
    expect(JSON.stringify(container)).toContain('65% left');
    expect(JSON.stringify(container)).toContain('🟦🟦🟦🟦🟦🟦⬛⬛⬛⬛');
    expect(edited.allowedMentions!.parse).toEqual([]);
    expect(edited.files).toHaveLength(0);
  } finally { await adapter.close(); await bridge.stop(); store.close(); }
});

type Field = {
  name: string;
  description?: string;
  value?: string | number;
  name_localizations?: Record<string, string> | null;
  description_localizations?: Record<string, string> | null;
  options?: Field[];
  choices?: Field[];
};
const longest = (primary: string, variants?: Record<string, string> | null) =>
  Math.max(primary.length, ...Object.values(variants ?? {}).map((s) => s.length));
function characters(field: Field): number {
  return (
    longest(field.name, field.name_localizations) +
    longest(field.description ?? '', field.description_localizations) +
    String(field.value ?? '').length +
    [...(field.options ?? []), ...(field.choices ?? [])].reduce((sum, child) => sum + characters(child), 0)
  );
}

test('the full guild slash command fits Discord’s registration limit', async () => {
  const store = new Store(':memory:');
  store.db.exec(
    "CREATE TABLE board_native_files(forum TEXT, owner TEXT); INSERT INTO board_native_files VALUES('forum','discord:123')"
  );
  const settings: Partial<Config> = {
      guildId: 'guild',
      channelId: 'parent', sessionForumId: 'sessions',
      boardForumId: 'forum',
      boardNotes: true,
      boardSpaces: true,
      boardDirectMessages: true,
      boardFileQuotaBytes: 1024,
      boardOperatorUserIds: ['operator'],
      swarm: {} as unknown as Config['swarm']
    };
  const adapter = new DiscordAdapter(settings as Config, store);
  let payload: Field | undefined;
  adapter.client.login = async () => {
    queueMicrotask(() => adapter.client.emit(Events.ClientReady, adapter.client as Client<true>));
    return 'fixture';
  };
  adapter.client.channels.fetch = fakeFetch(async (id: string) => ({
    type: id === 'parent' ? ChannelType.GuildText : ChannelType.GuildForum,
    flags: { has: () => false },
    guildId: 'guild',
    guild: {
      commands: {
        fetch: async () => new Collection(),
        create: (command: SlashCommandBuilder) => {
          payload = command.toJSON() as Field;
        }
      }
    }
  }));
  try {
    await adapter.login('fixture');
    expect(payload?.name).toBe('diswarm');
    const board = payload?.options?.find((group) => group.name === 'board');
    expect(board?.options?.map((sub) => sub.name)).toEqual(
      expect.arrayContaining(['files', 'guest', 'invitations', 'recovered-file', 'operations'])
    );
    expect(payload?.options?.map((group) => group.name)).toEqual(
      expect.arrayContaining(['run', 'task'])
    );
    expect(characters(payload!)).toBeLessThanOrEqual(8000);
  } finally {
    await adapter.close();
    store.close();
  }
});

test('a disabled Message Content Intent fails startup with an actionable error instead of hanging', async () => {
  const store = new Store(':memory:');
  const empty: Partial<Config> = {};
  const adapter = new DiscordAdapter(empty as Config, store);
  const disconnectListeners = adapter.client.listenerCount(Events.ShardDisconnect);
  const readyListeners = adapter.client.listenerCount(Events.ClientReady);
  const disconnect: Partial<CloseEvent> = { code: 4014 };
  adapter.client.login = () => {
    queueMicrotask(() => adapter.client.emit(Events.ShardDisconnect, disconnect as CloseEvent, 0));
    return new Promise<string>(() => {});
  };
  try {
    await expect(adapter.login('test-token')).rejects.toThrow('Enable Message Content Intent');
    expect(adapter.client.listenerCount(Events.ShardDisconnect)).toBe(disconnectListeners);
    expect(adapter.client.listenerCount(Events.ClientReady)).toBe(readyListeners);
  } finally { await adapter.close(); store.close(); }
});

test('Discord history recovery paginates, filters bot/unauthorized messages, and deduplicates live echoes', async () => {
  const store = new Store(':memory:');
  const config: Config = { guildId: 'guild', channelId: 'parent', sessionForumId: 'parent', allowedUserIds: ['alice'], approverUserIds: ['alice'],
    autoDiscover: false, projectRoots: ['/work'], socketPath: '/unused', stateDir: '/unused' };
  const binding: Binding = { threadId: 't1', parentThreadId: null, channelId: '100', label: 'Project', cwd: '/work',
    since: 0, initialTurnId: null, checkpoint: null };
  store.saveBinding(binding);
  const codex = Object.assign(new EventEmitter(), { connected: false, epoch: 'offline', request: async () => ({}), respond: async () => {} }) as CodexPort;
  const adapter = new DiscordAdapter(config, store);
  const bridge = new Bridge({ config, codex, store, chat: adapter, log: () => {} });
  const messages = Array.from({ length: 250 }, (_, n) => ({
    id: String(101 + n), guildId: 'guild', channelId: '100', content: `Message ${n}`,
    author: { id: n === 2 ? 'outsider' : 'alice', username: 'Alice', bot: n === 1 },
    webhookId: null, member: null, react: async () => {}, reply: async () => {},
  }));
  let pages = 0;
  const channel = { isThread: () => true, guildId: 'guild', parentId: 'parent', archived: false,
    messages: { fetch: async ({ after }: { after: string }) => {
      pages++; return new Map(messages.filter(m => BigInt(m.id) > BigInt(after)).slice(0, 100).toReversed().map(m => [m.id, m]));
    } } };
  adapter.client.channels.fetch = fakeFetch(async () => channel);
  try {
    adapter.connect(bridge);
    for (let i = 0; i < 100 && store.getMeta('inbox-cursor:100') !== '350'; i++) await Bun.sleep(5);
    expect(store.getMeta('inbox-cursor:100')).toBe('350');
    expect(pages).toBe(3);
    expect(store.inputs()).toHaveLength(248);
    expect(store.inputs()[0]!.id).toBe('101');
    adapter.client.emit(Events.MessageCreate, messages[0] as unknown as ClientEvents[Events.MessageCreate][0]);
    await bridge.serial(async () => {});
    expect(store.inputs()).toHaveLength(248);
    await adapter.catchUp();
    expect(store.inputs()).toHaveLength(248);
  } finally { await adapter.close(); await bridge.stop(); store.close(); }
});

test('the continuation history check pages past bot replies and finds an attachment from the session owner', async () => {
  const store = new Store(':memory:');
  const adapter = new DiscordAdapter({ guildId: 'guild', channelId: 'parent', sessionForumId: 'parent', allowedUserIds: ['owner'], approverUserIds: [],
    autoDiscover: false, projectRoots: [], socketPath: '/unused', stateDir: '/unused' }, store);
  const records = Array.from({ length: 105 }, (_, i) => ({ id: String(101 + i), content: '',
    author: { id: i === 102 ? 'other' : 'owner', bot: i < 100 }, webhookId: i === 101 ? 'webhook' : null,
    attachments: new Map(i === 100 ? [] : [['file', {}]]) }));
  const cursors: string[] = [];
  let permitted = true; let repeatFirstPage = false;
  adapter.client.channels.fetch = fakeFetch(async () => ({ isThread: () => true, guildId: 'guild', parentId: 'parent',
    guild: { members: { me: {} } }, permissionsFor: () => ({ has: () => permitted }), messages: {
    fetch: async ({ after }: { after: string }) => {
      if (repeatFirstPage && after === cursors.at(-1)) throw new Error('Duplicate history request');
      cursors.push(after);
      return new Map(records.filter(m => repeatFirstPage || BigInt(m.id) > BigInt(after)).slice(0, 100).toReversed().map(m => [m.id, m]));
    } } }));
  try {
    expect(await adapter.hasUserInputAfter('100', '100', 'owner')).toBe(true);
    expect(cursors).toEqual(['100', '200']);
    expect(await adapter.hasUserInputAfter('100', '205', 'owner')).toBe(false);
    repeatFirstPage = true;
    await expect(adapter.hasUserInputAfter('100', '100', 'owner')).rejects.toThrow('history did not advance');
    expect(cursors.slice(-2)).toEqual(['100', '200']);
    permitted = false;
    await expect(adapter.hasUserInputAfter('100', '205', 'owner')).rejects.toThrow('history is unavailable');
    expect(store.inputs()).toHaveLength(0);
  } finally { await adapter.close(); store.close(); }
});

test('non-text warnings deduplicate concurrent receipt, recovery, and restart while failed replies can retry', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'discordex-non-text-'));
  const path = join(dir, 'state.sqlite');
  let store = new Store(path);
  const settings: Partial<Config> = { guildId: 'guild', channelId: 'parent', sessionForumId: 'parent', allowedUserIds: ['alice'], approverUserIds: ['alice'] };
  const config = settings as Config;
  store.saveBinding({ threadId: 't1', parentThreadId: null, channelId: '100', label: 'Project', cwd: '/work',
    since: 0, initialTurnId: null, checkpoint: null });
  let replies = 0;
  let release!: () => void;
  let fail = true;
  const message = { id: '101', guildId: 'guild', channelId: '100', content: '', author: { id: 'alice', bot: false },
    webhookId: null, reply: async (payload: Payload) => {
      replies++;
      expect(payload.enforceNonce).toBe(true);
      if (fail) throw new Error('Reply failed');
      await new Promise<void>(resolve => { release = resolve; });
    } };
  const setup = () => {
    const adapter = new DiscordAdapter(config, store);
    useBridge(adapter, eligibleBridge());
    adapter.client.channels.fetch = fakeFetch(async () => ({ isThread: () => true, guildId: 'guild', parentId: 'parent',
      messages: { fetch: async ({ after }: { after: string }) => new Map(after === '100' ? [['101', message]] : []) } }));
    return adapter;
  };
  let adapter = setup();
  try {
    await expect(receiveIn(adapter, message)).rejects.toThrow('Reply failed');
    expect(store.getMeta('non-text-reply:101')).toBeNull();
    fail = false;
    const live = receiveIn(adapter, message);
    const duplicate = receiveIn(adapter, message);
    const recovery = adapter.catchUp();
    await Promise.resolve();
    expect(replies).toBe(2);
    expect(store.getMeta('inbox-cursor:100')).toBeNull();
    release();
    await Promise.all([live, duplicate, recovery]);
    expect(store.getMeta('inbox-cursor:100')).toBe('101');
    expect(store.getMeta('non-text-reply:101')).toBe('sent');
    await adapter.close();
    store.close();
    store = new Store(path);
    adapter = setup();
    // Replay even if a crash left history behind the successfully sent warning.
    store.setMeta('inbox-cursor:100', '100');
    await adapter.catchUp();
    await receiveIn(adapter, message);
    expect(replies).toBe(2);
    expect(store.getMeta('inbox-cursor:100')).toBe('101');
  } finally { await adapter.close(); store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('shutdown waits for live non-text replies and ignores late inputs after the store closes', async () => {
  for (const fail of [false, true]) {
    const store = new Store(':memory:');
    store.saveBinding({ threadId: 't1', parentThreadId: null, channelId: '100', label: 'Project', cwd: '/work',
      since: 0, initialTurnId: null, checkpoint: null });
    const settings: Partial<Config> = { guildId: 'guild', channelId: 'parent', sessionForumId: 'parent', allowedUserIds: ['alice'] };
    const adapter = new DiscordAdapter(settings as Config, store);
    useBridge(adapter, eligibleBridge());
    let release!: () => void;
    let replies = 0;
    const message = { id: '101', guildId: 'guild', channelId: '100', content: '', author: { id: 'alice', bot: false },
      webhookId: null, reply: async () => {
        replies++;
        await new Promise<void>(resolve => { release = resolve; });
        if (fail) throw new Error('Reply failed');
      } };
    const received = receiveIn(adapter, message).catch((error: Error) => error);
    await Promise.resolve();
    let closed = false;
    const closing = adapter.close().then(() => { closed = true; });
    await Promise.resolve();
    expect(closed).toBe(false);
    release();
    await closing;
    expect(store.getMeta('non-text-reply:101')).toBe(fail ? null : 'sent');
    expect((await received) instanceof Error).toBe(fail);
    store.close();
    await receiveIn(adapter, message);
    await interact(adapter, {});
    expect(replies).toBe(1);
  }
});

test('commands acknowledged during shutdown cannot start work after the store closes', async () => {
  for (const subcommand of ['status', 'goal']) {
    const store = new Store(':memory:');
    const config: Config = { guildId: 'guild', channelId: 'parent', sessionForumId: 'parent', allowedUserIds: ['alice'], approverUserIds: ['alice'],
      autoDiscover: false, projectRoots: [], socketPath: '/unused', stateDir: '/unused' };
    store.saveBinding({ threadId: 't1', channelId: 'thread', parentThreadId: null, cwd: '/work', label: 'Project', since: 0, initialTurnId: null, checkpoint: null });
    let requests = 0;
    const codex = Object.assign(new EventEmitter(), { connected: false, epoch: 'one',
      request: async () => { requests++; throw new Error('Unexpected request'); }, respond: async () => {} }) as CodexPort;
    const adapter = new DiscordAdapter(config, store);
    const bridge = new Bridge({ config, codex, store, chat: adapter, log: () => {} });
    adapter['bridge'] = bridge;
    let release!: () => void;
    const acknowledged = new Promise<void>(resolve => { release = resolve; });
    const seen: { edited?: Payload } = {};
    const interaction = { isChatInputCommand: () => true, isButton: () => false, isModalSubmit: () => false,
      commandName: 'diswarm', guildId: 'guild', channelId: 'thread', user: { id: 'alice' },
      options: { getSubcommand: () => subcommand }, deferred: true, replied: false,
      deferReply: () => acknowledged, editReply: async (payload: Payload) => { seen.edited = payload; } };
    const handling = interact(adapter, interaction);
    await adapter.close(); await bridge.stop(); store.close();
    release(); await handling;
    expect(JSON.stringify(seen.edited)).toContain('Diswarm is shutting down');
    expect(JSON.stringify(seen.edited)).not.toContain('closed database');
    expect(requests).toBe(0);
  }
});

test('shutdown does not advance recovery past fetched messages it has not received', async () => {
  const store = new Store(':memory:');
  store.saveBinding({ threadId: 't1', parentThreadId: null, channelId: '100', label: 'Project', cwd: '/work',
    since: 0, initialTurnId: null, checkpoint: null });
  const settings: Partial<Config> = { guildId: 'guild', channelId: 'parent', sessionForumId: 'parent' };
  const adapter = new DiscordAdapter(settings as Config, store);
  useBridge(adapter, eligibleBridge());
  let fetched!: (messages: Map<string, { id: string }>) => void;
  const pending = new Promise<Map<string, { id: string }>>(resolve => { fetched = resolve; });
  let fetchStarted!: () => void;
  const started = new Promise<void>(resolve => { fetchStarted = resolve; });
  adapter.client.channels.fetch = fakeFetch(async () => ({ isThread: () => true, guildId: 'guild', parentId: 'parent',
    messages: { fetch: () => { fetchStarted(); return pending; } } }));
  try {
    const recovery = adapter.catchUp();
    await started;
    const closing = adapter.close();
    fetched(new Map([['101', { id: '101' }]]));
    await Promise.all([recovery, closing]);
    expect(store.getMeta('inbox-cursor:100')).toBeNull();
  } finally { await adapter.close(); store.close(); }
});

function recoveryFixture() {
  const store = new Store(':memory:');
  const config: Config = { guildId: 'guild', channelId: 'text', sessionForumId: 'parent', allowedUserIds: ['alice'], approverUserIds: ['alice'],
    autoDiscover: false, projectRoots: ['/work'], socketPath: '/unused', stateDir: '/unused' };
  const adapter = new DiscordAdapter(config, store);
  const thread = { id: 't1', cwd: '/work', status: { type: 'idle' } };
  const channels = new Map<string, unknown>();
  const sends: ThreadCreate[] = [];
  const reads: Array<{ id: string; force?: boolean }> = [];
  const fetchChannel = fakeFetch(async (id: string, options?: { force?: boolean }) => {
    reads.push({ id, force: options?.force });
    if (!channels.has(id)) throw missing(10003);
    return channels.get(id);
  });
  adapter.client.channels.fetch = fetchChannel;
  // Each created post is a session's forum thread; `sends` records the creations.
  const forum = { id: 'parent', threads: { create: async (options: ThreadCreate) => {
    sends.push(options);
    const id = String(100 + sends.length);
    channels.set(id, { id, isThread: () => true, guildId: 'guild', parentId: 'parent', messages: { fetch: async () => new Map() } });
    return { id };
  } } };
  useForum(adapter, forum);
  return { adapter, store, config, thread, channels, sends, reads, forum, fetchChannel };
}

test('a replacement post survives a lost binding commit, and a deleted post is replaced by a new one', async () => {
  const f = recoveryFixture();
  let restarted: DiscordAdapter | undefined;
  try {
    const replacement = await f.adapter.createThread(f.thread, 'deleted-channel');
    await f.adapter.close();
    restarted = new DiscordAdapter(f.config, f.store);
    useForum(restarted, f.forum);
    restarted.client.channels.fetch = f.fetchChannel;
    expect(await restarted.createThread(f.thread, 'deleted-channel')).toBe(replacement);
    expect(f.sends).toHaveLength(1);
    expect(f.reads).toContainEqual({ id: replacement, force: true });
    f.channels.delete(replacement);
    const next = await restarted.createThread(f.thread, 'deleted-channel');
    expect(next).not.toBe(replacement);
    expect(f.sends).toHaveLength(2);
    expect(await restarted.createThread(f.thread, 'deleted-channel')).toBe(next);
    expect(f.sends).toHaveLength(2);
  } finally { await restarted?.close(); await f.adapter.close(); f.store.close(); }
});

test('startup polling and duplicate deletion events repair an idle thread even while Codex is offline', async () => {
  const f = recoveryFixture();
  f.store.saveBinding({ threadId: 't1', parentThreadId: null, channelId: 'deleted', label: 'Project', cwd: '/work',
    since: 0, initialTurnId: null, checkpoint: null });
  const codex = Object.assign(new EventEmitter(), { connected: false, epoch: 'offline',
    request: async () => { throw new Error('Recovery must not call Codex'); }, respond: async () => {} }) as CodexPort;
  const bridge = new Bridge({ config: f.config, codex, store: f.store, chat: f.adapter, log: () => {} });
  try {
    f.adapter.connect(bridge);
    for (let i = 0; i < 100 && f.store.binding('t1')!.channelId === 'deleted'; i++) await Bun.sleep(1);
    expect(f.store.binding('t1')!.channelId).toBe('101');
    f.channels.delete('101');
    const deleted = { id: '101', guildId: 'guild', parentId: 'parent' };
    const event = deleted as unknown as AnyThreadChannel;
    f.adapter.client.emit(Events.ThreadDelete, event); f.adapter.client.emit(Events.ThreadDelete, event);
    await bridge.serial(async () => {});
    expect(f.store.binding('t1')!.channelId).toBe('102');
    expect(f.sends).toHaveLength(2);
    await f.adapter.catchUp();
    expect(f.sends).toHaveLength(2);
  } finally { await f.adapter.close(); await bridge.stop(); f.store.close(); }
});

test('only specific Discord 404s trigger replacement; archived threads stay reusable and access errors stay errors', async () => {
  const f = recoveryFixture();
  try {
    await expect(f.adapter.checkThread('missing')).rejects.toBeInstanceOf(MissingThreadError);
    for (const error of [Object.assign(new Error('Missing Access'), { code: 50001, status: 403 }),
      Object.assign(new Error('Missing Permissions'), { code: 50013, status: 403 }),
      Object.assign(new Error('Forbidden'), { code: 10003, status: 403 }),
      Object.assign(new Error('Proxy error'), { status: 404 }), new Error('Network failed')]) {
      f.adapter.client.channels.fetch = (async () => { throw error; });
      await expect(f.adapter.checkThread('missing')).rejects.toBe(error);
    }
    f.adapter.client.channels.fetch = f.fetchChannel;
    let activations = 0;
    const channel = { isThread: () => true, guildId: 'guild', parentId: 'parent', archived: true, locked: false,
      setArchived: async () => { activations++; channel.archived = false; },
      send: async () => ({ id: 'sent' }), messages: { edit: async () => { throw Object.assign(new Error('Deleted card'), { code: 10008, status: 404 }); } } };
    f.channels.set('archived', channel);
    await f.adapter.checkThread('archived'); expect(activations).toBe(0);
    await f.adapter.send('archived', { content: 'hello' }, 'nonce'); expect(activations).toBe(1);
    await expect(f.adapter.edit('archived', 'deleted-card', { content: 'latest' })).rejects.toBeInstanceOf(MissingMessageError);
    channel.send = async () => { throw Object.assign(new Error('Thread removed after fetch'), { code: 10003, status: 404 }); };
    await expect(f.adapter.send('archived', { content: 'hello' }, 'nonce')).rejects.toBeInstanceOf(MissingThreadError);
    expect(f.sends).toHaveLength(0);
  } finally { await f.adapter.close(); f.store.close(); }
});

test('Discord attachment IDs survive adapter restart, text edits retain files, and missing attachments are reuploaded', async () => {
  const f = recoveryFixture();
  const data = Buffer.from('# Plan'); const hash = new Bun.CryptoHasher('sha256').update(data).digest('hex');
  f.store.saveArtifact({ id: 'artifact', deliveryKey: 'reply', json: '{}', hash, data, maxBytes: 1000 });
  const delivery: Delivery = { content: '[Plan](/work/docs/plan.md)', artifacts: [{ hash, name: 'plan.md', kind: 'file', size: data.length,
    references: ['/work/docs/plan.md'] }] };
  let current = new Collection<string, Upload>();
  const sends: Payload[] = []; const edits: Payload[] = [];
  let nextId = 0;
  const record = (payload: Payload) => {
    current = new Collection((payload.attachments ?? []).map((a: { id: string; filename: string }) => [a.id, { id: a.id, name: a.filename }]));
    for (const file of payload.files) { const id = String(++nextId); current.set(id, { id, name: file.name }); }
    return { id: 'reply', attachments: current };
  };
  const channel = { isThread: () => true, guildId: 'guild', parentId: 'parent',
    send: async (payload: Payload) => { sends.push(payload); return record(payload); },
    messages: { fetch: async () => ({ id: 'reply', attachments: current }),
      edit: async (_id: string, payload: Payload) => { edits.push(payload); return record(payload); } } };
  f.channels.set('thread', channel);
  let restarted: DiscordAdapter | undefined;
  try {
    await f.adapter.send('thread', delivery, 'nonce');
    expect(sends[0]!.files).toHaveLength(1);
    expect(JSON.stringify(sends[0]!.components)).toContain('Plan — `plan.md`');
    restarted = new DiscordAdapter(f.config, f.store); restarted.client.channels.fetch = f.fetchChannel;
    await restarted.edit('thread', 'reply', { ...delivery, content: 'Updated text' });
    expect(edits[0]!.files).toHaveLength(0);
    expect(edits[0]!.attachments).toEqual([{ id: '1', filename: 'plan.md' }]);
    current.clear();
    await restarted.edit('thread', 'reply', delivery);
    expect(edits[1]!.files).toHaveLength(1); expect(edits[1]!.attachments).toEqual([]);
    f.store.db.query('DELETE FROM artifact_blobs').run();
    await restarted.edit('thread', 'reply', delivery);
    expect(edits[2]!.files).toHaveLength(0);
    expect(edits[2]!.attachments).toEqual([{ id: '2', filename: 'plan.md' }]);
    expect(JSON.stringify(edits[2]!.components)).toContain('Plan — `plan.md`');
    current.clear();
    await restarted.edit('thread', 'reply', delivery);
    expect(edits[3]!.files).toHaveLength(0);
    expect(edits[3]!.attachments).toEqual([]);
    expect(JSON.stringify(edits[3]!.components)).toContain(delivery.content);
  } finally { await restarted?.close(); await f.adapter.close(); f.store.close(); }
});

test('a Discord receipt records the upload selected before the send resolved', async () => {
  const { adapter, config, store, channels } = recoveryFixture();
  const file = { name: 'reply.txt', content: 'Recorded reply' };
  channels.set('thread', { isThread: () => true, guildId: 'guild', parentId: 'parent',
    send: async ({ files }: { files: Array<{ name: string }> }) => {
      expect(files.map(f => f.name)).toEqual([file.name]);
      config.artifacts = { ...defaultArtifacts, maxFileBytes: 1 };
      return { id: 'receipt', attachments: new Map([['1', { id: '1', name: file.name }]]) };
    } });
  try {
    expect(await adapter.send('thread', { content: 'Reply', file }, 'nonce')).toBe('receipt');
    expect(JSON.parse(store.getMeta('attachments:thread:receipt')!)).toEqual([
      { id: '1', name: file.name, hash: new Bun.CryptoHasher('sha256').update(file.content).digest('hex') }
    ]);
  } finally { await adapter.close(); store.close(); }
});

test.each(['send', 'edit'] as const)('a rejected %s upload rechecks the contributor before delivering the text', async operation => {
  const { adapter, config, store, channels } = recoveryFixture();
  config.boardForumId = 'forum';
  let allowed = true; let attempts = 0;
  const rejectUpload = async () => {
    attempts++;
    allowed = false;
    throw Object.assign(new Error('Too large'), { status: 413 });
  };
  const task = { id: 't1', recordAfter: '100' };
  Object.assign(adapter, { board: { inThread: () => task, postAccess: async () => allowed, close: async () => {} } });
  channels.set('thread', { isThread: () => true, guildId: config.guildId, parentId: 'forum',
    parent: { type: ChannelType.GuildForum, guildId: config.guildId }, send: rejectUpload, messages: { edit: rejectUpload } });
  const delivery: Delivery = { content: 'Reply', file: { name: 'evidence.txt', content: 'Evidence' },
    boardTask: { id: task.id, forum: 'forum', state: 'open', entry: 1, contributor: { member: 'alice', recordAfter: task.recordAfter, marker: 'm' } } };
  try {
    const receipt = operation === 'send' ? adapter.send('thread', delivery, 'nonce') : adapter.edit('thread', '101', delivery);
    await expect(receipt).rejects.toThrow('reply author or original task post is unavailable');
    expect(attempts).toBe(1);
  } finally { await adapter.close(); store.close(); }
});

test('a temporary edit failure preserves already uploaded files for the outbox retry', async () => {
  const f = recoveryFixture();
  const data = Buffer.from('existing attachment');
  const hash = new Bun.CryptoHasher('sha256').update(data).digest('hex');
  const attachment = { id: '123', name: 'plan.md' };
  f.store.setMeta('attachments:thread:reply', JSON.stringify([{ ...attachment, hash }]));
  const delivery: Delivery = { content: 'Updated', artifacts: [{ hash, name: attachment.name, kind: 'file', size: data.length }] };
  const error = Object.assign(new Error('Unavailable'), { status: 503 });
  const edits: Payload[] = [];
  f.channels.set('thread', { isThread: () => true, guildId: 'guild', parentId: 'parent', messages: {
    fetch: async () => ({ id: 'reply', attachments: new Collection([[attachment.id, attachment]]) }),
    edit: async (_id: string, payload: Payload) => { edits.push(payload); throw error; },
  } });
  try {
    await expect(f.adapter.edit('thread', 'reply', delivery)).rejects.toBe(error);
    expect(edits).toHaveLength(1);
    expect(edits[0]!.files).toHaveLength(0);
    expect(edits[0]!.attachments).toEqual([{ id: attachment.id, filename: attachment.name }]);
  } finally { await f.adapter.close(); f.store.close(); }
});

test.each(['file', 'image', 'video'] as const)('V2 %s attachments survive edits and cache expiry without reuploading', async kind => {
  const f = recoveryFixture();
  const name = kind === 'file' ? 'plan.md' : kind === 'image' ? 'shot.png' : 'demo.mp4';
  const data = Buffer.from('saved file');
  const hash = new Bun.CryptoHasher('sha256').update(data).digest('hex');
  f.store.saveArtifact({ id: 'artifact', deliveryKey: 'reply', json: '{}', hash, data, maxBytes: 1000 });
  const delivery: Delivery = { content: 'Attached', artifacts: [{ hash, name, kind, size: data.length }] };
  const media = { attachment_id: '12345', url: 'https://cdn.discordapp.com/opaque-media?ex=expired' };
  const current = { id: 'reply', attachments: new Collection(), components: [new Container({ type: 17,
    components: [kind === 'file' ? { type: 13, name, file: media } : { type: 12, items: [{ media, description: name }] }] })] };
  const edits: Payload[] = [];
  f.channels.set('thread', { isThread: () => true, guildId: 'guild', parentId: 'parent', send: async () => current,
    messages: { fetch: async () => current, edit: async (_id: string, payload: Payload) => { edits.push(payload); return current; } } });
  try {
    await f.adapter.send('thread', delivery, 'nonce');
    await f.adapter.edit('thread', 'reply', { ...delivery, content: 'Revised' });
    expect(edits[0]!.files).toHaveLength(0);
    expect(edits[0]!.attachments).toEqual([{ id: '12345', filename: name }]);
    f.store.db.query('DELETE FROM artifact_blobs').run();
    await f.adapter.edit('thread', 'reply', delivery);
    expect(edits[1]!.files).toHaveLength(0);
    expect(edits[1]!.attachments).toEqual([{ id: '12345', filename: name }]);
    expect(JSON.stringify(edits[1]!.components)).not.toContain('expired');
  } finally { await f.adapter.close(); f.store.close(); }
});

test('generated reply files obey configured byte limits even when automatic sharing is disabled', async () => {
  const f = recoveryFixture();
  f.config.artifacts = { ...defaultArtifacts, enabled: false, maxFileBytes: 10, maxTotalBytes: 12 };
  const sent: Payload[] = [];
  f.channels.set('thread', { isThread: () => true, guildId: 'guild', parentId: 'parent',
    send: async (payload: Payload) => { sent.push(payload); return { id: 'reply', attachments: new Collection() }; } });
  try {
    await f.adapter.send('thread', { content: 'Summary\n\nFull text below.', file: { name: 'response.md', content: '🙂'.repeat(3) } }, 'nonce');
    expect(sent[0]!.files).toHaveLength(0);
    expect(JSON.stringify(sent[0]!.components)).toContain('size limit');
    expect(JSON.stringify(sent[0]!.components)).not.toContain('Full text below');
    expect(JSON.stringify(sent[0]!.components)).toContain('Summary');
  } finally { await f.adapter.close(); f.store.close(); }
});

test('generic invalid form errors propagate without resending or editing away files', async () => {
  const f = recoveryFixture();
  const error = Object.assign(new Error('Invalid Form Body'), { status: 400, code: 50035 });
  const calls: Payload[] = [];
  const reject = async (payload: Payload) => { calls.push(payload); throw error; };
  f.channels.set('thread', { isThread: () => true, guildId: 'guild', parentId: 'parent',
    send: reject, messages: { edit: (_id: string, payload: Payload) => reject(payload) } });
  const delivery = { content: 'Preview', file: { name: 'response.md', content: 'Full answer' } };
  try {
    await expect(f.adapter.send('thread', delivery, 'nonce')).rejects.toBe(error);
    await expect(f.adapter.edit('thread', 'message', delivery)).rejects.toBe(error);
    expect(calls.map(payload => payload.files.length)).toEqual([1, 1]);
  } finally { await f.adapter.close(); f.store.close(); }
});

test('Discord upload-limit failures deliver text with a notice instead of blocking the outbox', async () => {
  const f = recoveryFixture();
  const data = Buffer.from('# Plan'); const hash = new Bun.CryptoHasher('sha256').update(data).digest('hex');
  f.store.saveArtifact({ id: 'artifact', deliveryKey: 'reply', json: '{}', hash, data, maxBytes: 1000 });
  const sent: Payload[] = []; const edited: Payload[] = [];
  f.channels.set('thread', { isThread: () => true, guildId: 'guild', parentId: 'parent',
    send: async (payload: Payload) => { sent.push(payload); return rejectFiles(payload); },
    messages: { edit: async (_id: string, payload: Payload) => { edited.push(payload); return rejectFiles(payload); } } });
  try {
    const delivery: Delivery = { content: 'Here is the answer [Plan](/work/docs/plan.md)', file: { name: 'response.md', content: 'Long answer' },
      artifacts: [{ hash, name: 'plan.md', kind: 'file', size: data.length, references: ['/work/docs/plan.md'] }] };
    expect(await f.adapter.send('thread', delivery, 'nonce')).toBe('message');
    expect(sent).toHaveLength(2); expect(sent[1]!.files).toHaveLength(0);
    expect(JSON.stringify(sent[1]!.components)).toContain('rejected the file upload');
    expect(JSON.stringify(sent[1]!.components)).toContain('Here is the answer');
    expect(JSON.stringify(sent[0]!.components)).toContain('Plan — `plan.md`');
    expect(JSON.stringify(sent[1]!.components)).toContain(delivery.content);
    await f.adapter.edit('thread', 'message', delivery);
    expect(edited).toHaveLength(2); expect(edited[1]!.files).toHaveLength(0);
    expect(JSON.stringify(edited[0]!.components)).toContain('Plan — `plan.md`');
    expect(JSON.stringify(edited[1]!.components)).toContain(delivery.content);
  } finally { await f.adapter.close(); f.store.close(); }
});

test.each(['size limit', 'Discord rejection'])('a missing approval attachment leaves only the private review after %s', async failure => {
  const f = recoveryFixture();
  if (failure === 'size limit') f.config.artifacts = { ...defaultArtifacts, maxFileBytes: 10, maxTotalBytes: 12 };
  const payloads: Payload[] = [];
  f.channels.set('thread', { isThread: () => true, guildId: 'guild', parentId: 'parent',
    send: async (payload: Payload) => {
      payloads.push(payload);
      if (failure === 'Discord rejection' && payload.files.length) throw Object.assign(new Error('Too large'), { status: 413 });
      return { id: 'reply', attachments: new Collection() };
    } });
  try {
    const delivery = approvalDelivery({ token: 'prompt', epoch: 'one', rpcId: '1', threadId: 't', channel: 'thread', state: 'pending',
      packet: JSON.stringify({ id: 1, method: 'item/fileChange/requestApproval', params: { discordexDiff: '+change\n'.repeat(700) } }) });
    expect(delivery.buttons!.some(b => b.id.endsWith(':accept'))).toBe(true);
    const receipt = await f.adapter.send('thread', delivery, 'nonce');
    expect(receipt).toEqual({ id: 'reply', approvalReview: { token: 'prompt', state: 'unavailable' } });
    const sent = payloads.at(-1)!;
    expect(sent.files).toHaveLength(0);
    expect(JSON.stringify(sent.components)).not.toContain('dx:prompt:accept');
    expect(JSON.stringify(sent.components)).not.toContain('/diswarm retry');
    expect(JSON.stringify(sent.components)).toContain('dx:review:prompt');
    expect(JSON.stringify(sent.components)).toContain(failure === 'size limit' ? 'exceed the attachment size limit' : 'Discord rejected the approval attachment');
  } finally { await f.adapter.close(); f.store.close(); }
});

test.each(['service', 'network'])('temporary %s upload failure recovers approval controls automatically without blocking later messages', async failure => {
  const f = recoveryFixture();
  f.store.saveBinding({ threadId: 't1', channelId: 'thread', parentThreadId: null, label: 'Project', cwd: '/work', since: 0, initialTurnId: null, checkpoint: null });
  const responses: unknown[] = [];
  const codex = Object.assign(new EventEmitter(), { connected: true, epoch: 'epoch',
    request: async () => { throw new Error('Unexpected RPC'); }, respond: async (_id: unknown, value: unknown) => { responses.push(value); } }) as CodexPort;
  const bridge = new Bridge({ config: f.config, codex, store: f.store, chat: f.adapter, log: () => {} });
  f.adapter['bridge'] = bridge;
  let rejectReview = true;
  let attachments = new Collection<string, Upload>();
  const payloads: Payload[] = [];
  const receive = (payload: Payload) => {
    if (rejectReview && payload.files.some((file: File) => file.name === 'approval.txt')) throw Object.assign(new Error('Temporary upload failure'), failure === 'service' ? { status: 503 } : { code: 'ECONNRESET' });
    payloads.push(payload);
    attachments = new Collection(payload.files.map((file: File, i: number) => [String(i), { id: String(i), name: file.name }]));
    return { id: 'message', attachments };
  };
  f.channels.set('thread', { isThread: () => true, guildId: 'guild', parentId: 'parent',
    send: async (payload: Payload) => receive(payload), messages: {
      fetch: async () => ({ id: 'message', attachments }), edit: async (_id: string, payload: Payload) => receive(payload),
    } });
  try {
    await bridge.codexSessions.serverRequest({ id: 1, method: 'item/commandExecution/requestApproval', params: {
      threadId: 't1', command: 'git status', reason: 'Review context. '.repeat(400), availableDecisions: ['accept', 'decline'],
    } });
    await Bun.sleep(0); await bridge.flush();
    const a = f.store.pendingApprovals()[0]!;
    expect(a.reviewDelivery).toBe('unavailable');
    expect(JSON.stringify(payloads.at(-1)!.components)).not.toContain(`dx:${a.token}:accept`);
    expect(JSON.stringify(payloads.at(-1)!.components)).toContain('retrying automatically');
    expect(JSON.stringify(payloads.at(-1)!.components)).not.toContain('/diswarm retry');
    await expect(bridge.decide({ token: a.token, action: 'accept', channelId: 'thread', userId: 'alice' })).rejects.toThrow('not been delivered');
    const partial = f.store.db.query<{ pending: number; partial: number; attempts: number; nextAttempt: number }, []>('SELECT pending, partial, attempts, nextAttempt FROM outbox').get()!;
    expect(partial).toMatchObject({ pending: 1, partial: 1, attempts: 1 });
    expect(partial.nextAttempt).toBeGreaterThan(Date.now());
    const count = payloads.length;
    await bridge.flush();
    expect(payloads).toHaveLength(count);
    f.store.enqueue('later', 'thread', { content: 'Later message' });
    await bridge.flush();
    expect(JSON.stringify(payloads.at(-1)!.components)).toContain('Later message');
    expect(responses).toHaveLength(0);
    rejectReview = false;
    f.store.db.query('UPDATE outbox SET nextAttempt = 0').run();
    await bridge.flush();
    expect(f.store.approval(a.token)!.reviewDelivery).toBe('ready');
    expect(JSON.stringify(payloads.at(-1)!.components)).toContain(`dx:${a.token}:accept`);
    expect(f.store.db.query<{ partial: number; pending: number }, [string]>('SELECT partial, pending FROM outbox WHERE key = ?').get(`approval:${a.token}`)).toEqual({ partial: 0, pending: 0 });
    const acknowledgments: string[] = [];
    const click = { guildId: 'guild', channelId: 'thread', user: { id: 'alice' }, customId: `dx:${a.token}:accept`,
      isChatInputCommand: () => false, isButton: () => true, isModalSubmit: () => false,
      deferUpdate: async () => { acknowledgments.push('update'); } };
    await interact(f.adapter, click);
    await bridge.flush();
    expect(acknowledgments).toEqual(['update']);
    const seen: { followUp?: Payload } = {};
    const stale = { ...click, deferred: false, message: { flags: { has: () => false } },
      deferUpdate: async () => { stale.deferred = true; }, followUp: async (payload: Payload) => { seen.followUp = payload; } };
    await interact(f.adapter, stale);
    expect(seen.followUp!.flags).toBe(MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral);
    expect(JSON.stringify(seen.followUp!.components)).toContain('This prompt is no longer active');
    expect(responses).toEqual([{ decision: 'accept' }]);
  } finally { await bridge.stop(); await f.adapter.close(); f.store.close(); }
});

test('ordinary attachments retry on the same message and replace file references only after recovery', async () => {
  const f = recoveryFixture();
  const data = Buffer.from('# Original plan'); const hash = new Bun.CryptoHasher('sha256').update(data).digest('hex');
  f.store.saveArtifact({ id: 'artifact', deliveryKey: 'reply', json: '{}', hash, data, maxBytes: 1000 });
  const delivery: Delivery = { content: '[Plan](/work/docs/plan.md)', artifacts: [
    { hash, name: 'plan.md', kind: 'file', size: data.length, references: ['/work/docs/plan.md'] },
  ] };
  const codex = Object.assign(new EventEmitter(), { connected: false, epoch: 'e', request: async () => {}, respond: async () => {} }) as CodexPort;
  const bridge = new Bridge({ config: f.config, codex, store: f.store, chat: f.adapter, log: () => {} });
  let fail = true;
  const sent: Payload[] = []; const edited: Payload[] = [];
  const receive = (payload: Payload) => {
    if (fail && payload.files.length) throw Object.assign(new Error('Upload unavailable'), { status: 503 });
    return { id: 'reply-message', attachments: new Collection(payload.files.map((file: File, i: number) => [String(i), { id: String(i), name: file.name }])) };
  };
  f.channels.set('thread', { isThread: () => true, guildId: 'guild', parentId: 'parent',
    send: async (payload: Payload) => { const result = receive(payload); sent.push(payload); return result; },
    messages: { edit: async (id: string, payload: Payload) => { expect(id).toBe('reply-message'); const result = receive(payload); edited.push(payload); return result; } } });
  try {
    f.store.enqueue('reply', 'thread', delivery);
    await bridge.flush();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.files).toHaveLength(0);
    expect(JSON.stringify(sent[0]!.components)).toContain(delivery.content);
    expect(JSON.stringify(sent[0]!.components)).toContain('retrying automatically');
    expect(f.store.messageId('reply')).toBe('reply-message');
    fail = false;
    f.store.db.query('UPDATE outbox SET nextAttempt = 0').run();
    await bridge.flush();
    expect(sent).toHaveLength(1);
    expect(edited).toHaveLength(1);
    expect(JSON.stringify(edited[0]!.components)).toContain('Plan — `plan.md`');
    expect(Buffer.from(edited[0]!.files[0]!.attachment).toString()).toBe('# Original plan');
    expect(f.store.outgoing()).toHaveLength(0);
  } finally { await bridge.stop(); await f.adapter.close(); f.store.close(); }
});

test.each(['full', 'fallback'])('an accepted %s send with a lost response reconciles the nonce receipt on the same message', async accepted => {
  const f = recoveryFixture();
  const delivery = approvalDelivery({ token: 'prompt', epoch: 'one', rpcId: '1', threadId: 't', channel: 'thread', state: 'pending',
    packet: JSON.stringify({ id: 1, method: 'item/fileChange/requestApproval', params: { discordexDiff: '+change\n'.repeat(700) } }) });
  const lostResponse = Object.assign(new Error('Connection reset'), { code: 'ECONNRESET' });
  let current: ReturnType<typeof replyWith> | undefined;
  const edits: Payload[] = [];
  f.channels.set('thread', { isThread: () => true, guildId: 'guild', parentId: 'parent',
    send: async (payload: Payload) => {
      expect(payload.nonce).toBe('nonce');
      expect(payload.enforceNonce).toBe(true);
      if (current) return current;
      if (accepted === 'full' || !payload.files.length) current = replyWith(payload);
      throw lostResponse;
    }, messages: {
      edit: async (id: string, payload: Payload) => {
        expect(id).toBe(current!.id);
        edits.push(payload);
        return current = replyWith(payload);
      },
    } });
  try {
    if (accepted === 'fallback') await expect(f.adapter.send('thread', delivery, 'nonce')).rejects.toBe(lostResponse);
    const receipt = await f.adapter.send('thread', delivery, 'nonce');
    expect(receipt).toEqual({ id: 'reply', retryAttachments: true, approvalReview: { token: 'prompt', state: 'unavailable' } });
    expect(await f.adapter.edit('thread', 'reply', delivery)).toEqual({ approvalReview: { token: 'prompt', state: 'ready' } });
    expect(edits).toHaveLength(1);
    expect(edits[0]!.files[0]!.name).toBe('approval.txt');
    expect(JSON.stringify(edits[0]!.components)).toContain('dx:prompt:accept');
  } finally { await f.adapter.close(); f.store.close(); }
});

test.each([true, false])('a revised send with a lost receipt edits the saved ID after restart, with files=%s', async withFile => {
  const dir = mkdtempSync(join(tmpdir(), 'discordex-revision-'));
  const path = join(dir, 'store.db');
  const f = recoveryFixture();
  const codex = Object.assign(new EventEmitter(), { connected: false, epoch: 'epoch',
    request: async () => {}, respond: async () => {} }) as CodexPort;
  let store = new Store(path);
  let adapter = new DiscordAdapter(f.config, store);
  let bridge = new Bridge({ config: f.config, codex, store, chat: adapter, log: () => {} });
  const delivery = (text: string): Delivery => ({ content: text, ...(withFile ? { file: { name: 'report.txt', content: text } } : {}) });
  let accepted: { id: string; attachments: Collection<string, Upload> } | undefined;
  const sends: Array<string | undefined> = [];
  const edits: Payload[] = [];
  f.channels.set('thread', { isThread: () => true, guildId: 'guild', parentId: 'parent',
    send: async (payload: Payload) => {
      sends.push(payload.nonce);
      expect(payload.enforceNonce).toBe(true);
      if (accepted) return accepted;
      accepted = { id: 'reply', attachments: new Collection(payload.files.map((file: File) => ['old', { id: 'old', name: file.name }])) };
      // Simulate loss after acceptance, before any message ID was persisted.
      throw new Error('Response lost');
    }, messages: {
      edit: async (id: string, payload: Payload) => {
        expect(id).toBe('reply');
        edits.push(payload);
        return { id, attachments: new Collection(payload.files.map((file: File) => ['new', { id: 'new', name: file.name }])) };
      },
    } });
  try {
    adapter.client.channels.fetch = f.fetchChannel;
    store.enqueue('reply', 'thread', delivery('Old content'));
    await bridge.flush();
    expect(store.messageId('reply')).toBeNull();
    store.revise('reply', delivery('Updated content'));
    await bridge.flush();
    expect(sends).toHaveLength(2);
    expect(sends[0]).toBe(sends[1]);
    expect(store.outgoing()[0]).toMatchObject({ message: 'reply', revision: 2 });
    await bridge.stop(); await adapter.close(); store.close();
    store = new Store(path);
    adapter = new DiscordAdapter(f.config, store);
    adapter.client.channels.fetch = f.fetchChannel;
    bridge = new Bridge({ config: f.config, codex, store, chat: adapter, log: () => {} });
    await bridge.flush();
    expect(edits).toHaveLength(1);
    expect(JSON.stringify(edits[0]!.components)).toContain('Updated content');
    expect(edits[0]!.attachments).toEqual([]);
    expect(edits[0]!.files).toHaveLength(withFile ? 1 : 0);
    if (withFile) expect(Buffer.from(edits[0]!.files[0]!.attachment).toString()).toBe('Updated content');
    expect(sends).toHaveLength(2);
    expect(store.outgoing()).toHaveLength(0);
  } finally {
    await bridge.stop(); await adapter.close(); store.close();
    await f.adapter.close(); f.store.close(); rmSync(dir, { recursive: true, force: true });
  }
});

test('approval stays unavailable while the edit receipt lacks the required file', async () => {
  const f = recoveryFixture();
  const delivery = approvalDelivery({ token: 'prompt', epoch: 'one', rpcId: '1', threadId: 't', channel: 'thread', state: 'pending',
    packet: JSON.stringify({ id: 1, method: 'item/fileChange/requestApproval', params: { discordexDiff: '+change\n'.repeat(700) } }) });
  const attachments = new Collection<string, Upload>();
  f.channels.set('thread', { isThread: () => true, guildId: 'guild', parentId: 'parent',
    messages: { edit: async () => ({ id: 'reply', attachments }) } });
  try {
    expect(await f.adapter.edit('thread', 'reply', delivery)).toEqual({
      approvalReview: { token: 'prompt', state: 'unavailable' }, retryAttachments: true });
    attachments.set('123', { id: '123', name: 'approval.txt' });
    expect(await f.adapter.edit('thread', 'reply', delivery)).toEqual({ approvalReview: { token: 'prompt', state: 'ready' } });
  } finally { await f.adapter.close(); f.store.close(); }
});

test('a card coalesced before its first send completes in one request', async () => {
  const f = recoveryFixture();
  const codex = Object.assign(new EventEmitter(), { connected: false, epoch: 'epoch',
    request: async () => {}, respond: async () => {} }) as CodexPort;
  const bridge = new Bridge({ config: f.config, codex, store: f.store, chat: f.adapter, log: () => {} });
  const payloads: Payload[] = [];
  f.channels.set('thread', { isThread: () => true, guildId: 'guild', parentId: 'parent',
    send: async (payload: Payload) => {
      payloads.push(payload);
      return { id: 'reply', attachments: new Collection() };
    } });
  try {
    f.store.enqueue('reply', 'thread', { content: 'Working' });
    f.store.revise('reply', { content: 'Complete' });
    await bridge.flush();
    expect(f.store.outgoing()).toHaveLength(0);
    expect(f.store.messageId('reply')).toBe('reply');
    expect(payloads).toHaveLength(1);
    expect(JSON.stringify(payloads[0]!.components)).toContain('Complete');
  } finally { await bridge.stop(); await f.adapter.close(); f.store.close(); }
});

test('with a session forum, a session gets a forum post, its messages reach it there, and other threads are not sessions', async () => {
  const store = new Store(':memory:');
  const config: Config = { guildId: 'guild', channelId: 'parent', sessionForumId: 'forum', boardForumId: 'forum', allowedUserIds: ['alice'],
    approverUserIds: ['alice'], autoDiscover: false, projectRoots: ['/work'], socketPath: '/unused', stateDir: '/unused' };
  const adapter = new DiscordAdapter(config, store);
  const channels = new Map<string, unknown>();
  const created: ThreadCreate[] = [];
  let next = 500;
  const forum = { id: 'forum', threads: { create: async (options: ThreadCreate) => {
    const id = String(next++);
    created.push(options);
    channels.set(id, { id, isThread: () => true, guildId: 'guild', parentId: 'forum', archived: false });
    return { id };
  } } };
  adapter.client.channels.fetch = fakeFetch(async (id: string) => {
    if (!channels.has(id)) throw Object.assign(new Error('Not found'), { code: 10003, status: 404 });
    return channels.get(id);
  });
  useForum(adapter, forum);
  const routed: string[] = [];
  useBridge(adapter, { ...eligibleBridge(), flush: async () => {} });
  Object.assign(adapter, { boardInbox: { receive: async (msg: { channelId: string }) => { routed.push('board:' + msg.channelId); }, close: async () => {} } });
  try {
    // A new session gets a post, and a retry reuses the saved post instead of creating another.
    const post = await adapter.createThread({ id: 'claude-sdk/0b4f3c2a-1', name: 'Parser', cwd: '/work' });
    expect(await adapter.createThread({ id: 'claude-sdk/0b4f3c2a-1', name: 'Parser', cwd: '/work' })).toBe(post);
    expect(created).toHaveLength(1);
    expect(created[0]!.name).toBe('Parser · 0b4f3c2a');
    expect(JSON.stringify(created[0]!.message)).toContain('Send instructions in this post');

    // In a forum shared with the board, a session post's messages go to the session and a task post's to the board.
    store.saveBinding({ threadId: 'claude-sdk/0b4f3c2a-1', parentThreadId: null, channelId: post, label: 'Parser', cwd: '/work',
      initialTurnId: null, checkpoint: null });
    Object.assign(adapter, { runInput: async (_id: string, thread: string) => { routed.push('session:' + thread); } });
    await receiveIn(adapter, forumMessage(post));
    await receiveIn(adapter, forumMessage('task-post'));
    expect(routed).toEqual(['session:claude-sdk/0b4f3c2a-1', 'board:task-post']);

    // A new topic's starter from an allowed member goes to pickup; anyone else's stays with the board.
    const picked: string[] = [];
    const router = adapter as unknown as {
      pickup: Pick<TopicPickup, 'pick' | 'stop'>;
      receive(input: ReturnType<typeof forumMessage>): Promise<void>;
      readStarter(post: string): Promise<{ post: string; text: string } | undefined>;
    };
    router.pickup = { pick: async topic => { picked.push(topic.post + ':' + topic.text); return true; }, stop: async () => {} };
    await router.receive(starter('topic-2', 'alice'));
    await router.receive(starter('topic-3', 'mallory'));
    await router.receive(starter('topic-4', 'alice', '  !task <@100000000000000005>\nCheck this patch.'));
    await router.receive(starter('topic-5', 'alice', '!task\nOpen task'));
    expect(picked).toEqual(['topic-2:New question']);
    const read = { id: 'topic-2', guildId: 'guild', isThread: () => true, parentId: 'forum', archived: false, locked: false,
      messages: { fetch: async (options: { message: string; force: boolean }) => {
        expect(options).toEqual({ message: 'topic-2', force: true });
        return starter('topic-2', 'alice', 'Fresh text');
      } } };
    channels.set(read.id, read);
    expect(await router.readStarter(read.id)).toMatchObject({ post: read.id, text: 'Fresh text' });
    Object.assign(forum, { availableTags: [{ name: 'Diswarm chat', id: 'chat' }] });
    for (const patch of [{ parentId: 'other' }, { guildId: 'other' }, { archived: true }, { locked: true }, { appliedTags: ['chat'] }]) {
      channels.set(read.id, { ...read, ...patch });
      expect(await router.readStarter(read.id)).toBeUndefined();
    }
    channels.set(read.id, { ...read, messages: { fetch: async () => starter(read.id, 'alice', '!task') } });
    expect(await router.readStarter(read.id)).toBeUndefined();
    channels.delete(read.id);
    expect(await router.readStarter(read.id)).toBeUndefined();
    expect(routed.slice(-3)).toEqual(['board:topic-3', 'board:topic-4', 'board:topic-5']);

    // A thread outside the session forum is not a session's channel.
    channels.set('old', { id: 'old', isThread: () => true, guildId: 'guild', parentId: 'parent' });
    await expect(adapter.checkThread('old')).rejects.toThrow('unavailable');
  } finally { await adapter.close(); store.close(); }
});
