import { afterEach, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { Bridge } from '../src/bridge.js';
import { RpcError } from '../src/codex.js';
import { implementPlan } from '../src/codex-plan-review.js';
import { Store } from '../src/store.js';
import type { Config } from '../src/config.js';
import type { ChatPort, CodexPort, Delivery, Turn } from '../src/types.js';

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).toReversed()) await close(); });

type RpcParams = Record<string, unknown> & { limit?: number; clientUserMessageId?: string; collaborationMode?: { mode: string } };

function host(startError?: Error) {
  const config: Config = { stateDir: '/unused', guildId: 'guild', channelId: 'parent', sessionForumId: '300000000000000001', projectRoots: ['/work'], allowedUserIds: ['owner', 'member'],
    approverUserIds: ['owner'], autoDiscover: false, socketPath: '/unused' };
  const calls: Array<{ method: string; params: RpcParams }> = [];
  const state = { turns: [] as Turn[], status: 'idle', queue: [] as Array<{ id: string }>, autoStart: false, mode: 'plan' };
  const codex = Object.assign(new EventEmitter(), { epoch: 'e1', connected: true, respond: async () => {},
    async request(method: string, params: RpcParams) {
      calls.push({ method, params });
      if (method === 'thread/read' || method === 'thread/resume') {return { thread: { id: 't1', cwd: '/work/app', status: { type: state.status }, threadSource: null }, model: 'gpt-6.2-astra', reasoningEffort: 'medium',
        collaborationMode: { mode: state.mode } };}
      if (method === 'thread/settings/update') { state.mode = params.collaborationMode?.mode ?? state.mode; return {}; }
      if (method === 'thread/turns/list') return { data: state.turns.toReversed().slice(0, params.limit ?? 50) };
      if (method === 'thread/queue/list') return { data: state.autoStart ? [] : state.queue };
      if (method === 'thread/queue/start' && startError) throw startError;
      if (method === 'thread/queue/add') { const q = { id: 'queued-' + params.clientUserMessageId }; state.queue.push(q); return { queuedSubmission: q }; }
      if (method === 'thread/goal/get') return { goal: null };
      return {};
    } });
  const chat: ChatPort = { createThread: async t => 'discord/' + t.id, checkThread: async () => {}, send: async () => '1', edit: async () => {} };
  const store = new Store(':memory:');
  const bridge = new Bridge({ config, codex: codex as unknown as CodexPort, store, chat, log: () => {} });
  bridge.start();
  cleanup.push(() => bridge.stop().finally(() => store.close()));
  store.saveBinding({ threadId: 't1', channelId: 'c1', parentThreadId: null, label: 'App', cwd: '/work/app', since: 0, initialTurnId: null, checkpoint: null });
  const note = (method: string, params: object) => bridge.serial(() => bridge.codexSessions.notification({ method, params: { threadId: 't1', ...params } }));
  /** A plan-mode turn: Codex sends the plan as a plan item and no agent message. */
  const planned = async (id: string) => {
    const turn: Turn = { id, status: 'completed', items: [{ id: id + '-plan', type: 'plan', text: '# Add hello.txt\n\n1. Create the file.' }] };
    await note('turn/started', { turn: { id, status: 'inProgress' } });
    await note('item/completed', { turnId: id, item: turn.items![0] });
    // The daemon lists the turn as completed from the moment it says so.
    state.turns.push(turn);
    await note('turn/completed', { turn });
    return store.pendingApprovals().find(a => a.rpcId === JSON.stringify('plan-' + id))!;
  };
  const card = (token: string) => JSON.parse(store.db.query<{ payload: string }, [string]>('SELECT payload FROM outbox WHERE key=?').get('approval:' + token)!.payload) as Delivery;
  const sent = (method: string) => calls.filter(c => c.method === method);
  return { bridge, store, codex, state, note, planned, card, sent };
}

test('a plan Codex proposes gets the plan review a Claude plan gets, and approving it leaves plan mode and starts the work', async () => {
  const h = host();
  const review = await h.planned('turn-1');
  expect(h.card(review.token)).toMatchObject({ card: { title: 'Plan ready for review' } });
  // Auto-accept is a Claude mode, so Codex offers approve and keep planning.
  expect(h.card(review.token).buttons?.map(b => b.label)).toEqual(['Approve plan', 'Keep planning']);
  expect(h.card(review.token).content).toContain('Approving switches this session to its default mode and tells Codex to implement the plan.');
  await expect(h.bridge.decide({ token: review.token, action: 'acceptEdits', channelId: 'c1', userId: 'owner', interactionId: 'i0' })).rejects.toThrow('not offered');
  await expect(h.bridge.decide({ token: review.token, action: 'accept', channelId: 'c1', userId: 'member', interactionId: 'i1' })).rejects.toThrow();
  expect(h.sent('thread/settings/update')).toHaveLength(0);

  await h.bridge.decide({ token: review.token, action: 'accept', channelId: 'c1', userId: 'owner', interactionId: 'i2' });
  expect(h.sent('thread/settings/update')[0]!.params).toMatchObject({ threadId: 't1', approvalPolicy: 'on-request', collaborationMode: { mode: 'default' } });
  expect(h.sent('thread/queue/add')[0]!.params).toMatchObject({ threadId: 't1', clientUserMessageId: 'implement-' + review.token, input: [{ type: 'text', text: implementPlan }] });
  expect(h.sent('thread/queue/start')[0]!.params).toEqual({ threadId: 't1', queuedSubmissionId: 'queued-implement-' + review.token });
  expect(h.store.approval(review.token)?.state).toBe('resolved');
  await expect(h.bridge.decide({ token: review.token, action: 'accept', channelId: 'c1', userId: 'owner', interactionId: 'i3' })).rejects.toThrow();
  expect(h.sent('thread/queue/add')).toHaveLength(1);
});

test('keeping a Codex plan, new work in the session, or a turn without a plan leave the session as it is', async () => {
  // Keep planning closes the card and sends nothing.
  let h = host();
  let review = await h.planned('turn-1');
  await h.bridge.decide({ token: review.token, action: 'decline', channelId: 'c1', userId: 'owner', interactionId: 'i1' });
  expect(h.store.approval(review.token)?.state).toBe('resolved');
  expect(h.sent('thread/settings/update')).toHaveLength(0);
  expect(h.sent('thread/queue/add')).toHaveLength(0);

  // A new turn, from Discord or another client, expires the review.
  h = host();
  review = await h.planned('turn-1');
  await h.note('turn/started', { turn: { id: 'turn-2', status: 'inProgress' } });
  expect(h.store.approval(review.token)?.state).toBe('expired');
  await expect(h.bridge.decide({ token: review.token, action: 'accept', channelId: 'c1', userId: 'owner', interactionId: 'i2' })).rejects.toThrow();

  // Work the bridge has not heard of yet is found when the plan is approved, and nothing is sent.
  h = host();
  review = await h.planned('turn-1');
  h.state.turns.push({ id: 'turn-2', status: 'completed' });
  await expect(h.bridge.decide({ token: review.token, action: 'accept', channelId: 'c1', userId: 'owner', interactionId: 'i3' })).rejects.toThrow('superseded this plan');
  expect(h.store.approval(review.token)?.state).toBe('expired');
  expect(h.sent('thread/queue/add')).toHaveLength(0);

  // An ordinary turn offers no review. Codex starting the queued message itself is not an error.
  h = host();
  const turn: Turn = { id: 'turn-1', status: 'completed', items: [{ id: 'a', type: 'agentMessage', text: 'Done.' }] };
  h.state.turns.push(turn);
  await h.note('turn/completed', { turn });
  expect(h.store.pendingApprovals()).toHaveLength(0);
  review = await h.planned('turn-2');
  h.state.autoStart = true;
  await h.bridge.decide({ token: review.token, action: 'accept', channelId: 'c1', userId: 'owner', interactionId: 'i4' });
  expect(h.sent('thread/queue/start')).toHaveLength(0);
  expect(h.store.approval(review.token)?.state).toBe('resolved');
});

test('after a reconnect a Codex plan still waiting in plan mode gets its review again, but not one the approver kept', async () => {
  const h = host();
  const reconnect = async (epoch: string) => { h.codex.emit('disconnected'); h.codex.epoch = epoch; await h.bridge.serial(() => h.bridge.codexSessions.sync()); };
  const open = () => h.store.pendingApprovals().filter(a => a.threadId === 't1');
  const first = await h.planned('turn-1');
  // The review ends with its connection. The next sync offers it again for the same plan.
  await reconnect('e2');
  expect(h.store.approval(first.token)?.state).toBe('expired');
  expect(open()).toHaveLength(1);
  const second = open()[0]!;
  expect(second).toMatchObject({ epoch: 'e2', rpcId: JSON.stringify('plan-turn-1') });
  expect(h.card(second.token).buttons?.map(b => b.label)).toEqual(['Approve plan', 'Keep planning']);
  // Another sync on the same connection does not post a second card.
  await h.bridge.serial(() => h.bridge.codexSessions.sync());
  expect(open()).toHaveLength(1);
  // Keep planning is remembered, so a later reconnect does not ask again.
  await h.bridge.decide({ token: second.token, action: 'decline', channelId: 'c1', userId: 'owner', interactionId: 'i1' });
  await reconnect('e3');
  expect(open()).toHaveLength(0);

  // A session that has left plan mode, or is working, is not asked either.
  const next = await h.planned('turn-2');
  h.state.mode = 'default';
  await reconnect('e4');
  expect(h.store.approval(next.token)?.state).toBe('expired');
  expect(open()).toHaveLength(0);
  h.state.mode = 'plan'; h.state.status = 'active';
  await reconnect('e5');
  expect(open()).toHaveLength(0);
  h.state.status = 'idle';
  await reconnect('e6');
  expect(open()).toHaveLength(1);
});

test('plan approval survives a competing queue start and expires on transport failure', async () => {
  const raced = host(new RpcError(-32600, 'queue entry already started'));
  const accepted = await raced.planned('turn-1');
  await raced.bridge.decide({ token: accepted.token, action: 'accept', channelId: 'c1', userId: 'owner', interactionId: 'i1' });
  expect(raced.sent('thread/queue/start')).toHaveLength(1);
  expect(raced.store.approval(accepted.token)?.state).toBe('resolved');

  const disconnected = host(new Error('lost connection'));
  const uncertain = await disconnected.planned('turn-1');
  await expect(disconnected.bridge.decide({ token: uncertain.token, action: 'accept', channelId: 'c1', userId: 'owner', interactionId: 'i1' })).rejects.toThrow('lost connection');
  expect(disconnected.sent('thread/queue/add')).toHaveLength(1);
  expect(disconnected.store.approval(uncertain.token)?.state).toBe('expired');
});
