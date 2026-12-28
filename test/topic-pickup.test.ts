import { afterEach, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { ChannelType, Events, type ClientEvents } from 'discord.js';
import { DiscordAdapter } from '../src/discord.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BoardService } from '../src/board-service.js';
import { Bridge } from '../src/bridge.js';
import { ClaudeSdkSessions, messageUuid } from '../src/claude-sdk.js';
import type { Config } from '../src/config.js';
import { Store } from '../src/store.js';
import { TopicPickup, topicPrincipal } from '../src/topic-pickup.js';
import type { ChatPort, CodexPort } from '../src/types.js';
import { fakeSdk, until } from './claude-sdk-fixture.js';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).toReversed()) await close(); });
const sid = '0b4f3c2a-9d1e-4f6a-8b7c-5d4e3f2a1b0c'; const forum = 'forum';

function reply(q: ReturnType<typeof fakeSdk>['queries'][number], post: string, result: string) {
  q.emit({ type: 'result', subtype: 'success', is_error: false, result, user_message_uuid: messageUuid(post),
    usage: { input_tokens: 1, output_tokens: 1 } });
}

function starter(post: string) {
  return { post, message: post, author: 'owner', name: 'Owner', text: 'Inspect ' + post };
}

async function host(previous?: { dir: string; sdk: ReturnType<typeof fakeSdk> }) {
  const dir = previous?.dir ?? await mkdtemp(join(tmpdir(), 'diswarm-pickup-'));
  if (!previous) cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const config: Config = { stateDir: dir, guildId: 'guild', channelId: 'commands', sessionForumId: forum, boardForumId: forum, projectRoots: [dir],
    allowedUserIds: ['owner', 'member'], approverUserIds: ['owner'], autoDiscover: false, socketPath: '/unused', harnesses: { codex: { enabled: false } } };
  const chat: ChatPort = { createThread: async t => 'post-' + t.id.slice(-4), checkThread: async () => {}, hasUserInputAfter: async () => false,
    send: async () => ({ id: crypto.randomUUID() }), edit: async () => ({}) };
  const codex = Object.assign(new EventEmitter(), { epoch: 'codex', connected: false,
    request: async () => { throw new Error('Codex was contacted.'); }, respond: async () => { throw new Error('Codex was contacted.'); } }) as CodexPort;
  const store = new Store(join(dir, 'state.sqlite'));
  const bridge = new Bridge({ config, codex, store, chat, log: () => {} });
  const sdk = previous?.sdk ?? fakeSdk();
  const harness = new ClaudeSdkSessions(bridge, sdk.port, { ownerUserId: 'owner' }, () => {});
  bridge.runtimes.register(harness);
  const denied = new Set<string>();
  const board = new BoardService({ store, forum, flush: () => {}, config, discordAccess: async (_, channel) => !denied.has(channel) });
  board.listen(join(dir, 'board'));
  bridge.start();
  let closed = false;
  const started: { pickup?: TopicPickup } = {};
  async function close() {
    if (closed) return;
    closed = true;
    await started.pickup?.stop();
    await bridge.stop();
    await board.close();
    store.close();
  }
  cleanup.push(close);
  if (!previous) sdk.sessions.push({ sessionId: sid, summary: 'Diswarm', lastModified: 1, cwd: dir });
  const linked = await bridge.linkSession('claude-sdk/' + sid, 'owner');
  store.saveBinding({ ...linked, model: 'claude-haiku-5-5', reasoningEffort: 'low' });
  const base = store.binding(linked.threadId)!;
  let now = 1_000_000;
  const sessions = {
    base: () => store.binding(base.threadId),
    fork: (b: typeof base, post: string, title: string) => harness.forkInto(b, post, title),
    tracksInput: (thread: string, input: string) => harness.tracksInput(thread, input),
    starter: async (post: string) => starter(post)
  };
  const pickup = new TopicPickup(bridge, board, sessions, () => now);
  started.pickup = pickup;
  return { dir, store, sdk, board, bridge, config, base, pickup, close, sessions, denied, tick: (ms: number) => { now += ms; } };
}

test('a member without access to the pickup session and a blank starter leave no claim or fork', async () => {
  const h = await host();
  const topic = { post: 'other', message: 'other', author: 'member', name: 'Member', text: 'Please check this.' };
  expect(await h.pickup.pick(topic)).toBe(false);
  expect(await h.pickup.pick({ ...topic, author: 'owner', text: ' ' })).toBe(false);
  expect(h.board.inThread(topic.post)).toBeFalsy();
  expect(h.store.byChannel(topic.post)).toBeFalsy();
  expect(h.store.db.query('SELECT 1 FROM topic_pickups').get()).toBeNull();
  expect(h.sdk.forks).toEqual([]);
});

test('a new topic is claimed on the board, answered by a fork of the pickup session in its post, and completed with the answer', async () => {
  const h = await host();
  const topic = { post: 'topic-1', message: 'topic-1', author: 'owner', name: 'Owner', text: 'Which file defines the session forum?\nPlease cite it.' };
  expect(await h.pickup.pick(topic)).toBe(true);

  // The topic is a board task, claimed under the topic's own identity.
  const task = h.board.inThread('topic-1')!;
  expect(task).toMatchObject({ state: 'claimed', holder: topicPrincipal('topic-1'), text: topic.text });

  // A fork of the pickup session, not the session itself, is bound to the topic's post and gets the text as written.
  expect(h.sdk.forks).toEqual([{ from: sid, cwd: h.dir, title: 'Which file defines the session forum?' }]);
  const fork = h.store.byChannel('topic-1')!;
  expect(fork.threadId).not.toBe(h.base.threadId);
  expect(fork).toMatchObject({ model: 'claude-haiku-5-5', reasoningEffort: 'low' });
  expect(fork.harness?.nativeId).toBe(h.sdk.forks.length ? h.sdk.sessions.at(-1)!.sessionId : '');
  const q = h.sdk.queries.at(-1)!;
  expect(q.options.resume).toBe(fork.harness!.nativeId);
  await until(() => q.received.length === 1);
  expect(JSON.stringify(q.received[0]!.message.content)).toContain('Which file defines the session forum?\\nPlease cite it.');

  expect(await h.pickup.pick(topic)).toBe(false);
  expect(await h.pickup.pick({ ...topic, post: h.base.channelId, message: h.base.channelId })).toBe(false);

  // While the agent works, the claim is renewed; when its turn ends, the task completes with the agent's own answer.
  const until1 = h.board.inThread('topic-1')!.until!;
  h.tick(6 * 60_000);
  await h.pickup.settle();
  expect(h.board.inThread('topic-1')!.until!).toBeGreaterThanOrEqual(until1);
  q.emit({ type: 'system', subtype: 'init', model: 'claude-haiku-5-5', session_id: fork.harness!.nativeId });
  reply(q, 'topic-1', 'src/config.ts defines sessionForumId.');
  await until(() => !!h.store.db.query("SELECT 1 FROM response_receipts WHERE responseKey='harness-reply:topic-1' AND status='complete'").get());
  await h.pickup.settle();
  expect(h.board.inThread('topic-1')).toMatchObject({ state: 'completed', result: 'src/config.ts defines sessionForumId.' });
  expect(h.store.db.query('SELECT 1 FROM topic_pickups').get()).toBeNull();
});

test('a failed fork ends the claim and never sends the starter to the base session', async () => {
  const h = await host();
  const topic = starter('failed-fork');
  h.sdk.port.fork = async () => { throw new Error('private SDK failure'); };
  await expect(h.pickup.pick(topic)).rejects.toThrow('private SDK failure');
  h.tick(6 * 60_000);
  await h.pickup.settle();
  const task = h.board.inThread(topic.post)!;
  expect(task.state).toBe('failed');
  expect(task.reason).not.toContain('private SDK failure');
  expect(h.store.db.query('SELECT 1 FROM topic_pickups').get()).toBeNull();
  expect(h.sdk.queries).toHaveLength(0);
});

test('a superseded lease cannot block another post or settle under the replacement claim', async () => {
  const h = await host();
  await h.pickup.pick(starter('stale'));
  await h.pickup.pick(starter('fresh'));
  const task = h.board.inThread('stale')!;
  await h.board.workerControl({ actor: topicPrincipal('stale'), request: 'release', action: 'release', id: task.id, epoch: task.epoch });
  const replacement = await h.board.workerControl({ actor: 'swarm:other', request: 'other', action: 'claim', id: task.id, epoch: task.epoch });
  const before = h.board.inThread('fresh')!.until!;
  h.tick(6 * 60_000);
  await h.pickup.settle();
  expect(h.board.inThread('stale')).toEqual(replacement);
  expect(h.board.inThread('fresh')!.until!).toBeGreaterThan(before);
  expect(h.store.db.query('SELECT post FROM topic_pickups').all()).toEqual([{ post: 'fresh' }]);
});

for (const cut of ['create', 'claim', 'offer', 'saved']) {
  test('restart after a lost ' + cut + ' acknowledgement uses one child, prompt and task', async () => {
    const h = await host();
    const topic = starter('lost-' + cut);
    const create = h.board.createTask.bind(h.board); const control = h.board.workerControl.bind(h.board);
    const submit = h.bridge.submit.bind(h.bridge);
    if (cut === 'create') h.board.createTask = async (args) => { await create(args); throw new Error('offline'); };
    if (cut === 'claim') h.board.workerControl = async (args) => { await control(args); throw new Error('offline'); };
    if (cut === 'offer' || cut === 'saved') {h.bridge.submit = async (...args) => {
      if (cut === 'saved') await submit(...args);
      throw new Error('offline');
    };}
    await expect(h.pickup.pick(topic)).rejects.toThrow('offline');
    if (cut === 'saved') {
      await until(() => !!h.sdk.queries[0]?.received.length);
      reply(h.sdk.queries[0]!, topic.post, 'Already answered');
      await until(() => !!h.store.db.query("SELECT 1 FROM response_receipts WHERE status='complete'").get());
    }
    const id = h.board.inThread(topic.post)!.id;
    await h.close();
    const next = await host(h);
    await Promise.all([next.pickup.settle(), next.pickup.settle()]);
    const fork = next.store.byChannel(topic.post);
    expect(fork?.harness?.id).toBe('claude-sdk');
    expect(next.store.input(topic.post)?.threadId).toBe(fork!.threadId);
    expect(next.sdk.forks).toHaveLength(1);
    expect(next.sdk.queries).toHaveLength(1);
    const q = next.sdk.queries[0]!;
    await until(() => !!q.received.length);
    expect(q.received).toHaveLength(1);
    if (cut !== 'saved') {
      reply(q, topic.post, 'Recovered');
      await until(() => !!next.store.db.query("SELECT 1 FROM response_receipts WHERE status='complete'").get());
    }
    await next.pickup.settle();
    expect(next.board.inThread(topic.post)).toMatchObject({ id, state: 'completed', epoch: 1, result: cut === 'saved' ? 'Already answered' : 'Recovered' });
    expect(next.store.db.query('SELECT 1 FROM topic_pickups').get()).toBeNull();
  });
}

for (const change of ['edit', 'revocation', 'wrong base', 'timeout', 'later chat']) {
  test('recovery refuses an unsubmitted starter after ' + change, async () => {
    const h = await host();
    const topic = starter('pending');
    h.bridge.submit = async () => { throw new Error('offline'); };
    await expect(h.pickup.pick(topic)).rejects.toThrow('offline');
    await h.close();
    const next = await host(h);
    const child = next.store.byChannel(topic.post)!;
    if (change === 'edit') next.sessions.starter = async () => ({ ...topic, text: 'Edited instructions' });
    if (change === 'wrong base') next.sessions.base = () => child;
    if (change === 'revocation') next.denied.add(topic.post);
    if (change === 'timeout') next.tick(16 * 60_000);
    if (change === 'later chat') next.store.addInput('later', child.threadId, 'Unrelated chat', []);
    await next.pickup.settle();
    expect(next.board.inThread(topic.post)?.state).toBe('failed');
    expect(next.store.input(topic.post)).toBeUndefined();
    if (change === 'later chat') expect(next.store.input('later')?.text).toBe('Unrelated chat');
    expect(next.sdk.forks).toHaveLength(1);
    expect(next.sdk.queries).toHaveLength(0);
  });
}

test('a fork with an uncertain outcome is reported once, even after a second outage', async () => {
  const h = await host();
  const topic = starter('ambiguous');
  const fork = h.sessions.fork; const control = h.board.workerControl.bind(h.board);
  h.sessions.fork = async (...args) => { await fork(...args); throw new Error('connection lost'); };
  h.board.workerControl = async (args) => {
    if (args.action === 'fail') throw new Error('board offline');
    return control(args);
  };
  await expect(h.pickup.pick(topic)).rejects.toThrow('board offline');
  await h.close();
  const next = await host(h);
  await next.pickup.settle();
  expect(next.board.inThread(topic.post)).toMatchObject({ state: 'failed', reason: expect.stringContaining('could not be confirmed') });
  expect(next.sdk.forks).toHaveLength(1);
  expect(next.sdk.queries).toHaveLength(0);
  expect(next.store.db.query('SELECT 1 FROM topic_pickups').get()).toBeNull();
});

test('a duplicate gateway event, a concurrent timer and shutdown share a single launch', async () => {
  const h = await host();
  const topic = starter('duplicate');
  const gate = Promise.withResolvers<void>();
  const fork = h.sessions.fork;
  h.sessions.fork = async (...args) => { await gate.promise; return fork(...args); };
  const first = h.pickup.pick(topic);
  await until(() => h.board.inThread(topic.post)?.state === 'claimed');
  const second = h.pickup.pick(topic);
  const tick = h.pickup.settle();
  let done = false;
  const stop = h.pickup.stop().then(() => { done = true; });
  await Bun.sleep(1);
  expect(done).toBe(false);
  gate.resolve();
  expect(await first).toBe(true);
  expect(await second).toBe(false);
  await Promise.all([tick, stop]);
  expect(h.sdk.forks).toHaveLength(1);
  expect(h.store.inputs()).toHaveLength(1);
  expect(h.store.inputs(h.base.threadId)).toHaveLength(0);
});

test('a lost claim while the SDK is forking prevents the first prompt', async () => {
  const h = await host();
  const topic = starter('released');
  const fork = h.sessions.fork;
  h.sessions.fork = async (...args) => {
    const task = h.board.inThread(topic.post)!;
    await h.board.workerControl({ actor: topicPrincipal(topic.post), request: 'lost', action: 'release', id: task.id, epoch: task.epoch });
    return fork(...args);
  };
  await h.pickup.pick(topic);
  expect(h.board.inThread(topic.post)?.state).toBe('ready');
  expect(h.sdk.queries).toHaveLength(0);
  expect(h.store.inputs()).toHaveLength(0);
});

test('a saved but unsent starter resumes once, while an unacknowledged turn never replays', async () => {
  const h = await host();
  const topic = starter('unsent');
  const query = h.sdk.port.query.bind(h.sdk.port);
  h.sdk.port.query = async () => { throw new Error('offline'); };
  await h.pickup.pick(topic);
  expect(h.store.input(topic.post)?.state).toBe('new');
  await h.close();
  h.sdk.port.query = query;
  const next = await host(h);
  await next.pickup.settle();
  await until(() => next.sdk.queries[0]?.received.length === 1);
  expect(next.board.inThread(topic.post)?.state).toBe('claimed');
  await next.close();
  const last = await host(next);
  await last.pickup.settle();
  expect(last.board.inThread(topic.post)?.state).toBe('failed');
  expect(last.sdk.queries).toHaveLength(1);
  expect(last.sdk.queries[0]!.received).toHaveLength(1);
  expect(last.store.input(topic.post)?.state).toBe('unknown');
});

test('a failed renewal leaves other posts live and retries only the affected post', async () => {
  const h = await host();
  await h.pickup.pick(starter('blocked'));
  await h.pickup.pick(starter('live'));
  const control = h.board.workerControl.bind(h.board);
  const renewals: string[] = [];
  h.board.workerControl = async (args) => {
    if (args.action === 'renew') {
      renewals.push(args.actor);
      if (args.actor === topicPrincipal('blocked') && renewals.length === 1) throw new Error('temporary');
    }
    return control(args);
  };
  h.tick(6 * 60_000);
  await expect(h.pickup.settle()).rejects.toThrow('reconcile');
  await h.pickup.settle();
  expect(renewals).toEqual([topicPrincipal('blocked'), topicPrincipal('live'), topicPrincipal('blocked')]);
});

test('a legacy pickup settles from the final receipt even with older progress and a lost completion response', async () => {
  const h = await host();
  const topic = starter('legacy');
  await h.pickup.pick(topic);
  h.store.db.query('INSERT INTO response_receipts VALUES (?,?,?)').run('harness-reply:' + topic.message, 'working', 'progress');
  reply(h.sdk.queries[0]!, topic.post, 'Done once');
  await until(() => !!h.store.db.query("SELECT 1 FROM response_receipts WHERE status='complete'").get());
  h.store.db.exec('ALTER TABLE topic_pickups DROP COLUMN stage; ALTER TABLE topic_pickups DROP COLUMN origin; ALTER TABLE topic_pickups DROP COLUMN child;');
  await h.close();
  const next = await host(h);
  const control = next.board.workerControl.bind(next.board);
  let calls = 0;
  next.board.workerControl = async (args) => { calls++; await control(args); throw new Error('reply lost'); };
  await expect(next.pickup.settle()).rejects.toThrow('reconcile');
  await next.pickup.settle();
  expect(next.board.inThread(topic.post)).toMatchObject({ state: 'completed', result: 'Done once' });
  expect(calls).toBe(1);
  expect(next.store.db.query('SELECT 1 FROM topic_pickups').get()).toBeNull();
});

test('losing access before an unsent starter drains keeps it out of subsequent chat', async () => {
  const h = await host();
  const topic = starter('revoked');
  const query = h.sdk.port.query.bind(h.sdk.port);
  h.sdk.port.query = async () => { throw new Error('start failed'); };
  await h.pickup.pick(topic);
  expect(h.store.input(topic.post)?.state).toBe('new');
  h.sdk.port.query = query;
  h.denied.add(topic.post);
  await h.pickup.settle();
  expect(h.board.inThread(topic.post)?.state).toBe('failed');
  expect(h.store.input(topic.post)).toBeUndefined();
  h.denied.clear();
  await h.bridge.submit({ channelId: topic.post, id: 'later', userId: 'owner', name: 'Owner', text: 'Fresh input' });
  await until(() => !!h.sdk.queries[0]?.received.length);
  expect(h.sdk.queries[0]!.received).toHaveLength(1);
  expect(JSON.stringify(h.sdk.queries[0]!.received)).toContain('Fresh input');
  expect(JSON.stringify(h.sdk.queries[0]!.received)).not.toContain(topic.text);
});

test('the Discord gateway preserves starter order during a slow fork, a redelivery and a quick follow-up', async () => {
  const h = await host();
  h.store.saveBinding({ ...h.base, channelId: '100' });
  const adapter = new DiscordAdapter({ ...h.config, pickupSession: h.base.threadId }, h.store);
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const fork = h.sdk.port.fork.bind(h.sdk.port);
  h.sdk.port.fork = async (...args) => { entered.resolve(); await gate.promise; return fork(...args); };
  const guild = { members: { fetch: async () => ({ isCommunicationDisabled: () => false }) }, roles: { fetch: async () => {} } };
  const tag = { id: '700000000000000001', name: 'Diswarm chat' };
  const channel = (id: string) => ({
    guildId: 'guild', guild, id, parentId: forum, type: ChannelType.PublicThread, isThread: () => true,
    appliedTags: id === '700' ? [tag.id] : [],
    messages: { fetch: async () => new Map() }
  });
  Object.defineProperty(adapter.client, 'user', { value: { id: 'bot' }, writable: true });
  const parent = { id: forum, type: ChannelType.GuildForum, guildId: 'guild', permissionsFor: () => ({ has: () => true }) };
  Object.assign(adapter, { sessionForum: { ...parent, availableTags: [tag] } });
  adapter.client.channels.fetch = (async (id: string) => id === forum ? parent : channel(id)) as unknown as typeof adapter.client.channels.fetch;
  const emit = (id: string, channelId: string, content: string, author = 'owner') =>
    adapter.client.emit(Events.MessageCreate, { id, channelId, channel: channel(channelId), guildId: 'guild',
      author: { id: author, username: author, bot: false }, content, attachments: new Map(), react: async () => {}, reply: async () => {} } as unknown as ClientEvents[Events.MessageCreate][0]);
  try {
    adapter.connect(h.bridge);
    await adapter.catchUp();
    emit('500', '500', 'First question');
    await entered.promise;
    emit('501', '500', 'Additional context');
    emit('502', '500', 'Not my session', 'member');
    emit('600', '600', '!task\nFor the other worker');
    emit('650', '650', '!plan <@123456789012345678>\n[{"text":"Publish"}]');
    emit('700', '700', 'For the independent listener');
    emit('101', '100', 'Unrelated parent conversation');
    await until(() => h.store.hasInput('101', h.base.threadId));
    gate.resolve();
    await until(() => h.store.hasInput('500'));
    emit('500', '500', 'First question');
    await adapter.quiesce();
    const child = h.store.byChannel('500')!;
    expect(h.sdk.forks).toHaveLength(1);
    expect(h.store.inputs(child.threadId).map(i => i.id)).toEqual(['500', '501']);
    expect(h.store.inputs(h.base.threadId).map(i => i.id)).toEqual(['101']);
    expect(h.store.byChannel('600')).toBeUndefined();
    expect(h.store.byChannel('650')).toBeUndefined();
    expect(h.store.byChannel('700')).toBeUndefined();
    expect(h.store.hasInput('700')).toBe(false);
    const sent = h.sdk.queries.find(q => q.options.resume === child.harness?.nativeId);
    expect(sent?.received.map(msg => msg.uuid)).toEqual([messageUuid('500'), messageUuid('501')]);
  } finally {
    gate.resolve();
    await adapter.close();
  }
}, 4000);
