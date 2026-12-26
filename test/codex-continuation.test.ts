import { afterEach, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { Bridge } from '../src/bridge.js';
import { RpcError } from '../src/codex.js';
import { Store } from '../src/store.js';
import type { Config } from '../src/config.js';
import type { ChatPort, CodexPort, Delivery, Turn } from '../src/types.js';

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).toReversed()) await close(); });
const until = async (check: () => boolean, ms = 4000) => {
  const end = Date.now() + ms;
  while (!check()) { if (Date.now() > end) throw new Error('Timed out'); await Bun.sleep(10); }
};
const limited = (id: string): Turn => ({ id, status: 'failed', error: { message: 'You have hit your usage limit.', codexErrorInfo: 'usageLimitExceeded' } });

type RpcParams = Record<string, unknown> & { limit?: number; cursor?: string; clientUserMessageId?: string; queuedSubmissionId?: string };

function host(enabled = true, store = new Store(':memory:')) {
  const config: Config = { stateDir: '/unused', guildId: 'guild', channelId: 'parent', sessionForumId: 'parent', projectRoots: ['/work'], allowedUserIds: ['owner'],
    approverUserIds: ['owner'], autoDiscover: false, socketPath: '/unused', harnesses: { codex: { autoContinueAtUsageLimit: enabled } } };
  const calls: Array<{ method: string; params: RpcParams }> = [];
  const state = { turns: [] as Turn[], threadSource: null as string | null, status: 'idle', resetsIn: 1, autoStart: false, queue: [] as Array<{ id: string; clientUserMessageId?: string }>,
    windows: (): object => ({ primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + state.resetsIn },
      secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: Math.floor(Date.now() / 1000) + 9000 } }) };
  const codex = Object.assign(new EventEmitter(), { epoch: 'e1', connected: true, respond: async () => {},
    async request(method: string, params: RpcParams) {
      calls.push({ method, params });
      if (method === 'thread/read' || method === 'thread/resume') return { thread: { id: 't1', cwd: '/work/app', status: { type: state.status }, threadSource: state.threadSource, canAcceptDirectInput: true } };
      if (method === 'thread/turns/list') return { data: state.turns.toReversed().slice(0, params.limit ?? 50) };
      // An idle live daemon starts a queued submission at once, so the queue is empty again and a start call is refused.
      if (method === 'thread/queue/list') {
        const start = Number(params.cursor); const end = start + (params.limit ?? 100);
        return { data: state.autoStart ? [] : state.queue.slice(start, end), nextCursor: end < state.queue.length ? String(end) : null };
      }
      if (method === 'thread/queue/add') { const q = { id: 'queued-' + params.clientUserMessageId, clientUserMessageId: params.clientUserMessageId }; state.queue.push(q); return { queuedSubmission: q }; }
      if (method === 'thread/queue/start' && state.autoStart) throw new RpcError(-32600, 'queued submission not found: ' + params.queuedSubmissionId);
      if (method === 'account/rateLimits/read') return { rateLimits: state.windows() };
      if (method === 'thread/goal/get') return { goal: null };
      return {};
    } });
  const chat: ChatPort = { createThread: async t => 'discord/' + t.id, checkThread: async () => {}, send: async () => '1', edit: async () => {} };
  const bridge = new Bridge({ config, codex: codex as unknown as CodexPort, store, chat, log: () => {} });
  bridge.start();
  cleanup.push(() => bridge.stop());
  if (!store.binding('t1')) store.saveBinding({ threadId: 't1', channelId: 'c1', parentThreadId: null, label: 'App', cwd: '/work/app', since: 0, initialTurnId: null, checkpoint: null });
  const fail = async (id: string) => {
    state.turns.push(limited(id));
    await bridge.serial(() => bridge.codexSessions.notification({ method: 'turn/completed', params: { threadId: 't1', turn: limited(id) } }));
  };
  const wait = () => store.db.query<{ token: string; phase: string; attempt: number; inputId: string }, []>('SELECT * FROM usage_continuations').get();
  const notice = (key: string) => {
    const row = store.db.query<{ payload: string }, [string]>('SELECT payload FROM outbox WHERE key=?').get(key);
    return row ? JSON.parse(row.payload) as Delivery : undefined;
  };
  const sent = (method: string) => calls.filter(c => c.method === method);
  return { bridge, store, codex, calls, state, fail, wait, notice, sent };
}

test('when both allowance windows are used up, the continuation waits for the later reset', async () => {
  const h = host();
  const now = Math.floor(Date.now() / 1000);
  h.state.windows = () => ({ primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: now + 60 }, secondary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: now + 3600 } });
  await h.fail('turn-1');
  expect(h.wait()).toMatchObject({ phase: 'waiting', resetsAt: (now + 3600) * 1000 });
});

test('a Codex turn that fails on the usage limit is continued once when the exhausted allowance resets', async () => {
  const h = host();
  h.state.queue.push(...Array.from({ length: 100 }, (_, i) => ({ id: 'queued-' + i, clientUserMessageId: String(i) })));
  await h.fail('turn-1');
  const scheduled = h.wait()!;
  expect(scheduled).toMatchObject({ phase: 'waiting', attempt: 1, inputId: 'turn-1' });
  const key = 'usage-continuation:' + scheduled.token;
  expect(h.notice(key)?.content).toContain('Usage limit reached. Continuing automatically');
  expect(h.notice(key)?.content).toContain('attempt 1 of 3');
  expect(h.notice(key)?.buttons).toEqual([{ id: 'dx:cancel-continue:' + scheduled.token, label: 'Cancel', style: 'secondary' }]);
  expect(h.bridge.runtimes.controls(h.store.binding('t1')!, 'owner')).not.toContain('continuation');
  expect(h.sent('thread/queue/add')).toHaveLength(0);

  await until(() => h.sent('thread/queue/start').length === 1);
  expect(h.sent('thread/queue/add')[0]!.params).toMatchObject({ threadId: 't1', clientUserMessageId: 'continue-' + scheduled.token,
    input: [{ type: 'text', text: 'Continue the interrupted task from where you left off.' }] });
  expect(h.sent('thread/queue/start')[0]!.params).toEqual({ threadId: 't1', queuedSubmissionId: 'queued-continue-' + scheduled.token });
  expect(h.wait()).toMatchObject({ phase: 'dispatched' });
  expect(h.notice(key)?.content).toBe('Reset reached. Continuing the interrupted task.');
  expect(h.notice(key)?.buttons).toBeUndefined();

  // The continued turn settles the wait. Nothing is sent a second time.
  h.state.turns.push({ id: 'turn-2', status: 'completed' });
  await h.bridge.serial(() => h.bridge.codexSessions.notification({ method: 'turn/completed', params: { threadId: 't1', turn: { id: 'turn-2', status: 'completed' } } }));
  expect(h.wait()).toBeNull();
  expect(h.notice(key)?.content).toBe('Continued after the usage limit reset.');
  await Bun.sleep(50);
  expect(h.sent('thread/queue/add')).toHaveLength(1);
});

test('a waiting Codex continuation ends when it is cancelled or when anything else happens in the session first', async () => {
  // Cancelled from its card.
  let h = host();
  await h.fail('turn-1');
  let token = h.wait()!.token;
  expect(() => h.bridge.cancelContinuation('c1', 'owner', 'another-token')).toThrow('no longer pending');
  h.bridge.cancelContinuation('c1', 'owner', token);
  expect(h.notice('usage-continuation:' + token)?.content).toBe('Automatic continuation cancelled.');
  expect(h.wait()).toBeNull();

  // A newer Discord message.
  h = host();
  h.state.resetsIn = 600;
  await h.fail('turn-1');
  token = h.wait()!.token;
  h.state.status = 'active';
  await h.bridge.serial(() => h.bridge.submit({ channelId: 'c1', id: '5001', userId: 'owner', name: 'Alice', text: 'Never mind, do this instead' }));
  expect(h.notice('usage-continuation:' + token)?.content).toBe('A newer message superseded the automatic continuation.');
  expect(h.wait()).toBeNull();

  // A turn started in another client.
  h = host();
  h.state.resetsIn = 600;
  await h.fail('turn-1');
  token = h.wait()!.token;
  await h.bridge.serial(() => h.bridge.codexSessions.notification({ method: 'turn/started', params: { threadId: 't1', turn: { id: 'turn-2', status: 'inProgress' } } }));
  expect(h.notice('usage-continuation:' + token)?.content).toBe('New work in this session superseded the automatic continuation.');

  // A turn that ran while the bridge could not see it: the latest turn at the reset is no longer the limited one.
  h = host();
  await h.fail('turn-1');
  token = h.wait()!.token;
  h.state.turns.push({ id: 'turn-2', status: 'completed' });
  await until(() => h.wait() === null);
  expect(h.notice('usage-continuation:' + token)?.content).toBe('New work in this session superseded the automatic continuation.');
  for (const run of [h]) expect(run.sent('thread/queue/add')).toHaveLength(0);
});

test('Codex continuation is opt-in, skips swarm workers, needs a reset time and stops after three attempts in a row', async () => {
  const off = host(false);
  await off.fail('turn-1');
  expect(off.wait()).toBeNull();
  expect(off.sent('account/rateLimits/read')).toHaveLength(0);

  const worker = host();
  worker.state.threadSource = 'discordex-swarm/w1';
  await worker.fail('turn-1');
  expect(worker.wait()).toBeNull();

  const unknown = host();
  unknown.state.windows = () => ({ primary: { usedPercent: 80, resetsAt: Math.floor(Date.now() / 1000) + 60 }, secondary: null });
  await unknown.fail('turn-1');
  expect(unknown.wait()).toBeNull();
  expect(unknown.notice('usage-limit:t1:turn-1')?.content).toBe('Usage limit reached. No automatic continuation is scheduled. Send a message to continue.');

  // Each continued turn that hits the limit again raises the attempt, and the fourth failure is left to the user.
  const h = host();
  await h.fail('turn-1');
  for (const attempt of [1, 2, 3]) {
    expect(h.wait()).toMatchObject({ phase: 'waiting', attempt });
    await until(() => h.wait()?.phase === 'dispatched');
    await h.fail('turn-' + (attempt + 1));
  }
  expect(h.wait()).toBeNull();
  expect(h.notice('usage-limit:t1:turn-4')?.content).toBe('Usage limit reached after three automatic continuations. Send a message to continue.');
  expect(h.sent('thread/queue/add')).toHaveLength(3);
}, 20000);

test('after a restart a dispatched Codex continuation is reported as unconfirmed and never sent again', async () => {
  const store = new Store(':memory:');
  cleanup.push(() => store.close());
  const first = host(true, store);
  await first.fail('turn-1');
  const token = first.wait()!.token;
  await until(() => first.wait()?.phase === 'dispatched');
  await first.bridge.stop();
  const second = host(true, store);
  expect(second.wait()).toBeNull();
  expect(second.notice('usage-continuation:' + token)?.content).toContain('lost contact after dispatching the continuation');
  await Bun.sleep(50);
  expect(second.sent('thread/queue/add')).toHaveLength(0);

  // A wait whose reset is too close to the restart is ended instead of risking an unread Discord message.
  await second.fail('turn-2');
  const near = second.wait()!.token;
  await second.bridge.stop();
  const third = host(true, store);
  expect(third.wait()).toBeNull();
  expect(third.notice('usage-continuation:' + near)?.content).toContain('restarted too close to the reset');
});

test('a continuation counts as dispatched when Codex starts the queued submission itself', async () => {
  const h = host();
  h.state.autoStart = true;
  await h.fail('turn-1');
  const token = h.wait()!.token;
  await until(() => h.wait()?.phase === 'dispatched');
  expect(h.sent('thread/queue/add')).toHaveLength(1);
  expect(h.sent('thread/queue/start')).toHaveLength(0);
  expect(h.notice('usage-continuation:' + token)?.content).toBe('Reset reached. Continuing the interrupted task.');
});
