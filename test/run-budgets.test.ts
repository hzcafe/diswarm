import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { RunBudgets, UnmeteredRun, runLimits, usd } from '../src/run-budgets.js';
import type { CodexPort } from '../src/types.js';

function fixture(dollars = true) {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE board_runs(id TEXT,forum TEXT);
    CREATE TABLE board_run_workers(run TEXT,worker TEXT);
    CREATE TABLE board_workers(id TEXT,forum TEXT,stage TEXT,thread TEXT,turn TEXT);
    INSERT INTO board_runs VALUES('run','forum');INSERT INTO board_run_workers VALUES('run','worker');
    INSERT INTO board_workers VALUES('worker','forum','bound','thread',NULL);`);
  let result: (method: string) => unknown = (method) =>
    method === 'thread/turns/list' ? { data: [] } : { threadUsage: { threadId: 'thread', nativeUsageUsdMicros: 100 } };
  const client = {
    connected: true as boolean,
    epoch: '1',
    async request<T>(method: string, params?: Record<string, unknown>) {
      expect(params?.threadId).toBe('thread');
      return (await result(method)) as T;
    }
  } satisfies Pick<CodexPort, 'connected' | 'epoch' | 'request'>;
  const meter = new RunBudgets(db, client, 'forum'),
    job = { id: 'worker', thread: 'thread', turn: 'owned' };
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
    expect(() => runLimits(value)).toThrow();
  for (const value of ['', '0.000000', '0.1000001', '1e5', '-1', 'Infinity', '9007199255'])
    expect(() => runLimits(null, value)).toThrow();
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
      throw Error('timed out');
    });
    await expect(f.meter.sample(f.job, true)).rejects.toBeInstanceOf(UnmeteredRun);
    f.respond((method) => {
      if (method === 'thread/turns/list') return f.history;
      f.client.connected = false;
      throw Error('disconnected');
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

test('a late periodic failure cannot reopen or reject a settled receipt', async () => {
  const f = fixture();
  try {
    await f.meter.prepare('worker', 'thread');
    f.bind();
    f.db.exec('UPDATE board_run_meter_workers SET checked=0');
    const gate = Promise.withResolvers<unknown>(),
      started = Promise.withResolvers<void>();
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
    gate.reject(Error('late timeout'));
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
