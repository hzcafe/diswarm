import { afterEach, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Bridge } from '../src/bridge.js';
import { DiscordApprovalReviews } from '../src/discord-approval-review.js';
import type { CanUseTool } from '@anthropic-ai/claude-agent-sdk';
import { ClaudeSdkSessions } from '../src/claude-sdk.js';
import { fakeSdk } from './claude-sdk-fixture.js';
import { prepareUploads } from '../src/uploads.js';
import { defaultArtifacts } from '../src/config.js';
import { approvalMenu } from '../src/approvals.js';
import { RpcError } from '../src/codex.js';
import { artifactUploads } from '../src/artifacts.js';
import { MissingMessageError, MissingThreadError } from '../src/chat.js';
import { Store } from '../src/store.js';
import type { Config } from '../src/config.js';
import type { Binding, ChatPort, CodexPort, Delivery, ApprovalRequest, JsonObject, RequestId, Thread, ThreadDescriptor, Turn } from '../src/types.js';
import type { ButtonInteraction } from 'discord.js';
import { approvalDelivery } from '../src/approval-card.js';
import { message, turnDelivery } from '../src/render.js';
import type { AccountRateLimits } from '../src/types.js';

const config: Config = { guildId: '1', channelId: 'index', sessionForumId: '300000000000000001', allowedUserIds: ['alice', 'bob'], approverUserIds: ['alice'],
  autoDiscover: false, projectRoots: ['/work'], socketPath: '/codex.sock', stateDir: '/unused' };
const binding: Binding = { threadId: 't1', channelId: 'c1', parentThreadId: null, label: 'Project', cwd: '/work/project',
  since: 0, initialTurnId: null, checkpoint: null };

class FakeCodex extends EventEmitter implements CodexPort {
  connected = true; epoch = 'connection-1';
  calls: Array<{ method: string; params: JsonObject }> = [];
  responses: Array<{ id: RequestId; result: unknown }> = [];
  thread: Thread = { id: 't1', cwd: '/work/project', status: { type: 'idle' }, canAcceptDirectInput: true };
  turns: Turn[] = [];
  queue: Array<{ id: string; clientUserMessageId: string }> = [];
  failAdd = false;
  rateLimits: AccountRateLimits = { rateLimits: { limitId: 'codex', primary: { usedPercent: 35, windowDurationMins: 10080, resetsAt: null } } };
  /** What `account/usage/read` reports for a thread. Null is an account without a billing route. */
  threadUsage: object | null | Error = null;
  async request<T>(method: string, params: JsonObject = {}): Promise<T> {
    this.calls.push({ method, params });
    let result: unknown;
    if (method === 'thread/read') result = { thread: structuredClone(this.thread) };
    else if (method === 'thread/goal/get') result = { goal: null };
    else if (method === 'account/rateLimits/read') result = this.rateLimits;
    else if (method === 'account/usage/read') { if (this.threadUsage instanceof Error) throw this.threadUsage; result = { summary: {}, threadUsage: this.threadUsage }; }
    else if (method === 'thread/resume') result = { thread: this.thread };
    else if (method === 'thread/loaded/list') result = { data: [this.thread.id] };
    else if (method === 'thread/turns/list') {
      const start = Number(params.cursor ?? 0); const end = start + Number(params.limit ?? 50);
      result = { data: this.turns.toReversed().slice(start, end), nextCursor: end < this.turns.length ? String(end) : null };
    }
    else if (method === 'thread/queue/list') result = { data: [...this.queue] };
    else if (method === 'thread/queue/add') {
      const queuedSubmission = { id: `q${this.queue.length}`, clientUserMessageId: params.clientUserMessageId as string };
      this.queue.push(queuedSubmission);
      if (this.failAdd) throw new Error('reply lost after commit');
      result = { queuedSubmission };
    } else if (method === 'thread/queue/start') {
      this.queue = this.queue.filter(q => q.id !== params.queuedSubmissionId);
      this.thread.status = { type: 'active' }; result = { turn: { id: 'new-turn' } };
    } else result = {};
    return result as T;
  }
  async respond(id: RequestId, result: unknown): Promise<void> { this.responses.push({ id, result }); }
}
class FakeChat implements ChatPort {
  sent: Array<{ channel: string; delivery: Delivery; nonce: string; id: string }> = [];
  edits: Array<{ channel: string; id: string; delivery: Delivery }> = [];
  fail = false;
  missing = new Set<string>();
  created: Array<{ thread: ThreadDescriptor; replacing?: string }> = [];
  async checkThread(channel: string): Promise<void> { if (this.missing.has(channel)) throw new MissingThreadError(channel); }
  async createThread(thread: ThreadDescriptor, replacing?: string): Promise<string> {
    this.created.push({ thread, replacing }); return `created-${this.created.length}`;
  }
  async send(channel: string, delivery: Delivery, nonce: string): Promise<string> {
    await this.checkThread(channel);
    if (this.fail) throw new Error('Discord disconnected');
    const id = `message-${this.sent.length}`; this.sent.push({ channel, delivery, nonce, id }); return id;
  }
  async edit(channel: string, id: string, delivery: Delivery): Promise<void> {
    await this.checkThread(channel); this.edits.push({ channel, id, delivery });
  }
}
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).toReversed()) await fn(); });
function fixture(store = new Store(':memory:'), settings = config) {
  store.saveBinding({ ...binding });
  const codex = new FakeCodex(); const chat = new FakeChat();
  const bridge = new Bridge({ config: settings, codex, store, chat, log: () => {} });
  cleanup.push(() => store.close()); cleanup.push(() => bridge.stop());
  return { bridge, codex, chat, store };
}
function approval(id: string | number = 9): ApprovalRequest {
  return { id, method: 'item/commandExecution/requestApproval', params: { threadId: 't1', turnId: 'turn1', itemId: 'command1', command: 'git status', availableDecisions: ['accept', 'decline'] } };
}

test('discovery stops when the daemon cycles through previously visited pages', async () => {
  const { bridge, codex } = fixture();
  const cursors: Array<string | null> = [];
  const request = codex.request.bind(codex);
  codex.request = async <T>(method: string, params?: Record<string, string | null>) => {
    if (method !== 'thread/loaded/list') return request<T>(method, params);
    cursors.push(params?.cursor ?? null);
    if (cursors.length > 3) throw new Error('Requested a fourth page');
    const page = { data: [], nextCursor: params?.cursor === 'a' ? 'b' : 'a' };
    return page as T;
  };
  await expect(bridge.codexSessions.sessions()).rejects.toThrow('repeated a page');
  expect(cursors).toEqual([null, 'a', 'b']);
});

test('discovery skips ephemeral sessions before requesting history or creating a Discord thread', async () => {
  const store = new Store(':memory:');
  const codex = new FakeCodex(); const chat = new FakeChat();
  const bridge = new Bridge({ config: { ...config, autoDiscover: true }, codex, store, chat });
  try {
    codex.thread.ephemeral = true;
    expect(await bridge.codexSessions.sessions()).toEqual([]);
    await bridge.codexSessions.notification({ method: 'thread/started', params: { thread: codex.thread } });
    await expect(bridge.codexSessions.attach(codex.thread.id)).rejects.toThrow('ephemeral');
    expect(codex.calls.map(call => call.method)).toEqual(['thread/loaded/list', 'thread/read', 'thread/read']);
    expect(chat.created).toHaveLength(0);
    codex.thread.ephemeral = false;
    expect((await bridge.codexSessions.sessions()).map(thread => thread.id)).toEqual([codex.thread.id]);
  } finally { await bridge.stop(); store.close(); }
});

test.each(['command', 'diff'])('late %s details repair the same pending prompt and enable it only after delivery', async kind => {
  const { bridge, codex, store } = fixture();
  const packet: ApprovalRequest = kind === 'command' ? approval() : { id: 7, method: 'item/fileChange/requestApproval',
    params: { threadId: 't1', turnId: 'turn1', itemId: 'patch' } };
  if (kind === 'command') delete packet.params.command;
  await bridge.codexSessions.serverRequest(structuredClone(packet));
  await Bun.sleep(0); await bridge.flush();
  const prompt = store.pendingApprovals()[0]!;
  expect(prompt.reviewDelivery).toBe('unavailable');
  expect(approvalDelivery(prompt).buttons?.map(b => b.label)).toEqual(['Review privately']);
  await expect(bridge.decide({ token: prompt.token, action: 'accept', channelId: 'c1', userId: 'alice' })).rejects.toThrow('not offered');
  await bridge.codexSessions.notification({ method: 'item/started', params: { threadId: 't1', turnId: 'turn1', item: kind === 'command'
    ? { id: 'command1', type: 'commandExecution', command: 'git status', cwd: '/work/project' }
    : { id: 'patch', type: 'fileChange', changes: [{ path: '/work/file.txt', diff: '+actual diff' }] } } });
  expect(store.approval(prompt.token)!.reviewDelivery).toBe('pending');
  await expect(bridge.decide({ token: prompt.token, action: 'accept', channelId: 'c1', userId: 'alice' })).rejects.toThrow('not been delivered');
  await bridge.flush();
  expect(store.approval(prompt.token)!.reviewDelivery).toBe('ready');
  const repaired = store.approval(prompt.token)!.packet;
  await bridge.codexSessions.serverRequest(structuredClone(packet));
  expect(store.approval(prompt.token)!.packet).toBe(repaired);
  await bridge.decide({ token: prompt.token, action: 'accept', channelId: 'c1', userId: 'alice' });
  expect(codex.responses).toHaveLength(1);
  await bridge.codexSessions.serverRequest(structuredClone(packet));
  expect(store.approval(prompt.token)!.state).toBe('submitted');
});

test('same-ID daemon replay can supply missing details without creating a second approval', async () => {
  const { bridge, store } = fixture();
  const packet = approval(); delete packet.params.command;
  await bridge.codexSessions.serverRequest(packet);
  const token = store.pendingApprovals()[0]!.token;
  await bridge.codexSessions.serverRequest(approval());
  await Bun.sleep(0); await bridge.flush();
  expect(store.pendingApprovals()).toHaveLength(1);
  expect(store.approval(token)!.reviewDelivery).toBe('ready');
  expect(JSON.parse(store.approval(token)!.packet).params.command).toBe('git status');
});

test('terminal completion survives history failure and later hydration repairs final text', async () => {
  const { bridge, codex, store } = fixture();
  await bridge.codexSessions.notification({ method: 'turn/started', params: { threadId: 't1', turn: { id: 'turn1', status: 'inProgress' } } });
  await bridge.codexSessions.serverRequest(approval());
  const prompt = store.pendingApprovals()[0]!;
  const request = codex.request.bind(codex);
  codex.request = async (method, params) => { if (method === 'thread/turns/list') throw new Error('History unavailable'); return request(method, params); };
  await bridge.codexSessions.notification({ method: 'turn/completed', params: { threadId: 't1', turn: { id: 'turn1', status: 'completed' } } });
  expect(store.turnState('t1', 'turn1')!.turn.status).toBe('completed');
  expect(store.approval(prompt.token)!.state).toBe('resolved');
  expect(store.binding('t1')!.checkpoint).toBeNull();
  await expect(bridge.decide({ token: prompt.token, action: 'accept', channelId: 'c1', userId: 'alice' })).rejects.toThrow('no longer active');
  codex.request = request;
  codex.turns = [{ id: 'turn1', status: 'completed', items: [{ id: 'answer', type: 'agentMessage', text: 'Recovered answer.' }] }];
  await bridge.codexSessions.sync();
  expect(store.turnState('t1', 'turn1')!.turn.items![0]!.text).toBe('Recovered answer.');
  expect(store.binding('t1')!.checkpoint).toBe('turn1');
});

test('sync brings a finished sub-agent up to date from its history when Codex will not resume it', async () => {
  const store = new Store(':memory:');
  store.saveBinding({ ...binding });
  store.saveBinding({ ...binding, threadId: 'child', parentThreadId: 't1', label: 'Pasteur' });
  const codex = new FakeCodex(); const chat = new FakeChat(); const logs: string[] = [];
  const bridge = new Bridge({ config, codex, store, chat, log: line => logs.push(line) });
  cleanup.push(() => store.close()); cleanup.push(() => bridge.stop());
  const request = codex.request.bind(codex);
  codex.request = async (method, params) => {
    if (method === 'thread/resume' && params?.threadId === 'child') throw new RpcError(-32600, 'cannot resume an unloaded multi-agent v2 sub-agent through its parent');
    if (method === 'thread/turns/list' && params?.threadId === 't1') { const empty = { data: [] }; return empty as never; }
    return request(method, params);
  };
  codex.turns = [{ id: 'turn9', status: 'completed', items: [{ id: 'answer', type: 'agentMessage', text: 'Sub-agent report.' }] }];
  await bridge.codexSessions.sync();
  expect(store.turnState('child', 'turn9')?.turn).toMatchObject({ status: 'completed', items: [{ text: 'Sub-agent report.' }] });
  expect(logs.filter(line => line.startsWith('Sync '))).toEqual([]);
  // A session of its own that fails to resume is still reported.
  codex.request = async (method, params) => { if (method === 'thread/resume') throw new RpcError(-32600, 'thread not found'); return request(method, params); };
  (bridge.codexSessions as unknown as { subscribed: Set<string> }).subscribed.clear();
  await bridge.codexSessions.sync();
  expect(logs.filter(line => line.startsWith('Sync '))).toEqual(['Sync t1: Error: thread not found']);
});

test('a sync that loses Codex stops there, since the next connection starts it again', async () => {
  const store = new Store(':memory:');
  for (const id of ['t1', 't2', 't3']) store.saveBinding({ ...binding, threadId: id, channelId: 'c-' + id });
  const codex = new FakeCodex(); const chat = new FakeChat(); const logs: string[] = [];
  const bridge = new Bridge({ config, codex, store, chat, log: line => logs.push(line) });
  cleanup.push(() => store.close()); cleanup.push(() => bridge.stop());
  const request = codex.request.bind(codex);
  codex.request = async (method, params) => {
    if (method === 'thread/resume') { codex.connected = false; throw new Error('Codex disconnected; request outcome may be unknown'); }
    return request(method, params);
  };
  await bridge.codexSessions.sync();
  expect(logs.filter(line => line.startsWith('Sync '))).toEqual(['Sync t1: Error: Codex disconnected; request outcome may be unknown']);
  expect(logs.filter(line => line.startsWith('Goal sync '))).toHaveLength(1);

  // The same holds while it attaches newly found sessions.
  const found = new Store(':memory:'); const lost = new FakeCodex(); const notes: string[] = [];
  const discovering = new Bridge({ config: { ...config, autoDiscover: true }, codex: lost, store: found, chat: new FakeChat(), log: line => notes.push(line) });
  cleanup.push(() => found.close()); cleanup.push(() => discovering.stop());
  const ask = lost.request.bind(lost);
  let reads = 0;
  lost.request = async (method, params) => {
    if (method === 'thread/loaded/list') { const loaded = { data: ['n1', 'n2', 'n3'] }; return loaded as never; }
    if (method === 'thread/read') { if (++reads <= 3) { const read = { thread: { ...lost.thread, id: params?.threadId } }; return read as never; } lost.connected = false; throw new Error('Codex is disconnected'); }
    return ask(method, params);
  };
  await discovering.codexSessions.sync();
  expect(notes.filter(line => line.startsWith('Attach '))).toHaveLength(1);
});

test('an uncertain decision is not retried without fresh daemon evidence, and terminal prompts never reopen', async () => {
  const { bridge, codex, store } = fixture();
  await bridge.codexSessions.serverRequest(approval());
  await Bun.sleep(0); await bridge.flush();
  const prompt = store.pendingApprovals()[0]!;
  const respond = codex.respond.bind(codex);
  codex.respond = async () => { throw new Error('Write outcome unknown'); };
  await expect(bridge.decide({ token: prompt.token, action: 'accept', channelId: 'c1', userId: 'alice', interactionId: 'old-click' })).rejects.toThrow('Write outcome unknown');
  expect(store.approval(prompt.token)!.state).toBe('uncertain');
  codex.respond = respond;
  await expect(bridge.decide({ token: prompt.token, action: 'accept', channelId: 'c1', userId: 'alice' })).rejects.toThrow('no longer active');
  await bridge.codexSessions.sync();
  expect(codex.responses).toHaveLength(0);
  await bridge.codexSessions.serverRequest(approval());
  await Bun.sleep(0); await bridge.flush();
  expect(store.approval(prompt.token)!.state).toBe('pending');
  await expect(bridge.decide({ token: prompt.token, action: 'accept', channelId: 'c1', userId: 'alice', interactionId: 'old-click' })).rejects.toThrow('already handled');
  expect(store.approval(prompt.token)!.state).toBe('pending');
  await bridge.decide({ token: prompt.token, action: 'decline', channelId: 'c1', userId: 'alice', interactionId: 'fresh-click' });
  expect(codex.responses).toEqual([{ id: 9, result: { decision: 'decline' } }]);
  expect(store.db.query('SELECT interaction,actor,action FROM discord_approval_decisions WHERE token=? ORDER BY rowid').all(prompt.token))
    .toEqual([{ interaction: 'old-click', actor: 'alice', action: 'accept' }, { interaction: 'fresh-click', actor: 'alice', action: 'decline' }]);
  await bridge.codexSessions.notification({ method: 'serverRequest/resolved', params: { requestId: 9 } });
  await bridge.codexSessions.serverRequest(approval());
  expect(store.approval(prompt.token)!.state).toBe('resolved');
});

const commandItem = (id: string, command: string, status: string) => ({ id, type: 'commandExecution', command, status });

test('live history replays keep completed items and apply the first completion of each new item in order', async () => {
  const { bridge, codex, store } = fixture();
  const linked = store.binding('t1')!;
  codex.turns = [{ id: 'live', status: 'inProgress', items: [commandItem('first', 'original', 'completed')] }];
  await bridge.codexSessions.reconcile(linked);
  codex.turns[0]!.items = [
    commandItem('first', 'stale', 'inProgress'), commandItem('next', 'starting', 'inProgress'),
    commandItem('next', 'finished', 'completed'), commandItem('next', 'late', 'inProgress'),
    { id: 'input', type: 'userMessage' },
  ];
  await bridge.codexSessions.reconcile(linked);
  const saved = store.turnState('t1', 'live')!;
  expect(saved.turn.items).toEqual([commandItem('first', 'original', 'completed'), commandItem('next', 'finished', 'completed'), { id: 'input', type: 'userMessage' }]);
  expect(saved.completedItemIds).toEqual(['first', 'next']);
  expect(saved.lastItemId).toBe('next');
});

test('terminal history without an item list preserves individual completion evidence', async () => {
  const { bridge, codex, store, chat } = fixture();
  for (const [method, id] of [['item/completed', 'published'], ['item/started', 'draft']] as const) {
    await bridge.codexSessions.notification({ method, params: {
      threadId: 't1', turnId: 'turn', item: { type: 'agentMessage', id, text: id },
    } });
  }
  codex.turns = [{ id: 'turn', status: 'completed' }];
  await bridge.codexSessions.reconcile(store.binding('t1')!);
  await bridge.flush();
  expect(chat.sent.at(-1)!.delivery.content).toBe('published');
  expect(store.turnState('t1', 'turn')?.completedItemIds).toEqual(['published']);
  expect(store.binding('t1')!.checkpoint).toBeNull();
  for (const itemsView of ['notLoaded', 'summary'] as const) {
    const snapshot: Turn = { id: 'turn', status: 'completed', itemsView, items: itemsView === 'notLoaded' ? [] : [
      { id: 'summary', type: 'agentMessage', text: 'summary text' },
    ] };
    codex.turns = [snapshot];
    await bridge.codexSessions.notification({ method: 'turn/completed', params: { threadId: 't1', turn: snapshot } });
    expect(store.turnState('t1', 'turn')?.completedItemIds).toEqual(['published']);
    expect(store.binding('t1')!.checkpoint).toBeNull();
  }
  codex.turns.push({ id: 'newer', status: 'completed', items: [] });
  await bridge.codexSessions.reconcile(store.binding('t1')!);
  expect(store.binding('t1')!.checkpoint).toBeNull();
  codex.turns[0] = { id: 'turn', status: 'completed', itemsView: 'full', items: [{ id: 'final', type: 'agentMessage', text: 'final answer' }] };
  await bridge.codexSessions.reconcile(store.binding('t1')!);
  expect(store.turnState('t1', 'turn')?.completedItemIds).toEqual(['final']);
  expect(store.binding('t1')!.checkpoint).toBe('newer');
});

test('invalid output is quarantined without blocking approvals and resumes when its content changes', async () => {
  const { bridge, chat, store } = fixture();
  let attempts = 0;
  const send = chat.send.bind(chat);
  chat.send = async (channel, delivery, nonce) => {
    if (delivery.content === 'Invalid output') { attempts++; throw Object.assign(new Error('Invalid form body'), { code: 50035 }); }
    return send(channel, delivery, nonce);
  };
  store.enqueue('bad', 'c1', { content: 'Invalid output' });
  await bridge.codexSessions.serverRequest(approval());
  await Bun.sleep(0); await bridge.flush();
  expect(attempts).toBe(1);
  expect(store.blockedDeliveries('c1').map(r => r.key)).toEqual(['bad']);
  expect(store.pendingApprovals()[0]!.reviewDelivery).toBe('ready');
  expect(chat.sent.some(s => s.delivery.content.includes('rejected the message format'))).toBe(true);
  expect(chat.sent.some(s => s.delivery.content.includes('/diswarm retry'))).toBe(false);
  await bridge.flush(); expect(attempts).toBe(1);
  chat.send = send;
  store.revise('bad', { content: 'Corrected output' });
  await bridge.flush();
  expect(store.blockedDeliveries()).toHaveLength(0);
  expect(chat.sent.some(s => s.delivery.content === 'Corrected output')).toBe(true);
});

test('oversized reviews explain the limit without retry loops; daemon replay after a config change restores delivery', async () => {
  const { bridge, store, chat, codex } = fixture();
  // The fixture passes the same config object through the bridge. Restore it after this check.
  const previous = config.artifacts;
  config.artifacts = { enabled: true, roots: [], maxFiles: 4, maxFileBytes: 10, maxTotalBytes: 12, cacheBytes: 1000, retentionDays: 7 };
  try {
    const packet = approval(); packet.params.reason = 'Review context. '.repeat(400);
    await bridge.codexSessions.serverRequest(packet);
    await Bun.sleep(0); await bridge.flush();
    const prompt = store.pendingApprovals()[0]!;
    expect(prompt.reviewDelivery).toBe('unavailable');
    expect(chat.sent.find(s => s.delivery.approvalReview)?.delivery.buttons?.map(b => b.label)).toEqual(['Review privately']);
    await expect(bridge.decide({ token: prompt.token, action: 'accept', channelId: 'c1', userId: 'alice' })).rejects.toThrow('not been delivered');
    const delivered = chat.sent.length;
    await bridge.flush(); await bridge.flush();
    expect(chat.sent).toHaveLength(delivered);
    expect(chat.sent.find(s => s.delivery.approvalReview)?.delivery.artifactNotes?.join()).toContain('exceed the attachment size limit');
    config.artifacts = previous;
    codex.epoch = 'connection-2';
    await bridge.codexSessions.serverRequest(packet);
    await Bun.sleep(0); await bridge.flush();
    const replay = store.pendingApprovals().find(a => a.epoch === codex.epoch)!;
    expect(replay.reviewDelivery).toBe('ready');
    await bridge.decide({ token: replay.token, action: 'accept', channelId: 'c1', userId: 'alice' });
  } finally { config.artifacts = previous; }
});

test('a transient failure while retrying attachments does not hold up later messages', async () => {
  const { bridge, chat, store } = fixture();
  store.enqueue('reply', 'c1', { content: 'Reply with files', file: { name: 'response.md', content: 'Full answer' } });
  store.delivered(store.outgoing()[0]!, 'existing-message', undefined, true);
  store.db.query('UPDATE outbox SET nextAttempt = 0').run();
  store.enqueue('later', 'c1', { content: 'Later message' });
  chat.edit = async () => { throw Object.assign(new Error('Temporary network failure'), { code: 'ECONNRESET' }); };
  await bridge.flush();
  expect(chat.sent.map(s => s.delivery.content)).toEqual(['Later message']);
  expect(store.messageId('reply')).toBe('existing-message');
  expect(store.db.query<{ partial: number; pending: number }, []>("SELECT partial, pending FROM outbox WHERE key = 'reply'").get()).toEqual({ partial: 1, pending: 1 });
});

test('slow scheduled syncs coalesce so new user work does not wait behind duplicate polls', async () => {
  const { bridge, codex } = fixture();
  let release!: () => void;
  let calls = 0;
  const held = new Promise<void>(resolve => { release = resolve; });
  bridge.codexSessions.sync = async () => { calls++; await held; };
  bridge.start();
  try {
    await Bun.sleep(0);
    for (let i = 0; i < 20; i++) codex.emit('ready');
    const submitted = bridge.serial(async () => calls);
    release();
    expect(await submitted).toBe(1);
    codex.emit('ready');
    await bridge.serial(async () => {});
    expect(calls).toBe(2);
  } finally { release(); }
});

test('deleted threads move all agents, queued output and live controls without replaying delivered history or changing Codex', async () => {
  const { bridge, codex, chat, store } = fixture();
  store.saveBinding({ ...binding, checkpoint: 'completed' });
  const child = { ...binding, threadId: 'child', parentThreadId: 't1', label: 'Reviewer' };
  store.saveBinding(child);
  store.addInput('input', 't1', 'queued instruction');
  store.inputState('input', 'queued', 'queue-id');
  store.setMeta('inbox-cursor:c1', 'old-cursor');
  store.enqueue('attached:t1', 'c1', { content: 'Connected' });
  const done = { turn: { id: 'completed', status: 'completed' as const }, completedItemIds: [], lastItemId: null };
  store.publishTurn(binding, done, { content: 'Old delivered history' });
  const active = { turn: { id: 'active', status: 'inProgress' as const }, completedItemIds: [], lastItemId: null };
  store.publishTurn(child, active, { content: 'Reviewer working' });
  const goal = { threadId: 't1', objective: 'Current goal', status: 'active' as const, tokensUsed: 0,
    timeUsedSeconds: 0, tokenBudget: null, createdAt: 1, updatedAt: 1 };
  store.publishGoal(binding, { goal, deliveryKey: 'goal:t1:current', version: 'goal-version', epoch: codex.epoch }, { content: 'Current goal controls' });
  const prompt = store.addApproval(codex.epoch, approval(), 'c1');
  store.enqueue(`approval:${prompt.token}`, 'c1', approvalDelivery(prompt, binding));
  for (const row of store.outgoing()) store.delivered(row, `old:${row.key}`);
  store.enqueue('pending-reply', 'c1', { content: 'Undelivered reply' });
  const stale = store.outgoing()[0]!;
  chat.missing.add('c1');
  await Promise.all([bridge.serial(() => bridge.recoverChannel('c1')), bridge.serial(() => bridge.recoverChannel('c1'))]);
  expect(chat.created).toHaveLength(1);
  expect(chat.created[0]!.replacing).toBe('c1');
  expect(store.byChannel('c1')).toBeUndefined();
  expect(store.binding('t1')!.channelId).toBe('created-1');
  expect(store.binding('child')!.channelId).toBe('created-1');
  expect(store.binding('t1')!.checkpoint).toBe('completed');
  expect(store.inputs()[0]).toMatchObject({ state: 'queued', queueId: 'queue-id' });
  expect(store.getMeta('inbox-cursor:c1')).toBeNull();
  expect(store.approval(prompt.token)).toMatchObject({ channel: 'created-1', state: 'pending' });
  expect(codex.calls).toHaveLength(0);
  expect(codex.responses).toHaveLength(0);
  store.delivered(stale, 'late-old-message'); store.retry(stale);
  expect(store.messageId('pending-reply')).toBeNull();
  await bridge.flush();
  expect(chat.sent.map(s => s.channel)).toEqual(Array(5).fill('created-1'));
  expect(chat.sent.some(s => s.delivery.content === 'Old delivered history')).toBe(false);
  expect(chat.sent.some(s => s.delivery.content === 'Reviewer working')).toBe(true);
  await expect(bridge.decide({ token: prompt.token, action: 'accept', channelId: 'c1', userId: 'alice' })).rejects.toThrow('no longer active');
  await bridge.decide({ token: prompt.token, action: 'accept', channelId: 'created-1', userId: 'alice' });
  expect(codex.responses).toEqual([{ id: 9, result: { decision: 'accept' } }]);
});

test('attach repairs a deleted thread again after replacement; access failures and excluded projects never recreate it', async () => {
  const { bridge, chat, store } = fixture();
  chat.missing.add('c1');
  expect((await bridge.codexSessions.attach('t1')).channelId).toBe('created-1');
  chat.missing.add('created-1');
  expect((await bridge.codexSessions.attach('t1')).channelId).toBe('created-2');
  expect(chat.created.map(c => c.replacing)).toEqual(['c1', 'created-1']);
  chat.checkThread = async () => { throw new Error('Missing Access'); };
  await expect(bridge.codexSessions.attach('t1')).rejects.toThrow('Missing Access');
  expect(chat.created).toHaveLength(2);
  store.saveBinding({ ...store.binding('t1')!, cwd: '/private' });
  await bridge.recoverChannel('created-2');
  expect(chat.created).toHaveLength(2);
});

test('concurrent flushes and shutdown await the in-flight Discord receipt', async () => {
  const { bridge, chat, store } = fixture();
  store.enqueue('pending', 'c1', message('Send once'));
  let accept!: (id: string) => void;
  const receipt = new Promise<string>(resolve => { accept = resolve; });
  let sends = 0;
  chat.send = async () => { sends++; return receipt; };
  const first = bridge.flush();
  const concurrent = bridge.flush();
  let stopped = false;
  const stopping = bridge.stop().then(() => { stopped = true; });
  try {
    expect(concurrent).toBe(first);
    await Promise.resolve();
    expect(stopped).toBe(false);
    expect(store.messageId('pending')).toBeNull();
  } finally { accept('discord-receipt'); }
  await Promise.all([first, concurrent, stopping]);
  expect(sends).toBe(1);
  expect(store.messageId('pending')).toBe('discord-receipt');
});

test('delivery-triggered recovery cannot deadlock a serial flush and keeps retrying a failed creation', async () => {
  const { bridge, chat, store } = fixture();
  store.enqueue('reply', 'c1', { content: 'Pending reply' });
  chat.missing.add('c1');
  const create = chat.createThread.bind(chat);
  chat.createThread = async () => { throw new Error('Discord unavailable'); };
  await bridge.serial(() => bridge.flush());
  await bridge.serial(async () => {});
  expect(store.binding('t1')!.channelId).toBe('c1');
  expect(store.messageId('reply')).toBeNull();
  chat.createThread = create;
  store.db.query('UPDATE outbox SET nextAttempt = 0').run();
  await bridge.serial(() => bridge.flush());
  await bridge.serial(async () => {});
  await bridge.flush();
  expect(store.binding('t1')!.channelId).toBe('created-1');
  expect(chat.sent[0]!.delivery.content).toBe('Pending reply');
});

test('a send finishing during thread replacement cannot acknowledge the new delivery or use the stale batch', async () => {
  const { bridge, chat, store } = fixture();
  store.enqueue('first', 'c1', { content: 'First' }); store.enqueue('second', 'c1', { content: 'Second' });
  let release!: (id: string) => void;
  const destinations: string[] = [];
  const send = chat.send.bind(chat);
  chat.send = async channel => { destinations.push(channel); return new Promise(resolve => { release = resolve; }); };
  const flushing = bridge.flush(); await Bun.sleep(0);
  chat.missing.add('c1');
  await bridge.serial(() => bridge.recoverChannel('c1'));
  release('old-message'); await flushing;
  expect(destinations).toEqual(['c1']);
  expect(store.outgoing()).toHaveLength(2);
  expect(store.messageId('first')).toBeNull();
  chat.send = send; await bridge.flush();
  expect(chat.sent.map(s => s.channel)).toEqual(['created-1', 'created-1']);
});

test('deleted cards are resent with a new durable nonce, preserving the latest content across restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'discordex-deleted-card-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'state.sqlite');
  const { bridge, chat, store } = fixture(new Store(path));
  store.enqueue('card', 'c1', { content: 'Original' }); await bridge.flush();
  const original = chat.sent[0]!;
  store.revise('card', { content: 'Latest' });
  chat.edit = async (channel, id) => { throw new MissingMessageError(channel, id); };
  await bridge.flush();
  expect(store.messageId('card')).toBeNull();
  const reopened = new Store(path);
  try {
    const retry = reopened.outgoing()[0]!;
    expect(retry.generation).toBe(1);
    expect(JSON.parse(retry.payload).content).toBe('Latest');
  } finally { reopened.close(); }
  await bridge.flush();
  expect(chat.sent[1]!.delivery.content).toBe('Latest');
  expect(chat.sent[1]!.nonce).not.toBe(original.nonce);
  expect(chat.created).toHaveLength(0);
});

test('a final referenced file is snapshotted before delivery and survives retry plus deleted-thread recovery', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'discordex-file-delivery-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(join(dir, 'state.sqlite')); const codex = new FakeCodex(); const chat = new FakeChat();
  const bridge = new Bridge({ config: { ...config, projectRoots: [dir] }, codex, store, chat, log: () => {} });
  cleanup.push(() => store.close()); cleanup.push(() => bridge.stop());
  store.saveBinding({ ...binding, cwd: dir }); codex.thread.cwd = dir;
  await Bun.write(join(dir, 'plan.md'), '# Original plan');
  await bridge.codexSessions.notification({ method: 'item/completed', params: { threadId: 't1', turnId: 'turn1', item: {
    id: 'answer', type: 'agentMessage', phase: 'final_answer', text: 'See [the plan](plan.md).',
  } } });
  await bridge.flush(); expect(chat.sent[0]!.delivery.artifactRequest).toBeUndefined();
  chat.edit = async () => { throw new Error('Disconnected'); };
  await bridge.codexSessions.notification({ method: 'turn/completed', params: { threadId: 't1', turn: { id: 'turn1', status: 'completed' } } });
  store.db.query('UPDATE outbox SET nextAttempt = 0').run(); await bridge.flush();
  await Bun.write(join(dir, 'plan.md'), '# A later change');
  chat.missing.add('c1'); await bridge.serial(() => bridge.recoverChannel('c1')); await bridge.flush();
  const final = chat.sent.at(-1)!;
  expect(final.channel).toBe('created-1');
  expect(final.delivery.artifacts).toHaveLength(1);
  expect(artifactUploads(store, final.delivery).files[0]!.data.toString()).toBe('# Original plan');
  expect(codex.calls.some(c => ['turn/start', 'turn/interrupt', 'thread/goal/set', 'thread/queue/add'].includes(c.method))).toBe(false);
});

test('usage reads fresh account limits and remembers separate parent/subagent counters without posting messages', async () => {
  const { bridge, codex, store, chat } = fixture();
  store.saveBinding({ ...binding, threadId: 'child', parentThreadId: 't1' });
  const update = (threadId: string, totalTokens: number) => bridge.codexSessions.notification({ method: 'thread/tokenUsage/updated', params: {
    threadId, turnId: 'turn1', tokenUsage: { total: { totalTokens, inputTokens: totalTokens - 10, outputTokens: 10 }, last: { totalTokens: 500 }, modelContextWindow: 2000 },
  } });
  await update('t1', 1000); await update('child', 2000); await update('untracked', 3000);
  const first = await bridge.usage('c1', 'alice');
  expect(first.content).toContain('65% left');
  expect(first.content).toContain('Session tokens · 1,000 used');
  expect(first.content).toContain('**Context · 25% used**');
  expect(first.content).not.toContain('Session cost');
  expect(first.content).not.toContain('2,000 used');
  expect(store.tokenUsage('untracked')).toBeNull();
  expect(store.tokenUsage('child')?.total.totalTokens).toBe(2000);
  codex.rateLimits.rateLimits!.primary!.usedPercent = 40;
  const second = await bridge.usage('index', 'bob');
  expect(second.content).toContain('60% left');
  expect(second.content).not.toContain('Session tokens');
  expect(codex.calls.filter(c => c.method === 'account/rateLimits/read')).toHaveLength(2);
  // Only a session's card asks what the session cost.
  expect(codex.calls.filter(c => c.method === 'account/usage/read').map(c => c.params)).toEqual([{ threadId: 't1' }]);
  expect(codex.calls.every(c => c.method === 'account/rateLimits/read' || c.method === 'account/usage/read')).toBe(true);
  codex.threadUsage = { threadId: 't1', estimatedUsageCreditsMicros: 1, estimatedUsageUsdMicros: 1_250_000, groups: [] };
  expect((await bridge.usage('c1', 'alice')).content).toContain('**Session cost · $1.25 estimated**\n-# Estimated by Codex, not a bill');
  codex.threadUsage = { threadId: 't1', estimatedUsageCreditsMicros: 1, estimatedUsageUsdMicros: 1_250_000, nativeUsageUsdMicros: 3_000_000, groups: [] };
  expect((await bridge.usage('c1', 'alice')).content).toContain('**Session cost · $3.00**');
  // A daemon without the request still shows the rest of the card.
  codex.threadUsage = new Error('Method not found');
  const older = await bridge.usage('c1', 'alice');
  expect(older.content).toContain('60% left');
  expect(older.content).not.toContain('Session cost');
  await bridge.flush(); expect(chat.sent).toHaveLength(0);
});

test('usage preserves last reported session counters across restart and handles unavailable account limits', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'discordex-usage-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'state.sqlite');
  const first = new Store(path);
  first.saveTokenUsage('t1', { total: { totalTokens: 1000, inputTokens: 900, outputTokens: 100 }, reportedAt: 100 });
  first.close();
  const { bridge, codex } = fixture(new Store(path));
  codex.connected = false;
  const offline = await bridge.usage('c1', 'alice');
  expect(offline.content).toContain('reconnecting');
  expect(offline.content).toContain('1,000 used');
  expect(offline.content).toContain('Last reported <t:100:R>');
  expect(offline.content).not.toContain('% left');
  expect(codex.calls).toHaveLength(0);
  codex.connected = true;
  codex.request = async () => { throw new RpcError(-32601, 'Method not found'); };
  const unsupported = await bridge.usage('c1', 'alice');
  expect(unsupported.content).toContain('not available from this Codex daemon');
  expect(unsupported.content).toContain('1,000 used');
  expect(unsupported.card?.tone).toBe('warning');
});

test('usage rejects unauthorized users, unknown channels, and excluded projects before querying the account', async () => {
  const { bridge, codex, store } = fixture();
  await expect(bridge.usage('c1', 'outsider')).rejects.toThrow('not configured');
  await expect(bridge.usage('other', 'alice')).rejects.toThrow('linked Discord thread');
  store.saveBinding({ ...binding, cwd: '/private' });
  await expect(bridge.usage('c1', 'alice')).rejects.toThrow('outside');
  await bridge.codexSessions.notification({ method: 'thread/tokenUsage/updated', params: { threadId: 't1', tokenUsage: {
    total: { totalTokens: 100, inputTokens: 90, outputTokens: 10 },
  } } });
  expect(store.tokenUsage('t1')).toBeNull();
  expect(codex.calls).toHaveLength(0);
});

test('reconnect recovers one final card and ignores replayed completed items', async () => {
  const { bridge, codex, chat, store } = fixture();
  codex.thread.model = 'new-session-model'; // Older history carries no model, even though the session has one now.
  codex.turns = [{ id: 'turn1', status: 'completed', completedAt: 10, items: [
    { id: 'comment', type: 'agentMessage', phase: 'commentary', text: 'Working' },
    { id: 'private', type: 'reasoning', text: 'internal reasoning' },
    { id: 'final', type: 'agentMessage', phase: 'final_answer', text: 'Fixed the bug.' },
  ] }];
  await bridge.codexSessions.sync(); await bridge.flush();
  await bridge.codexSessions.sync(); await bridge.flush();
  await bridge.codexSessions.notification({ method: 'item/completed', params: { threadId: 't1', turnId: 'turn1', item: codex.turns[0]!.items![2] } });
  await bridge.flush();
  expect(chat.sent).toHaveLength(1);
  expect(chat.sent[0]!.delivery.content).toContain('Fixed the bug.');
  expect(chat.sent[0]!.delivery.card?.footer).toBe('Codex · Complete');
  expect(chat.edits).toHaveLength(0);
  expect(store.binding('t1')!.checkpoint).toBe('turn1');
});

function historyTurn(i: number): Turn {
  return { id: 'turn-' + i, status: 'completed', itemsView: 'full',
    items: [{ id: 'item-' + i, type: 'agentMessage', text: 'Reply ' + i }] };
}

test('linked sessions poll a small page, recover the entire backlog in order and stop at the checkpoint', async () => {
  const { bridge, codex, store, chat } = fixture();
  codex.turns = Array.from({ length: 100 }, (_, i) => historyTurn(i));
  store.saveBinding({ ...binding, checkpoint: 'turn-99' });
  const poll = async () => {
    codex.calls.length = 0;
    await bridge.codexSessions.reconcile(store.binding('t1')!);
    return codex.calls.map(c => [c.params.cursor, c.params.limit, c.params.itemsView]);
  };
  expect(await poll()).toEqual([[null, 2, 'full']]);
  expect(store.outgoing()).toHaveLength(0);
  codex.turns.push(historyTurn(100));
  expect(await poll()).toEqual([[null, 2, 'full']]);
  expect(store.binding('t1')!.checkpoint).toBe('turn-100');
  codex.turns.push(...Array.from({ length: 53 }, (_, i) => historyTurn(i + 101)));
  expect(await poll()).toEqual([[null, 2, 'full'], ['2', 50, 'full'], ['52', 50, 'full']]);
  expect(store.binding('t1')!.checkpoint).toBe('turn-153');
  await bridge.flush();
  await bridge.flush();
  expect(chat.sent.map(m => m.delivery.content)).toEqual(Array.from({ length: 54 }, (_, i) => 'Reply ' + (100 + i)));
  expect(await poll()).toEqual([[null, 2, 'full']]);
  expect(store.outgoing()).toHaveLength(0);
});

test('history before first attachment is not exported, but an already-active turn is', async () => {
  const { bridge, codex, chat, store } = fixture();
  store.saveBinding({ ...binding, since: 100, initialTurnId: 'active' });
  codex.turns = [
    { id: 'old', status: 'completed', completedAt: null, items: [{ id: 'a', type: 'agentMessage', text: 'old' }] },
    { id: 'active', status: 'completed', completedAt: 90, items: [{ id: 'b', type: 'agentMessage', text: 'current' }] },
  ];
  await bridge.codexSessions.sync(); await bridge.flush();
  expect(chat.sent).toHaveLength(1);
  expect(chat.sent[0]!.delivery.content).toContain('current');
});

test('a revert past the attachment boundary keeps retained history private and preserves the active turn', async () => {
  const { bridge, codex, chat, store } = fixture();
  store.saveBinding({ ...binding, initialTurnId: 'removed-first', checkpoint: 'removed-latest' });
  codex.turns = [
    { id: 'retained', status: 'completed', items: [{ id: 'old', type: 'agentMessage', text: 'Before attachment' }] },
    { id: 'active', status: 'inProgress', items: [{ id: 'new', type: 'agentMessage', text: 'Current work', phase: 'commentary' }] },
  ];
  await bridge.codexSessions.notification({ method: 'thread/reverted', params: { threadId: 't1' } });
  await bridge.flush();
  expect(store.binding('t1')).toMatchObject({ checkpoint: 'retained', initialTurnId: 'active' });
  expect(store.turnState('t1', 'retained')).toBeUndefined();
  expect(store.turnState('t1', 'active')).toBeDefined();
  codex.turns[1] = { id: 'active', status: 'completed', items: [{ id: 'final', type: 'agentMessage', text: 'Finished' }] };
  await bridge.codexSessions.sync(); await bridge.flush();
  expect(store.binding('t1')!.checkpoint).toBe('active');
  expect(chat.sent).toHaveLength(1);
  store.db.query('UPDATE outbox SET nextAttempt = 0').run();
  await bridge.flush();
  expect(chat.edits.at(-1)?.delivery.content ?? chat.sent[0]?.delivery.content).toBe('Finished');
});

test('a reverted history still confirms a completed turn containing an input from this Discord thread', async () => {
  const { bridge, codex, store } = fixture();
  store.saveBinding({ ...binding, initialTurnId: null, checkpoint: 'removed' });
  store.addInput('msg', binding.threadId, 'Finish the report');
  store.addInput('other-msg', 'another-thread', 'Unrelated work');
  codex.turns = [
    { id: 'old', status: 'completed', items: [{ id: 'x', type: 'userMessage', clientId: 'other-msg' }] },
    { id: 'completed-offline', status: 'completed', items: [{ id: 'y', type: 'userMessage', clientId: 'msg' }] },
  ];
  await bridge.codexSessions.reconcile(store.binding(binding.threadId)!);
  expect(store.input('msg')!.state).toBe('delivered');
  expect(store.input('other-msg')!.state).toBe('new');
  expect(store.turnState(binding.threadId, 'old')).toBeUndefined();
  expect(store.turnState(binding.threadId, 'completed-offline')).toBeDefined();
});

test('an inbox containing only delivered inputs requires no thread or queue reads to drain', async () => {
  const { bridge, codex, store } = fixture();
  store.addInput('consumed', 't1', 'Already seen');
  store.inputState('consumed', 'delivered');
  await bridge.codexSessions.sync();
  expect(codex.calls.some(c => c.method === 'thread/read' || c.method.startsWith('thread/queue/'))).toBe(false);
});

test('concurrent friends are queued in order with attribution and duplicate Discord IDs are ignored', async () => {
  const { bridge, codex } = fixture();
  await Promise.all([
    bridge.serial(() => bridge.submit({ channelId: 'c1', id: 'm1', userId: 'alice', name: 'Alice', text: 'Fix the bug' })),
    bridge.serial(() => bridge.submit({ channelId: 'c1', id: 'm2', userId: 'bob', name: 'Bob', text: 'Add coverage' })),
    bridge.serial(() => bridge.submit({ channelId: 'c1', id: 'm1', userId: 'alice', name: 'Alice', text: 'Fix the bug' })),
  ]);
  const adds = codex.calls.filter(c => c.method === 'thread/queue/add');
  expect(adds.map(c => c.params.clientUserMessageId)).toEqual(['m1', 'm2']);
  const bobInput = adds[1]!.params.input as Array<{ text: string }>;
  expect(bobInput[0]!.text).toContain('Bob; user ID: bob');
  expect(codex.calls.filter(c => c.method === 'thread/queue/start')).toHaveLength(1);
  expect(codex.calls.some(c => c.method === 'turn/steer')).toBe(false);
});

test('lost steering receipts recover once from matching history after restart without resending to Codex', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'discordex-steer-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'state.sqlite');
  const firstStore = new Store(path); firstStore.saveBinding(binding);
  const firstCodex = new FakeCodex();
  const before = new Bridge({ config, codex: firstCodex, store: firstStore, chat: new FakeChat(), log: () => {} });
  const longText = 'Keep the complete instruction. '.repeat(150);
  firstCodex.turns = [{ id: 'active', status: 'inProgress' }];
  const request = firstCodex.request.bind(firstCodex);
  firstCodex.request = async <T>(method: string, params?: JsonObject): Promise<T> => {
    if (method === 'turn/steer') throw new Error('Response lost');
    return request<T>(method, params);
  };
  try {
    expect(await before.control({ channelId: 'c1', action: 'steer', text: longText, userId: 'alice', name: 'Alice', interactionId: 'interaction', responseId: 'original-response' })).toBe('Unconfirmed');
    expect(firstStore.outgoing()).toHaveLength(0);
  } finally { await before.stop(); firstStore.close(); }
  const { codex, bridge, store, chat } = fixture(new Store(path));
  await expect(bridge.control({ channelId: 'c1', action: 'steer', text: 'ignored', userId: 'alice', name: 'Alice', interactionId: 'no-turn' })).rejects.toThrow('no active turn');
  store.saveBinding({ ...binding, channelId: 'elsewhere', threadId: 'other' });
  const item = { type: 'userMessage', id: 'u', clientId: 'interaction' };
  for (const [threadId, turnId] of [['other', 'active'], ['t1', 'different']]) {
    await bridge.codexSessions.notification({ method: 'item/completed', params: { threadId, turnId, item } });
  }
  expect(store.outgoing().some(row => row.key === 'steer-reply:interaction')).toBe(false);
  codex.turns = [{ id: 'active', status: 'completed', items: [item, { ...item, id: 'old', clientId: 'older-private-steer' }] }];
  await bridge.codexSessions.reconcile(binding); await bridge.flush();
  await bridge.codexSessions.notification({ method: 'item/completed', params: { threadId: 't1', turnId: 'active', item } });
  await bridge.flush();
  expect(chat.edits.filter(edit => edit.delivery.interactionReceipt)).toEqual([{
    channel: 'c1', id: 'original-response', delivery: { content: 'Accepted', interactionReceipt: true },
  }]);
  expect(chat.sent.some(post => post.delivery.interactionReceipt || post.delivery.content.includes(longText))).toBe(false);
  expect(codex.calls.some(call => call.method === 'turn/steer' || call.method === 'thread/queue/add')).toBe(false);
});

test('queued images use the native protocol and uncertain acceptance retains the snapshot without duplicate submission', async () => {
  const { bridge, codex, store } = fixture();
  const images = [{ type: 'image' as const, url: 'data:image/png;base64,c25hcHNob3Q=' }];
  codex.failAdd = true;
  codex.thread.status = { type: 'active' };
  await bridge.submit({ channelId: 'c1', id: 'image1', userId: 'alice', name: 'Alice', text: '', images });
  expect(JSON.parse(store.inputs()[0]!.images)).toEqual(images);
  expect(store.inputs()[0]!.state).toBe('unknown');
  codex.failAdd = false;
  await bridge.codexSessions.sync();
  const adds = codex.calls.filter(c => c.method === 'thread/queue/add');
  const imageInput = adds[0]!.params.input as unknown[];
  expect(adds).toHaveLength(1); expect(imageInput[1]).toEqual(images[0]);
  expect(store.inputs()[0]!.state).toBe('queued');
  expect(JSON.parse(store.inputs()[0]!.images)).toEqual(images);
  await bridge.codexSessions.notification({ method: 'item/started', params: { threadId: 't1', turnId: 'turn1', item: { id: 'u1', type: 'userMessage', clientId: 'image1' } } });
  expect(store.inputs()[0]!.state).toBe('delivered'); expect(store.inputs()[0]!.images).toBe('[]');
  expect(await bridge.submit({ channelId: 'c1', id: 'image1', userId: 'alice', name: 'Alice', text: '', images })).toBe('duplicate');
});

test('uncertain submission is reconciled by client ID instead of duplicated', async () => {
  const { bridge, codex, store } = fixture();
  codex.thread.status = { type: 'active' }; codex.failAdd = true;
  expect(await bridge.submit({ channelId: 'c1', id: 'm1', userId: 'alice', name: 'Alice', text: 'Hello' })).toBe('unknown');
  codex.failAdd = false;
  await bridge.codexSessions.sync();
  expect(store.inputs()[0]!.state).toBe('queued');
  expect(codex.calls.filter(c => c.method === 'thread/queue/add')).toHaveLength(1);
});

test('uncertain input already consumed by Codex is recovered from history', async () => {
  const { bridge, codex, store } = fixture();
  store.addInput('m1', 't1', 'hello'); store.inputState('m1', 'submitting'); store.inputState('m1', 'unknown');
  codex.thread.status = { type: 'active' };
  codex.turns = [{ id: 'turn1', status: 'inProgress', items: [{ type: 'userMessage', id: 'u1', clientId: 'm1' }] }];
  await bridge.codexSessions.sync();
  expect(store.inputs()[0]!.state).toBe('delivered');
  expect(codex.calls.some(c => c.method === 'thread/queue/add')).toBe(false);
});

test('an accepted message leaving the queue before history arrives is not a delivery failure', async () => {
  const { bridge, codex, store, chat } = fixture();
  codex.thread.status = { type: 'active' };
  await bridge.submit({ channelId: 'c1', id: 'm1', userId: 'alice', name: 'Alice', text: 'Hello' });
  codex.queue = []; // Another client consumed it; the user item has not been persisted yet.
  await bridge.codexSessions.sync(); await bridge.flush();
  expect(store.inputs()[0]!.state).toBe('queued');
  expect(chat.sent).toHaveLength(0);
  expect(codex.calls.filter(c => c.method === 'thread/queue/add')).toHaveLength(1);
  expect(codex.calls.some(c => c.method === 'thread/queue/start')).toBe(false);
  await bridge.codexSessions.notification({ method: 'item/started', params: { threadId: 't1', turnId: 'turn1', item: { id: 'u1', type: 'userMessage', clientId: 'm1' } } });
  expect(store.inputs()[0]!.state).toBe('delivered');
});

test('automatic consumption on queue/add does not trigger a second start', async () => {
  const { bridge, codex, store } = fixture();
  const request = codex.request.bind(codex);
  codex.request = async <T>(method: string, params?: JsonObject) => {
    const result = await request<T>(method, params);
    if (method === 'thread/queue/add') { codex.queue = []; codex.thread.status = { type: 'active' }; }
    return result;
  };
  await bridge.submit({ channelId: 'c1', id: 'm1', userId: 'alice', name: 'Alice', text: 'Hello' });
  expect(codex.calls.filter(c => c.method === 'thread/queue/start')).toHaveLength(0);
  expect(store.inputs()[0]!.state).toBe('queued');
});

test('another client winning the final queue/start race is reconciled without an error', async () => {
  const { codex, store, chat } = fixture();
  const logs: string[] = [];
  const bridge = new Bridge({ config, codex, store, chat, log: text => logs.push(text) });
  cleanup.push(() => bridge.stop());
  const request = codex.request.bind(codex);
  codex.request = async (method, params) => {
    if (method === 'thread/queue/start') {
      codex.queue = []; codex.thread.status = { type: 'active' };
      codex.turns = [{ id: 'turn1', status: 'inProgress', items: [{ id: 'u1', type: 'userMessage', clientId: 'm1' }] }];
      throw new RpcError(-32600, 'another client has already started this entry');
    }
    return request(method, params);
  };
  await bridge.submit({ channelId: 'c1', id: 'm1', userId: 'alice', name: 'Alice', text: 'Hello' });
  expect(logs).toEqual([]);
  expect(store.inputs()[0]!.state).toBe('delivered');
});

test('a genuinely uncertain submission warning is corrected when delivery is later confirmed', async () => {
  const { bridge, codex, store, chat } = fixture();
  store.addInput('m1', 't1', 'hello'); store.inputState('m1', 'submitting'); store.inputState('m1', 'unknown');
  codex.thread.status = { type: 'active' };
  await bridge.codexSessions.sync(); await bridge.flush();
  // The notice is a reply to the message it is about.
  expect(chat.sent[0]!.delivery).toMatchObject({ content: 'Could not confirm that Codex received this message. It may already have acted on it. Check its latest reply before sending it again.', replyTo: 'm1' });
  codex.turns = [{ id: 'turn1', status: 'inProgress', items: [{ id: 'u1', type: 'userMessage', clientId: 'm1' }] }];
  await bridge.codexSessions.sync(); await bridge.flush();
  expect(chat.edits.at(-1)!.delivery).toMatchObject({ content: 'Delivery of this message is confirmed. No need to resend it.', replyTo: 'm1' });
  expect(store.inputs()[0]!.state).toBe('delivered');
  await bridge.codexSessions.sync(); await bridge.flush();
  expect(chat.edits).toHaveLength(1);
});

test('unauthorized users and projects cannot submit or approve', async () => {
  const { bridge, codex, store } = fixture();
  await expect(bridge.submit({ channelId: 'c1', id: 'm1', userId: 'outsider', name: 'Eve', text: 'run it' })).rejects.toThrow('not configured');
  await bridge.codexSessions.serverRequest(approval());
  const a = store.pendingApprovals()[0]!;
  await expect(bridge.decide({ token: a.token, action: 'accept', channelId: 'c1', userId: 'bob' })).rejects.toThrow('approver');
  store.saveBinding({ ...binding, cwd: '/work-other/private' });
  await expect(bridge.submit({ channelId: 'c1', id: 'm2', userId: 'alice', name: 'Alice', text: 'run it' })).rejects.toThrow('outside');
  expect(codex.responses).toHaveLength(0);
});

test('one approval decision is sent, only offered decisions are accepted, and local resolution disables buttons', async () => {
  const { bridge, codex, store, chat } = fixture();
  await bridge.codexSessions.serverRequest(approval()); await bridge.flush();
  const a = store.pendingApprovals()[0]!;
  await expect(bridge.decide({ token: a.token, action: 'acceptForSession', channelId: 'c1', userId: 'alice' })).rejects.toThrow('not offered');
  await bridge.decide({ token: a.token, action: 'accept', channelId: 'c1', userId: 'alice' });
  await expect(bridge.decide({ token: a.token, action: 'accept', channelId: 'c1', userId: 'alice' })).rejects.toThrow('no longer active');
  expect(codex.responses).toEqual([{ id: 9, result: { decision: 'accept' } }]);
  await bridge.codexSessions.notification({ method: 'serverRequest/resolved', params: { threadId: 't1', requestId: 9 } });
  await bridge.flush();
  expect(chat.edits.find(e => e.delivery.buttons)?.delivery.buttons).toEqual([]);
  expect(store.approval(a.token)!.state).toBe('resolved');
});

test('a subcommand callback without its own command cannot borrow the parent command for approval', async () => {
  const { bridge, store } = fixture();
  store.saveItem('t1', { id: 'command1', type: 'commandExecution', command: 'parent-command' });
  const packet = approval();
  delete packet.params.command;
  packet.params.approvalId = 'child-callback';
  await bridge.codexSessions.serverRequest(packet);
  const prompt = store.pendingApprovals()[0]!;
  expect(approvalDelivery(prompt).buttons?.map(b => b.label)).toEqual(['Review privately']);
  expect(JSON.parse(prompt.packet).params.command).toBeUndefined();
});

test.each(['accept', 'cancel'])('terminal input shows the callback keystrokes and routes %s to its own RPC', async action => {
  const { bridge, codex, store } = fixture();
  store.saveItem('t1', { id: 'command1', type: 'commandExecution', command: 'unrelated parent command' });
  const packet = approval('stdin-rpc');
  Object.assign(packet.params, { approvalId: 'stdin-callback', kind: 'writeStdin', command: undefined, availableDecisions: ['accept', 'cancel'] });
  await bridge.codexSessions.serverRequest(packet);
  await bridge.flush();
  const { token } = store.pendingApprovals()[0]!;
  await expect(bridge.decide({ token, action: 'accept', channelId: 'c1', userId: 'alice' })).rejects.toThrow();
  packet.params.command = "write_stdin --session-id 15815 '\f'";
  await bridge.codexSessions.serverRequest(packet);
  await bridge.flush();
  const card = approvalDelivery(store.approval(token)!);
  expect(card.content).toContain('Ctrl+L');
  expect(card.content).toContain("15815 '\\f'");
  expect(card.content).not.toContain('\f');
  expect(card.content).not.toContain('unrelated parent command');
  expect(card.buttons?.map(b => b.label)).toEqual(['Send input once', 'Cancel turn']);
  await expect(bridge.decide({ token, action: 'decline', channelId: 'c1', userId: 'alice' })).rejects.toThrow('not offered');
  await expect(bridge.decide({ token, action, channelId: 'c1', userId: 'bob' })).rejects.toThrow('approver');
  await bridge.decide({ token, action, channelId: 'c1', userId: 'alice' });
  expect(codex.responses).toEqual([{ id: 'stdin-rpc', result: { decision: action } }]);
});

test('a client message ID observed on another thread cannot confirm local delivery', async () => {
  const { bridge, store } = fixture();
  store.addInput('m1', 't2', 'hello');
  await bridge.codexSessions.notification({ method: 'item/completed', params: {
    threadId: 't1', turnId: 'turn1', item: { id: 'u1', type: 'userMessage', clientId: 'm1' },
  } });
  expect(store.input('m1')!.state).toBe('new');
});

test('authorized approvers can decide requests containing machine paths from Discord', async () => {
  const { bridge, codex, store } = fixture();
  const packet = approval(); packet.params.command = 'rm /home/alice/private/report.md';
  await bridge.codexSessions.serverRequest(packet);
  const prompt = store.pendingApprovals()[0]!;
  await expect(bridge.decide({ token: prompt.token, action: 'accept', channelId: 'c1', userId: 'bob' })).rejects.toThrow('approver');
  await bridge.decide({ token: prompt.token, action: 'accept', channelId: 'c1', userId: 'alice' });
  expect(store.approval(prompt.token)!.state).toBe('submitted');
  expect(codex.responses).toEqual([{ id: 9, result: { decision: 'accept' } }]);
});

test('reconnect invalidates old prompts even when a new connection reuses the same RPC ID', async () => {
  const { bridge, codex, store } = fixture();
  await bridge.codexSessions.serverRequest(approval('9'));
  const old = store.pendingApprovals()[0]!;
  codex.epoch = 'connection-2';
  await expect(bridge.decide({ token: old.token, action: 'accept', channelId: 'c1', userId: 'alice' })).rejects.toThrow('no longer active');
  await bridge.codexSessions.serverRequest(approval('9'));
  const fresh = store.pendingApprovals().find(a => a.epoch === 'connection-2')!;
  expect(fresh.token).not.toBe(old.token);
  await Bun.sleep(0); await bridge.flush();
  await bridge.decide({ token: fresh.token, action: 'decline', channelId: 'c1', userId: 'alice' });
  expect(codex.responses).toEqual([{ id: '9', result: { decision: 'decline' } }]);
});

test('permission approval grants exactly the requested scope for one turn', async () => {
  const { bridge, codex, store } = fixture();
  await bridge.codexSessions.serverRequest({ id: 7, method: 'item/permissions/requestApproval', params: {
    threadId: 't1', turnId: 'turn1', permissions: { network: { enabled: true }, fileSystem: null },
  } });
  await Bun.sleep(0); await bridge.flush();
  await bridge.decide({ token: store.pendingApprovals()[0]!.token, action: 'accept', channelId: 'c1', userId: 'alice' });
  expect(codex.responses[0]!.result).toEqual({ permissions: { network: { enabled: true } }, scope: 'turn' });
});

test('multi-question responses keep question IDs, and secret questions use private review', async () => {
  const { bridge, codex, store } = fixture();
  const packet = { id: 7, method: 'item/tool/requestUserInput', params: { threadId: 't1', turnId: 'turn1', questions: [
    { id: 'a', question: 'Which?', header: 'Choice' }, { id: 'b', question: 'Why?', header: 'Reason' },
  ] } };
  await bridge.codexSessions.serverRequest(packet);
  await Bun.sleep(0); await bridge.flush();
  await bridge.decide({ token: store.pendingApprovals()[0]!.token, action: 'answer', channelId: 'c1', userId: 'alice', answers: { a: 'First', b: 'Simpler' } });
  expect(codex.responses[0]!.result).toEqual({ answers: { a: { answers: ['First'] }, b: { answers: ['Simpler'] } } });
  await bridge.codexSessions.serverRequest({ ...packet, id: 8, params: { ...packet.params, questions: [{ id: 's', question: 'Secret', isSecret: true }] } });
  const secret = store.pendingApprovals().find(a => a.rpcId === '8')!;
  expect(approvalDelivery(secret).buttons?.map(b => b.label)).toEqual(['Review privately']);
  await expect(bridge.decide({ token: secret.token, action: 'answer', channelId: 'c1', userId: 'alice', answers: { s: 'secret' } })).rejects.toThrow('not offered');
  expect(codex.responses).toHaveLength(1);
});

test('file approvals require the actual proposed diff', async () => {
  const { bridge, codex, store } = fixture();
  const packet = { id: 7, method: 'item/fileChange/requestApproval', params: { threadId: 't1', turnId: 'turn1', itemId: 'patch' } };
  await bridge.codexSessions.serverRequest(packet);
  expect(approvalDelivery(store.pendingApprovals()[0]!).buttons?.map(b => b.label)).toEqual(['Review privately']);
  await expect(bridge.decide({ token: store.pendingApprovals()[0]!.token, action: 'accept', channelId: 'c1', userId: 'alice' })).rejects.toThrow('not offered');
  expect(codex.responses).toHaveLength(0);
  store.saveItem('t1', { id: 'patch', type: 'fileChange', changes: [{ path: '/work/a', diff: '+hello' }] });
  await bridge.codexSessions.serverRequest({ ...packet, id: 8 });
  const a = store.pendingApprovals().find(p => p.rpcId === '8')!;
  expect(approvalDelivery(a).content).toContain('+hello');
  expect(approvalDelivery(a).buttons?.map(b => b.label)).toEqual(['Approve once', 'Decline', 'Cancel turn', 'Review privately']);
});

test('command approval controls and authorization honor restricted and structured daemon choices', async () => {
  const { bridge, codex, store } = fixture();
  await bridge.codexSessions.serverRequest({ ...approval(10), params: { ...approval().params, availableDecisions: ['decline', { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['git'] } }] } });
  const restricted = store.pendingApprovals()[0]!;
  expect(approvalDelivery(restricted).buttons?.map(b => b.label)).toEqual(['Decline', 'Review privately']);
  await expect(bridge.decide({ token: restricted.token, action: 'accept', channelId: 'c1', userId: 'alice' })).rejects.toThrow('not offered');
  await expect(bridge.decide({ token: restricted.token, action: 'cancel', channelId: 'c1', userId: 'alice' })).rejects.toThrow('not offered');
  await bridge.decide({ token: restricted.token, action: 'decline', channelId: 'c1', userId: 'alice' });
  expect(codex.responses).toEqual([{ id: 10, result: { decision: 'decline' } }]);
});

test('persisted outbox survives restart and a failed send does not reorder a channel', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'discordex-test-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'state.sqlite');
  const first = new Store(path); first.saveBinding({ ...binding });
  first.enqueue('one', 'c1', message('First')); first.enqueue('two', 'c1', message('Second')); first.close();
  const { bridge, chat, store } = fixture(new Store(path));
  chat.fail = true; await bridge.flush();
  chat.fail = false; await bridge.flush();
  expect(chat.sent).toHaveLength(0); // Earlier failed delivery is still backing off.
  store.db.query('UPDATE outbox SET nextAttempt = 0').run();
  await bridge.flush();
  expect(chat.sent.map(s => s.delivery.content)).toEqual(['First', 'Second']);
  await bridge.flush(); expect(chat.sent).toHaveLength(2);
});

test('approval resolution while Discord is sending schedules an edit', async () => {
  const { bridge, chat, store } = fixture();
  let release!: () => void;
  const original = chat.send.bind(chat);
  let first = true;
  chat.send = async (...args) => { if (first) { first = false; await new Promise<void>(resolve => { release = resolve; }); } return original(...args); };
  await bridge.codexSessions.serverRequest(approval());
  await Bun.sleep(0);
  await bridge.codexSessions.notification({ method: 'serverRequest/resolved', params: { threadId: 't1', requestId: 9 } });
  release(); await Bun.sleep(0); await bridge.flush();
  expect(chat.edits.find(e => e.delivery.buttons)?.delivery.buttons).toEqual([]);
  expect(store.pendingApprovals()).toHaveLength(0);
});

test('long output is preserved as an attachment and moderated/reasoning output is omitted', () => {
  const text = 'A'.repeat(20_000);
  const rendered = message(text);
  expect(rendered.content.length).toBeLessThanOrEqual(2000);
  expect(rendered.file!.content).toBe(text);
  const delivery = turnDelivery(binding, { turn: { id: 't', status: 'completed', items: [
    { id: 'x', type: 'agentMessage', text: 'blocked', moderation: { moderated: true } },
    { id: 'y', type: 'reasoning', text: 'hidden' },
  ] }, completedItemIds: ['x', 'y'], lastItemId: 'y' });
  expect(delivery.content).not.toContain('blocked');
  expect(delivery.content).not.toContain('hidden');
});

test('a plan Codex proposes in plan mode is the turn’s answer on its card', async () => {
  const { bridge, chat, store } = fixture();
  const event = async (method: string, item: JsonObject) => bridge.codexSessions.notification({ method, params: { threadId: 't1', turnId: 'planning', item } });
  const tick = async () => { store.db.query('UPDATE outbox SET nextAttempt = 0').run(); await bridge.flush(); };
  await bridge.codexSessions.notification({ method: 'turn/started', params: { threadId: 't1', turn: { id: 'planning', status: 'inProgress' } } });
  await bridge.flush();
  await event('item/started', { id: 'p1', type: 'plan', text: '' });
  await tick();
  expect(chat.edits.at(-1)!.delivery.content).toBe('Writing the plan…');
  // In plan mode the daemon sends the plan as a `plan` item and no agent message at all.
  const plan = { id: 'p1', type: 'plan', text: '# Add hello.txt\n\n1. Create the file.\n2. Write "hi".' };
  await event('item/completed', plan);
  await bridge.codexSessions.notification({ method: 'turn/completed', params: { threadId: 't1', turn: { id: 'planning', status: 'completed', items: [plan] } } });
  await tick();
  expect(chat.edits.at(-1)!.delivery).toMatchObject({ content: plan.text, card: { footer: expect.stringContaining('Complete') } });
});

test('one turn card changes from working to command and commentary to the final answer', async () => {
  const { bridge, chat, store } = fixture();
  const event = async (method: string, item: JsonObject) => bridge.codexSessions.notification({ method, params: { threadId: 't1', turnId: 'live', item } });
  const tick = async () => { store.db.query('UPDATE outbox SET nextAttempt = 0').run(); await bridge.flush(); };
  await bridge.codexSessions.notification({ method: 'turn/started', params: { threadId: 't1', turn: { id: 'live', status: 'inProgress' } } });
  await bridge.flush();
  expect(chat.sent).toHaveLength(1);
  expect(chat.sent[0]!.delivery.content).toBe('Working…');
  await event('item/started', { id: 'cmd', type: 'commandExecution', command: 'bun test', status: 'inProgress' });
  await bridge.flush();
  expect(chat.edits).toHaveLength(0); // Successful sends impose a one-second cooldown.
  await tick();
  expect(chat.edits.at(-1)!.delivery.content).toBe('Running `bun test`');
  await event('item/completed', { id: 'cmd', type: 'commandExecution', command: 'bun test', status: 'completed' });
  await event('item/completed', { id: 'comment', type: 'agentMessage', phase: 'commentary', text: 'Tests passed; checking the result.' });
  await tick();
  expect(chat.edits.at(-1)!.delivery.content).toBe('Tests passed; checking the result.');
  await event('item/completed', { id: 'answer', type: 'agentMessage', phase: 'final_answer', text: 'Fixed and tested.' });
  await bridge.codexSessions.notification({ method: 'turn/completed', params: { threadId: 't1', turn: { id: 'live', status: 'completed', items: [] } } });
  await event('item/started', { id: 'late', type: 'commandExecution', command: 'stale command' });
  await tick();
  expect(chat.sent).toHaveLength(1);
  expect(new Set(chat.edits.map(e => e.id))).toEqual(new Set([chat.sent[0]!.id]));
  expect(chat.edits.at(-1)!.delivery.content).toBe('Fixed and tested.');
  expect(chat.edits.at(-1)!.delivery.card?.footer).toBe('Codex · Complete');
});

test('a restart recovers active progress then edits the original message with all final answer parts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'discordex-turn-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'state.sqlite');
  const first = new Store(path); first.saveBinding({ ...binding });
  const oldCodex = new FakeCodex();
  oldCodex.thread.model = 'original-model'; oldCodex.thread.reasoningEffort = 'high';
  const oldBridge = new Bridge({ config, codex: oldCodex, store: first, chat: new FakeChat(), log: () => {} });
  await oldBridge.codexSessions.notification({ method: 'turn/started', params: { threadId: 't1', turn: { id: 'live', status: 'inProgress' } } });
  await oldBridge.flush(); await oldBridge.stop(); first.close();
  const { bridge, codex, chat, store } = fixture(new Store(path));
  codex.thread.model = 'future-model'; codex.thread.reasoningEffort = 'low';
  codex.turns = [{ id: 'live', status: 'inProgress', items: [{ id: 'cmd', type: 'commandExecution', command: 'bun test', status: 'inProgress' }] }];
  await bridge.codexSessions.sync(); store.db.query('UPDATE outbox SET nextAttempt = 0').run(); await bridge.flush();
  expect(chat.sent).toHaveLength(0);
  expect(chat.edits.at(-1)!.id).toBe('message-0');
  expect(chat.edits.at(-1)!.delivery.content).toBe('Running `bun test`');
  expect(chat.edits.at(-1)!.delivery.card?.footer).toBe('Codex · original-model · high · Working');
  codex.turns = [{ id: 'live', status: 'completed', completedAt: 20, items: [
    { id: 'comment', type: 'agentMessage', phase: 'commentary', text: 'Checking…' },
    { id: 'part', type: 'agentMessage', phase: 'partial_answer', text: 'First result.' },
    { id: 'final', type: 'agentMessage', phase: 'final_answer', text: 'Second result.' },
  ] }];
  await bridge.codexSessions.sync(); store.db.query('UPDATE outbox SET nextAttempt = 0').run(); await bridge.flush();
  expect(chat.sent).toHaveLength(0);
  expect(chat.edits.at(-1)!.delivery.content).toBe('First result.\n\nSecond result.');
  expect(chat.edits.at(-1)!.delivery.card?.footer).toBe('Codex · original-model · high · Complete');
});

test('model settings are captured per turn and reported reroutes override that turn only', async () => {
  const { bridge, codex, store } = fixture();
  const footer = (id: string) => JSON.parse(store.db.query<{ payload: string }, [string]>('SELECT payload FROM outbox WHERE key = ?').get(`turn:t1:${id}`)!.payload).card.footer;
  codex.thread.model = 'model-a'; codex.thread.reasoningEffort = 'high';
  await bridge.codexSessions.notification({ method: 'turn/started', params: { threadId: 't1', turn: { id: 'first', status: 'inProgress' } } });
  expect(footer('first')).toBe('Codex · model-a · high · Working');
  codex.thread.model = 'model-b'; codex.thread.reasoningEffort = 'low';
  await bridge.codexSessions.notification({ method: 'thread/settings/updated', params: { threadId: 't1', threadSettings: { model: 'model-b', effort: 'low' } } });
  await bridge.codexSessions.notification({ method: 'item/started', params: { threadId: 't1', turnId: 'first', item: { id: 'c', type: 'commandExecution', command: 'bun test' } } });
  expect(footer('first')).toBe('Codex · model-a · high · Working');
  await bridge.codexSessions.notification({ method: 'turn/started', params: { threadId: 't1', turn: { id: 'second', status: 'inProgress' } } });
  expect(footer('second')).toBe('Codex · model-b · low · Working');
  await bridge.codexSessions.notification({ method: 'model/rerouted', params: { threadId: 't1', turnId: 'first', fromModel: 'model-a', toModel: 'model-c' } });
  expect(footer('first')).toBe('Codex · model-c · Working');
  expect(footer('second')).toBe('Codex · model-b · low · Working');
  await bridge.codexSessions.notification({ method: 'turn/completed', params: { threadId: 't1', turn: { id: 'first', status: 'completed' } } });
  expect(footer('first')).toBe('Codex · model-c · Complete');
  expect(store.turnState('t1', 'first')!.model).toEqual({ name: 'model-c', source: 'rerouted', effort: null });
});

test('unfinished and moderated text never leaks from active snapshots or empty completion notifications', async () => {
  const { bridge, codex, chat, store } = fixture();
  codex.turns = [{ id: 'live', status: 'inProgress', items: [
    { id: 'raw', type: 'reasoning', text: 'private reasoning' },
    { id: 'answer', type: 'agentMessage', text: 'unfinished text' },
  ] }];
  await bridge.codexSessions.sync(); await bridge.flush();
  expect(chat.sent[0]!.delivery.content).toBe('Working…');
  await bridge.codexSessions.notification({ method: 'turn/completed', params: { threadId: 't1', turn: { id: 'live', status: 'completed' } } });
  await bridge.codexSessions.notification({ method: 'item/completed', params: { threadId: 't1', turnId: 'live', item: {
    id: 'answer', type: 'agentMessage', text: 'blocked text', moderation: { moderated: true },
  } } });
  store.db.query('UPDATE outbox SET nextAttempt = 0').run(); await bridge.flush();
  expect(chat.edits.at(-1)!.delivery.content).toBe('Turn complete.');
  // A late authoritative answer repairs an empty final card without reopening it.
  await bridge.codexSessions.notification({ method: 'item/completed', params: { threadId: 't1', turnId: 'live', item: {
    id: 'late', type: 'agentMessage', text: 'Final safe answer.', phase: null,
  } } });
  store.db.query('UPDATE outbox SET nextAttempt = 0').run(); await bridge.flush();
  expect(chat.edits.at(-1)!.delivery.content).toBe('Final safe answer.');
  expect(chat.edits.at(-1)!.delivery.card?.footer).toBe('Codex · Complete');
  expect(chat.sent).toHaveLength(1);
});

test('progress updates preserve delivery backoff and coalesce before the retry', async () => {
  const { bridge, chat, store } = fixture();
  await bridge.codexSessions.notification({ method: 'turn/started', params: { threadId: 't1', turn: { id: 'live', status: 'inProgress' } } });
  chat.fail = true; await bridge.flush();
  const before = store.db.query<{ nextAttempt: number }, []>('SELECT nextAttempt FROM outbox').get()!.nextAttempt;
  for (const command of ['first', 'second', 'latest']) {await bridge.codexSessions.notification({ method: 'item/started', params: {
    threadId: 't1', turnId: 'live', item: { id: command, type: 'commandExecution', command },
  } });}
  expect(store.db.query<{ nextAttempt: number }, []>('SELECT nextAttempt FROM outbox').get()!.nextAttempt).toBe(before);
  chat.fail = false; await bridge.flush();
  expect(chat.sent).toHaveLength(0);
  store.db.query('UPDATE outbox SET nextAttempt = 0').run(); await bridge.flush();
  expect(chat.sent).toHaveLength(1);
  expect(chat.sent[0]!.delivery.content).toBe('Running `latest`');
});

test('a final answer arriving while the progress card is being sent schedules an edit', async () => {
  const { bridge, chat, store } = fixture();
  await bridge.codexSessions.notification({ method: 'turn/started', params: { threadId: 't1', turn: { id: 'live', status: 'inProgress' } } });
  let release!: () => void;
  const send = chat.send.bind(chat);
  chat.send = async (...args) => { await new Promise<void>(resolve => { release = resolve; }); return send(...args); };
  const sending = bridge.flush();
  await bridge.codexSessions.notification({ method: 'item/completed', params: { threadId: 't1', turnId: 'live', item: { id: 'a', type: 'agentMessage', text: 'Done.' } } });
  await bridge.codexSessions.notification({ method: 'turn/completed', params: { threadId: 't1', turn: { id: 'live', status: 'completed' } } });
  release(); await sending;
  store.db.query('UPDATE outbox SET nextAttempt = 0').run(); await bridge.flush();
  expect(chat.sent).toHaveLength(1);
  expect(chat.edits).toHaveLength(1);
  expect(chat.edits[0]!.id).toBe(chat.sent[0]!.id);
  expect(chat.edits[0]!.delivery.content).toBe('Done.');
});

test('progress edits leave pending approval controls on their separate card', async () => {
  const { bridge, chat, store } = fixture();
  await bridge.codexSessions.notification({ method: 'turn/started', params: { threadId: 't1', turn: { id: 'turn1', status: 'inProgress' } } });
  await bridge.flush();
  await bridge.codexSessions.serverRequest(approval());
  await Bun.sleep(0);
  await bridge.codexSessions.notification({ method: 'item/started', params: { threadId: 't1', turnId: 'turn1', item: { id: 'cmd', type: 'commandExecution', command: 'git status' } } });
  store.db.query('UPDATE outbox SET nextAttempt = 0').run(); await bridge.flush();
  const prompt = chat.sent.find(m => m.delivery.buttons?.length)!;
  expect(prompt.delivery.buttons).toHaveLength(2);
  expect(chat.edits.find(e => e.id === prompt.id)).toBeUndefined();
  expect(chat.edits.at(-1)!.delivery.content).toBe('Waiting for your response…');
  await bridge.decide({ token: store.pendingApprovals()[0]!.token, action: 'accept', channelId: 'c1', userId: 'alice' });
  await bridge.codexSessions.notification({ method: 'serverRequest/resolved', params: { requestId: 9 } });
  store.db.query('UPDATE outbox SET nextAttempt = 0').run(); await bridge.flush();
  expect(chat.edits.find(e => e.id === prompt.id)?.delivery.buttons).toEqual([]);
  expect(chat.edits.filter(e => e.id !== prompt.id).at(-1)!.delivery.content).toBe('Running `git status`');
});

test('subagents have independent turn cards and terminal failure states survive late events', async () => {
  const { bridge, chat, store } = fixture();
  store.saveBinding({ ...binding, threadId: 'child', parentThreadId: 't1', label: 'Reviewer' });
  for (const threadId of ['t1', 'child']) {await bridge.codexSessions.notification({ method: 'turn/started', params: {
    threadId, turn: { id: 'same-id', status: 'inProgress' },
  } });}
  await bridge.flush();
  expect(chat.sent).toHaveLength(2);
  await bridge.codexSessions.notification({ method: 'turn/completed', params: { threadId: 'child', turn: { id: 'same-id', status: 'failed', error: { message: 'Connection lost' } } } });
  await bridge.codexSessions.notification({ method: 'turn/completed', params: { threadId: 't1', turn: { id: 'same-id', status: 'interrupted' } } });
  await bridge.codexSessions.notification({ method: 'turn/started', params: { threadId: 'child', turn: { id: 'same-id', status: 'inProgress' } } });
  store.db.query('UPDATE outbox SET nextAttempt = 0').run(); await bridge.flush();
  expect(chat.edits.find(e => e.delivery.card?.footer === 'Reviewer · Failed')?.delivery.content).toContain('Connection lost');
  expect(chat.edits.find(e => e.delivery.card?.footer === 'Codex · Interrupted')).toBeDefined();
  expect(chat.sent).toHaveLength(2);
});

interface ReviewReply {
  content: string; flags?: number; custom_id: string;
  components: Array<{ toJSON(): { components: Array<{ custom_id: string }> } }>;
}
function reviewInteraction(views: DiscordApprovalReviews, bridge: Bridge, id: string, options: {actor?: string; channel?: string; fields?: string[]} = {}) {
  let output!: ReviewReply;
  const capture = async (p: ReviewReply) => { output = p; };
  const interaction = {
    id: crypto.randomUUID(), guildId: '1', channelId: options.channel ?? 'c1', user: {id: options.actor ?? 'alice'}, customId: id,
    isButton: () => !options.fields, isModalSubmit: () => !!options.fields, isFromMessage: () => true,
    reply: capture, update: capture, editReply: capture, followUp: capture,
    deferUpdate: async () => {}, showModal: async (p: { toJSON(): ReviewReply }) => { output = p.toJSON(); },
    fields: { getTextInputValue: (index: string) => options.fields![Number(index)] },
  };
  return views.interact(bridge, interaction as unknown as ButtonInteraction).then(() => output);
}
const reviewButtons = (p: ReviewReply): string[] => p.components.flatMap(r => r.toJSON().components.map(b => b.custom_id));

test('Claude permissions keep both decisions with a rejected card, an oversized attachment or a paginated review', async () => {
  const { bridge, store, chat } = fixture(new Store(':memory:'), { ...config, projectRoots:[process.cwd()] });
  const sid = '0b4f3c2a-9d1e-4f6a-8b7c-5d4e3f2a1b0c';
  const sdk = fakeSdk();
  sdk.sessions.push({ sessionId: sid, summary: 'Report', lastModified: 1, cwd: process.cwd() });
  bridge.runtimes.register(new ClaudeSdkSessions(bridge, sdk.port, { ownerUserId: 'alice' }, () => {}));
  const linked = await bridge.linkSession('claude-sdk/' + sid, 'alice');
  await bridge.serial(() => bridge.submit({ channelId: linked.channelId, id: '900', userId: 'alice', name: 'Alice', text: 'Write the report' }));
  await bridge.flush();
  const send = chat.send.bind(chat);
  chat.send = async (channel, delivery, nonce) => {
    if (delivery.approvalReview && delivery.card) throw Object.assign(new Error('Invalid card'), { code:50035 });
    return send(channel, delivery, nonce);
  };
  const permission = { signal: new AbortController().signal, toolUseID: 'req', title: 'Write a report' };
  const verdict = (sdk.queries[0]!.options.canUseTool as CanUseTool)('Write', { content: '[REDACTED]' + 'x'.repeat(4500) },
    permission as unknown as Parameters<CanUseTool>[2]);
  for (let i = 0; i < 200 && !store.pendingApprovals().length; i++) await Bun.sleep(5);
  await bridge.flush();
  await bridge.flush();
  const pending = store.pendingApprovals()[0]!;
  const fallback = chat.sent.find(m => m.delivery.approvalReview?.token === pending.token)!.delivery;
  expect(fallback.buttons?.map(b => b.label)).toEqual(['Approve once','Decline','Cancel turn','Review privately']);
  expect(pending.reviewDelivery).toBe('unavailable');
  const card = approvalDelivery(pending);
  const limited = prepareUploads(card, [], { ...defaultArtifacts, maxFileBytes:100 });
  expect(limited.files).toHaveLength(0);
  expect(limited.delivery.buttons?.map(b => b.label)).toEqual(['Approve once','Decline','Cancel turn','Review privately']);
  const views = new DiscordApprovalReviews(); cleanup.push(() => views.close());
  const channel = pending.channel;
  const panel = await reviewInteraction(views, bridge, 'dx:review:' + pending.token, {channel});
  const buttons = reviewButtons(panel);
  expect(buttons.map(id => id.split(':').at(-1))).toEqual(['accept','decline','cancel','next-0']);
  expect(store.approval(pending.token)?.state).toBe('pending');
  await reviewInteraction(views, bridge, buttons[0]!, {channel});
  expect(await verdict).toEqual({ behavior: 'allow', toolUseID: 'req' });
});

test('private review pages recover a lost attachment and send only the chosen policy option once', async () => {
  const { bridge, store, codex } = fixture();
  const views = new DiscordApprovalReviews(); cleanup.push(() => views.close());
  const rule = { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['git', 'status'] } };
  const packet = approval(); Object.assign(packet.params, {reason:'detail '.repeat(400), availableDecisions: [rule, 'cancel']});
  await bridge.codexSessions.serverRequest(packet); await bridge.flush();
  const {token} = store.pendingApprovals()[0]!;
  store.db.query("update approvals set reviewDelivery='unavailable' where token=?").run(token);
  const open = 'dx:review:' + token;
  expect((await reviewInteraction(views, bridge, open, {actor:'bob'})).content).toContain('approver');
  expect((await reviewInteraction(views, bridge, open, {channel:'other'})).content).toContain('no longer active');
  let panel = await reviewInteraction(views, bridge, open);
  expect(panel.flags).toBe(64);
  const prefix = reviewButtons(panel)[0]!.split(':').slice(0,3).join(':');
  expect((await reviewInteraction(views, bridge, prefix + ':rule-0')).content).toContain('remaining pages');
  let transcript = panel.content;
  while (reviewButtons(panel).some(id => id.includes(':next-'))) {
    panel = await reviewInteraction(views, bridge, reviewButtons(panel)[0]!);
    transcript += panel.content;
  }
  expect(transcript).toContain('execpolicy_amendment');
  expect(codex.responses).toBeEmpty();
  expect((await reviewInteraction(views, bridge, prefix + ':rule-0', {actor:'bob'})).content).toContain('fresh private review');
  await reviewInteraction(views, bridge, prefix + ':rule-0');
  await reviewInteraction(views, bridge, prefix + ':rule-0');
  expect(codex.responses).toEqual([{id:9, result:{decision:rule}}]);
});

test('seven questions including a secret are answered across private modals without publishing or persisting the answers', async () => {
  const { bridge, store, codex, chat } = fixture();
  const views = new DiscordApprovalReviews(); cleanup.push(() => views.close());
  const questions = Array.from({length:7}, (_,i) => ({id:'q'+i, question:'Q'+i, isSecret:i===0}));
  await bridge.codexSessions.serverRequest({id:22, method:'item/tool/requestUserInput', params:{threadId:'t1',turnId:'turn1',questions}});
  await bridge.flush();
  const {token} = store.pendingApprovals()[0]!;
  let panel = await reviewInteraction(views, bridge, 'dx:review:' + token);
  expect(panel.content).toContain('Discord processes');
  while (reviewButtons(panel)[0]?.includes(':next-')) panel = await reviewInteraction(views, bridge, reviewButtons(panel)[0]!);
  const answer = reviewButtons(panel).find(id => id.endsWith(':answer'))!;
  const first = await reviewInteraction(views, bridge, answer);
  expect(first.components).toHaveLength(5);
  const more = await reviewInteraction(views, bridge, first.custom_id, {fields: ['private-value','1','2','3','4']});
  expect(codex.responses).toBeEmpty(); expect(more.content).toContain('question 6');
  const last = await reviewInteraction(views, bridge, answer);
  expect(last.components).toHaveLength(2);
  await reviewInteraction(views, bridge, last.custom_id, {fields:['5','6']});
  expect(answers(0).q0).toEqual({answers:['private-value']});
  expect(answers(0).q6).toEqual({answers:['6']});
  function answers(index: number) { return (codex.responses[index]!.result as { answers: JsonObject }).answers; }
  expect(JSON.stringify([chat.sent, chat.edits, store.approval(token), store.db.query('select * from discord_approval_decisions').all()])).not.toContain('private-value');
});

test('MCP form validation, URL and verification decisions, legacy approvals and unknown callbacks honor their wire shapes', async () => {
  const {bridge, store, codex} = fixture();
  const views = new DiscordApprovalReviews(); cleanup.push(() => views.close());
  const send = async (id: number, method: string, params: ApprovalRequest['params']) => {
    await bridge.codexSessions.serverRequest({id,method,params}); await bridge.flush();
    return store.pendingApprovals().find(a => a.rpcId === String(id))!;
  };
  const form = await send(31, 'mcpServer/elicitation/request', {threadId:'t1',serverName:'Example',mode:'form',message:'How many?',
    requestedSchema:{type:'object',required:['count'],properties:{count:{type:'integer'}}}});
  let panel = await reviewInteraction(views,bridge,'dx:review:'+form.token);
  const enter = reviewButtons(panel).find(id => id.endsWith(':form'))!;
  let modal = await reviewInteraction(views,bridge,enter);
  expect((await reviewInteraction(views,bridge,modal.custom_id,{fields:['{"count":"three"}']})).content).toContain('match the requested');
  expect(codex.responses).toBeEmpty();
  modal = await reviewInteraction(views,bridge,enter);
  await reviewInteraction(views,bridge,modal.custom_id,{fields:['{"count":3}']});
  expect(codex.responses.at(-1)?.result).toEqual({action:'accept',content:{count:3},_meta:null});
  for (const [id,mode,action] of [[32,'url','accept'],[33,'openai/userVerification','decline']] as const) {
    const a = await send(id, 'mcpServer/elicitation/request', {threadId:'t1',serverName:'Provider',mode,url:'https://example.com/login',challenge:'private-proof-material'});
    panel = await reviewInteraction(views,bridge,'dx:review:'+a.token);
    expect(JSON.stringify(panel)).not.toContain('private-proof-material');
    if (mode==='openai/userVerification') expect(reviewButtons(panel).filter(Boolean).some(k => k.endsWith(':accept'))).toBe(false);
    await reviewInteraction(views,bridge,reviewButtons(panel).find(k => k.endsWith(':'+action))!);
    expect(codex.responses.at(-1)?.result).toEqual({action,content:null,_meta:null});
  }
  const legacy = await send(34, 'execCommandApproval', {conversationId:'t1',command:['git','status'],cwd:'/work/project'});
  await bridge.decide({ token: legacy.token, action: 'acceptForSession', channelId: 'c1', userId: 'alice', interactionId: 'legacy', privateReview: legacy.packet });
  expect(codex.responses.at(-1)?.result).toEqual({decision:'approved_for_session'});
  const patch = await send(35,'applyPatchApproval',{conversationId:'t1',fileChanges:{'file.txt':{type:'add',content:'test'}}});
  await bridge.decide({ token: patch.token, action: 'decline', channelId: 'c1', userId: 'alice', interactionId: 'patch', privateReview: patch.packet });
  expect((codex.responses.at(-1)!.result as { decision: { denied?: unknown } }).decision.denied).toBeDefined();
  const future = await send(36,'future/requestApproval',{threadId:'t1',turnId:'other-turn'});
  await bridge.decide({ token: future.token, action: 'interrupt', channelId: 'c1', userId: 'alice', interactionId: 'future', privateReview: future.packet });
  expect(codex.calls.at(-1)).toEqual({method:'turn/interrupt', params:{threadId:'t1',turnId:'other-turn'}});
  expect(codex.responses.some(r => r.id === 36)).toBe(false);
  expect(approvalMenu({method:'item/permissions/requestApproval',params:{permissions:{network:{enabled:true}}}}).choices.find(o=>o.action==='acceptForSession')?.result)
    .toEqual({scope:'session',permissions:{network:{enabled:true}}});
});

test('a changed callback with the same RPC id invalidates the previous public button and private review', async () => {
  const {bridge,store,codex} = fixture();
  const views = new DiscordApprovalReviews(); cleanup.push(() => views.close());
  const first = approval(); first.params.availableDecisions = ['acceptForSession','cancel'];
  await bridge.codexSessions.serverRequest(first); await bridge.flush();
  const old = store.pendingApprovals()[0]!;
  const panel = await reviewInteraction(views,bridge,'dx:review:'+old.token);
  const policy = reviewButtons(panel).find(id => id.endsWith(':acceptForSession'))!;
  const replacement = structuredClone(first); replacement.params.availableDecisions = ['cancel'];
  await bridge.codexSessions.serverRequest(replacement); await bridge.flush();
  expect(store.approval(old.token)!.state).toBe('expired');
  expect((await reviewInteraction(views,bridge,policy)).content).toContain('no longer active');
  const fresh = store.resolveApproval(codex.epoch,first.id)!;
  expect(fresh.token).not.toBe(old.token);
  await expect(bridge.decide({ token: old.token, action: 'cancel', channelId: 'c1', userId: 'alice' })).rejects.toThrow('no longer active');
  await bridge.decide({ token: fresh.token, action: 'cancel', channelId: 'c1', userId: 'alice' });
  expect(codex.responses).toEqual([{id:first.id,result:{decision:'cancel'}}]);
});
