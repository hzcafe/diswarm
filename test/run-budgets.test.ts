import { readTurns, RpcError } from '../src/codex.js';
import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { budgetUsage, codexMeter, RunBudgets, UnmeteredRun, runLimits, usd } from '../src/run-budgets.js';
import type { CodexPort } from '../src/types.js';

const defaultResult = (method: string): unknown =>
  method === 'thread/turns/list' ? { data: [] } : { threadUsage: { threadId: 'thread', nativeUsageUsdMicros: 100 } };
function meteredProvider(worker: string, thread: string, usage: () => object) {
  const meter = { connected: true, epoch: 'first', calls: 0, started: false,
    async turns(asked: string) { expect(asked).toBe(thread); return { data: meter.started ? [{ id: worker + '-turn', status: 'inProgress' as const, items: [{ id: 'i', type: 'userMessage', clientId: worker }] }] : [] }; },
    async usage(asked: string) { expect(asked).toBe(thread); meter.calls++; return { threadId: thread, ...usage() }; } };
  return meter;
}
function fixture(dollars = true) {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE board_runs(id TEXT,forum TEXT);
    CREATE TABLE board_run_workers(run TEXT,worker TEXT);
    CREATE TABLE board_workers(id TEXT,forum TEXT,stage TEXT,thread TEXT,turn TEXT);
    INSERT INTO board_runs VALUES('run','forum');INSERT INTO board_run_workers VALUES('run','worker');
    INSERT INTO board_workers VALUES('worker','forum','bound','thread',NULL);`);
  let result: (method: string) => unknown = defaultResult;
  const client = {
    connected: true as boolean,
    epoch: '1',
    async request<T>(method: string, params?: Record<string, unknown>) {
      expect(params?.threadId).toBe('thread');
      return (await result(method)) as T;
    }
  } satisfies Pick<CodexPort, 'connected' | 'epoch' | 'request'>;
  const meter = new RunBudgets(db, codexMeter(client), 'forum');
    const job = { id: 'worker', thread: 'thread', turn: 'owned' };
  meter.register('run', dollars ? { usdMicros: 1000 } : { tokens: 100 });
  const history = { data: [{ id: 'owned', items: [{ type: 'userMessage', clientId: 'worker' }] }] };
  return {
    db,
    client,
    meter,
    job,
    history,
    respond(fn: typeof result) {
      result = fn;
    },
    bind() {
      db.exec("UPDATE board_workers SET turn='owned',stage='sent'");
    }
  };
}

test('run limit inputs preserve exact USD micros and reject unsupported amounts', () => {
  expect(runLimits()).toBeUndefined();
  expect(runLimits(2, '0.000021')).toEqual({ tokens: 2, usdMicros: 21 });
  expect(usd(21)).toBe('$0.000021');
  expect(usd(200000)).toBe('$0.20');
  for (const value of [0, -1, 1.2, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])
    {expect(() => runLimits(value)).toThrow();}
  for (const value of ['', '0.000000', '0.1000001', '1e5', '-1', 'Infinity', '9007199255'])
    {expect(() => runLimits(null, value)).toThrow();}
});

test('admission reads the original empty thread on both sides of its dollar baseline', async () => {
  const f = fixture();
  try {
    let reads = 0;
    f.respond((method) =>
      method === 'thread/turns/list'
        ? ++reads === 1
          ? { data: [] }
          : f.history
        : { threadUsage: { threadId: 'thread', nativeUsageUsdMicros: 0 } }
    );
    await expect(f.meter.prepare('worker', 'thread')).rejects.toThrow('already has activity');
    f.respond((method) =>
      method === 'thread/turns/list' ? { data: [] } : { threadUsage: { threadId: 'other', nativeUsageUsdMicros: 0 } }
    );
    await expect(f.meter.prepare('worker', 'thread')).rejects.toThrow('another worker');
    expect(f.db.query('SELECT * FROM board_run_meter_workers').all()).toEqual([]);
  } finally {
    f.db.close();
  }
});

test('final dollar sample rejects other activity, a missing price basis and a same-connection timeout', async () => {
  const f = fixture();
  try {
    await f.meter.prepare('worker', 'thread');
    f.bind();
    let reads = 0;
    f.respond((method) =>
      method === 'thread/turns/list'
        ? ++reads === 1
          ? f.history
          : { data: [...f.history.data, { id: 'user-turn' }] }
        : { threadUsage: { threadId: 'thread', nativeUsageUsdMicros: 2000 } }
    );
    await expect(f.meter.sample(f.job, true)).rejects.toThrow('attribute');
    f.respond((method) =>
      method === 'thread/turns/list'
        ? f.history
        : { threadUsage: { threadId: 'thread', estimatedUsageUsdMicros: 9000, creditMicros: 9000 } }
    );
    await expect(f.meter.sample(f.job, true)).rejects.toThrow('original dollar meter');
    f.respond((method) => {
      if (method === 'thread/turns/list') return f.history;
      throw new Error('timed out');
    });
    await expect(f.meter.sample(f.job, true)).rejects.toBeInstanceOf(UnmeteredRun);
    f.respond((method) => {
      if (method === 'thread/turns/list') return f.history;
      f.client.connected = false;
      throw new Error('disconnected');
    });
    await expect(f.meter.sample(f.job, true)).rejects.toThrow('connection changed');
    expect(f.meter.reading('worker', 'owned')).toBeNull();
  } finally {
    f.db.close();
  }
});

test('a replay cannot confirm a missed token interval across reconnection', async () => {
  const f = fixture(false);
  try {
    await f.meter.prepare('worker', 'thread');
    f.bind();
    f.meter.observe('thread', 'owned', 40);
    f.client.epoch = '2';
    f.meter.observe('thread', 'owned', 40);
    f.meter.observe('thread', 'owned', 20);
    f.respond((method) =>
      method === 'thread/turns/list'
        ? f.history
        : { threadUsage: { threadId: 'thread', groups: [{ totalTokens: 100 }, null] } }
    );
    await expect(f.meter.sample(f.job, false)).rejects.toThrow('could not confirm token usage');
    expect(f.meter.reached('run')).toBeUndefined();
    f.respond((method) =>
      method === 'thread/turns/list'
        ? f.history
        : { threadUsage: { threadId: 'thread', groups: [{ totalTokens: 60 }, { totalTokens: 42 }] } }
    );
    await f.meter.sample(f.job, false);
    expect(f.meter.reached('run')).toContain('token budget');
    expect(f.meter.needsRecovery('run')).toBe(false);
  } finally {
    f.db.close();
  }
});

test('usage reported before the dispatch acknowledgement counts toward the run only under the accepted turn', async () => {
  const f = fixture(false);
  try {
    await f.meter.prepare('worker', 'thread');
    f.db.exec("UPDATE board_workers SET stage='sent'");
    expect(f.meter.observe('thread', 'stray', 150)).toBe('run');
    expect(f.meter.observe('thread', 'owned', 40)).toBe('run');
    f.bind();
    expect(f.meter.reading('worker', 'stray')?.tokens).toBe(150);
    expect(f.meter.reached('run')).toBeUndefined();
    f.meter.observe('thread', 'owned', 100);
    expect(f.meter.reached('run')).toContain('token budget');
  } finally {
    f.db.close();
  }
});

test('a late periodic failure cannot reopen or reject a settled receipt', async () => {
  const f = fixture();
  try {
    await f.meter.prepare('worker', 'thread');
    f.bind();
    f.db.exec('UPDATE board_run_meter_workers SET checked=0');
    const gate = Promise.withResolvers<unknown>();
      const started = Promise.withResolvers<void>();
    let first = true;
    f.respond((method) => {
      if (method === 'thread/turns/list') return f.history;
      if (first) {
        first = false;
        started.resolve();
        return gate.promise;
      }
      return { threadUsage: { threadId: 'thread', nativeUsageUsdMicros: 120, groups: [{ totalTokens: 5 }] } };
    });
    const polling = f.meter.sample(f.job, false);
    await started.promise;
    await f.meter.sample(f.job, true);
    gate.reject(new Error('late timeout'));
    await polling;
    expect(f.meter.visible('worker', 'owned')).toEqual({ tokens: 5, usdMicros: 20, basis: 'native', settled: 1 });
  } finally {
    f.db.close();
  }
});

test('a fresh owned token counter recovers a token-only worker on an unpriced connection', async () => {
  const f = fixture(false);
  try {
    await f.meter.prepare('worker', 'thread');
    f.bind();
    f.meter.observe('thread', 'owned', 12);
    f.client.epoch = 'new';
    f.meter.observe('thread', 'owned', 18);
    f.respond((method) => {
      expect(method).toBe('thread/turns/list');
      return f.history;
    });
    await f.meter.sample(f.job, false);
    expect(f.meter.needsRecovery('run')).toBe(false);
    await f.meter.sample(f.job, true);
    expect(f.meter.visible('worker', 'owned')).toEqual({ tokens: 18, usdMicros: null, basis: null, settled: 1 });
  } finally {
    f.db.close();
  }
});

test('a run with workers on two providers meters each worker through its own provider', async () => {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE board_runs(id TEXT,forum TEXT);
    CREATE TABLE board_run_workers(run TEXT,worker TEXT);
    CREATE TABLE board_workers(id TEXT,forum TEXT,stage TEXT,thread TEXT,turn TEXT);
    INSERT INTO board_runs VALUES('run','forum');
    INSERT INTO board_run_workers VALUES('run','codex-worker'),('run','claude-worker');
    INSERT INTO board_workers VALUES('codex-worker','forum','bound','t1',NULL),('claude-worker','forum','bound','claude-swarm/s1',NULL);`);
  let codexSpend = 100; let claudeSpend = 0; let claudeTokens = 0;
  const codex = meteredProvider('codex-worker', 't1', () => ({ nativeUsageUsdMicros: codexSpend, groups: [{ totalTokens: 300 }] }));
  const claude = meteredProvider('claude-worker', 'claude-swarm/s1', () => ({ estimatedUsageUsdMicros: claudeSpend, groups: claudeTokens ? [{ totalTokens: claudeTokens }] : [] }));
  const budgets = new RunBudgets(db, (thread) => (thread.startsWith('claude-swarm/') ? claude : codex), 'forum');
  budgets.register('run', { tokens: 2000, usdMicros: 5000 });
  await budgets.prepare('codex-worker', 't1');
  await budgets.prepare('claude-worker', 'claude-swarm/s1');
  expect([codex.calls, claude.calls]).toEqual([1, 1]);
  db.exec("UPDATE board_workers SET stage='sent',turn=id||'-turn'");
  codex.started = claude.started = true;

  // Only the provider that reconnected needs its readings recovered.
  expect(budgets.needsRecovery('run')).toBe(false);
  claude.epoch = 'second';
  expect(budgets.needsRecovery('run')).toBe(true);
  claude.epoch = 'first';

  // A live token event from the Claude worker counts toward the run as it arrives.
  expect(budgets.observe('claude-swarm/s1', 'claude-worker-turn', 700)).toBe('run');
  expect(budgets.reached('run')).toBeUndefined();
  expect(budgets.usdLeft('run')).toBe(5000);
  claudeSpend = 3000; claudeTokens = 900;
  await budgets.sample({ id: 'claude-worker', thread: 'claude-swarm/s1', turn: 'claude-worker-turn' }, true);
  expect(budgets.visible('claude-worker', 'claude-worker-turn')).toMatchObject({ tokens: 900, usdMicros: 3000, basis: 'estimated', settled: 1 });
  // What is left of the USD budget is what the next worker turn may spend.
  expect(budgets.usdLeft('run')).toBe(2000);
  expect(budgets.reached('run')).toBeUndefined();
  // The Codex worker's billed spend, measured from its own baseline, takes the run over its USD budget.
  codexSpend = 2600;
  await budgets.sample({ id: 'codex-worker', thread: 't1', turn: 'codex-worker-turn' }, true);
  expect(budgets.visible('codex-worker', 'codex-worker-turn')).toMatchObject({ tokens: 300, usdMicros: 2500, basis: 'native', settled: 1 });
  expect(budgets.reached('run')).toBe('Run reached its observed USD budget.');
  expect(budgets.usdLeft('run')).toBe(0);
});

test('a visible worker without a reading counts toward coverage and a zero reading counts as measured', () => {
  expect(budgetUsage([
    null,
    { tokens: 0, usdMicros: null, basis: 'estimated', settled: 1 },
    { tokens: null, usdMicros: 0, basis: 'estimated', settled: 0 },
    { tokens: 15, usdMicros: 10, basis: 'native', settled: 1 }
  ])).toEqual({ workers: 4, settled: 2, tokens: 15, tokenWorkers: 2, usdMicros: 10, dollarWorkers: 2, estimated: 1 });
});

test('only the first page before first input can represent an unmaterialized worker as empty', async () => {
  const error = new RpcError(-32600, 'thread worker is not materialized yet; thread/turns/list is unavailable before first user message');
  const client = { request: async () => { throw error; } };
  const page = { limit: 2, sortDirection: 'asc', itemsView: 'full' } as const;
  expect(await readTurns(client, 'worker', page, true)).toEqual({ data: [] });
  await expect(readTurns(client, 'worker', page)).rejects.toBe(error);
  await expect(readTurns(client, 'worker', { ...page, cursor: 'next' }, true)).rejects.toBe(error);
  await expect(readTurns(client, 'different-worker', page, true)).rejects.toBe(error);
});
