import type { Database } from 'bun:sqlite';
import { readTurns, unmaterializedThread } from './codex.js';
import type { CodexPort, Page, Turn } from './types.js';

/** A worker session's cumulative usage. Dollar amounts are micro-dollars. `native` is billed usage, `estimated` a list-price estimate. */
export type SessionUsage = {
  threadId: string;
  nativeUsageUsdMicros?: unknown;
  estimatedUsageUsdMicros?: unknown;
  groups?: { totalTokens?: unknown }[];
};
/**
 * Reads what a provider's worker sessions have used. `epoch` changes when earlier readings can no
 * longer be compared with new ones, such as after a reconnect.
 */
export interface WorkerMeter {
  readonly connected: boolean;
  readonly epoch: string;
  /** The session's first two turns, oldest first, with their items. A session with no input yet has none. */
  turns(thread: string): Promise<Page<Turn>>;
  usage(thread: string): Promise<SessionUsage | undefined>;
}

/** The Codex daemon's turn history and usage reads. */
export function codexMeter(codex: Pick<CodexPort, 'connected' | 'epoch' | 'request'>): WorkerMeter {
  return {
    get connected() { return codex.connected; },
    get epoch() { return codex.epoch; },
    async turns(thread) {
      try {
        return await readTurns(codex, thread, { limit: 2, itemsView: 'full', sortDirection: 'asc' });
      } catch (e) {
        if (unmaterializedThread(e, thread)) return { data: [] };
        throw e;
      }
    },
    async usage(thread) {
      return (await codex.request<{ threadUsage?: SessionUsage | null }>('account/usage/read', { threadId: thread })).threadUsage ?? undefined;
    },
  };
}

export type RunLimits = { tokens?: number; usdMicros?: number };
type LimitsRow = { tokens: number | null; usdMicros: number | null };
type Basis = 'native' | 'estimated';
type Prepared = {
  worker: string;
  run: string;
  thread: string;
  epoch: string;
  basis: Basis | null;
  baseline: number;
  checked: number;
};
type Reading = { tokens: number | null; usdMicros: number | null; epoch: string; settled: number };
type Worker = { id: string; thread: string | null; turn: string | null };
export class UnmeteredRun extends Error {}
const count = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

export function runLimits(tokens?: number | null, dollars?: string | null): RunLimits | undefined {
  if (tokens == null && dollars == null) return;
  if (tokens != null && (!count(tokens) || tokens < 1)) throw new Error('Choose a positive whole-token budget.');
  let usdMicros: number | undefined;
  if (dollars != null) {
    const match = /^(\d+)(?:\.(\d{1,6}))?$/.exec(dollars.trim());
    if (match) usdMicros = Number(match[1] + (match[2] ?? '').padEnd(6, '0'));
    if (!count(usdMicros) || usdMicros < 1)
      throw new Error('Enter a positive USD amount with up to six decimal places.');
  }
  return { ...(tokens != null ? { tokens } : {}), ...(usdMicros !== undefined ? { usdMicros } : {}) };
}

export function usd(micros: number) {
  return '$' + (micros / 1e6).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 6 });
}

export class RunBudgets {
  private readonly instance = crypto.randomUUID();
  private meterOf: (thread: string) => WorkerMeter;
  private epochOf(thread: string) {
    return this.instance + ':' + this.meterOf(thread).epoch;
  }
  /** `meter` is one provider's meter, or chooses the meter of the provider that runs a worker session. */
  constructor(
    private db: Database,
    meter: WorkerMeter | ((thread: string) => WorkerMeter),
    private forum: string
  ) {
    this.meterOf = typeof meter === 'function' ? meter : () => meter;
    db.exec(`CREATE TABLE IF NOT EXISTS board_run_budgets(run TEXT PRIMARY KEY,tokens INTEGER,usdMicros INTEGER);
      CREATE TABLE IF NOT EXISTS board_run_meter_workers(worker TEXT PRIMARY KEY,run TEXT NOT NULL,thread TEXT NOT NULL UNIQUE,
        epoch TEXT NOT NULL,basis TEXT,baseline INTEGER NOT NULL,checked INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS board_run_meter_runs ON board_run_meter_workers(run);
      CREATE TABLE IF NOT EXISTS board_run_meter_readings(worker TEXT NOT NULL,turn TEXT NOT NULL,tokens INTEGER,usdMicros INTEGER,
        epoch TEXT NOT NULL,settled INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(worker,turn));`);
  }
  private checkConnection(thread: string, epoch: string) {
    if (!this.meterOf(thread).connected || this.epochOf(thread) !== epoch) throw new Error('Worker metering connection changed.');
  }
  register(run: string, limits: RunLimits) {
    if ((!limits.tokens && !limits.usdMicros) || Object.values(limits).some((v) => !count(v) || v === 0))
      throw new Error('Choose a positive run budget.');
    this.db
      .query('INSERT INTO board_run_budgets VALUES(?,?,?)')
      .run(run, limits.tokens ?? null, limits.usdMicros ?? null);
  }
  limits(run: string) {
    return this.db.query<LimitsRow, string[]>('SELECT tokens,usdMicros FROM board_run_budgets WHERE run=?').get(run);
  }
  limitFor(worker: string) {
    return this.db
      .query<LimitsRow & { run: string }, string[]>(
        `SELECT b.* FROM board_run_workers l JOIN board_run_budgets b ON b.run=l.run
    JOIN board_runs r ON r.id=l.run WHERE l.worker=? AND r.forum=?`
      )
      .get(worker, this.forum);
  }
  private prepared(worker: string) {
    return this.db.query<Prepared, string[]>('SELECT * FROM board_run_meter_workers WHERE worker=?').get(worker);
  }
  reading(worker: string, turn: string) {
    return this.db
      .query<Reading, string[]>('SELECT * FROM board_run_meter_readings WHERE worker=? AND turn=?')
      .get(worker, turn);
  }
  // A thread total is attributable only inside a fresh worker session containing exactly its one accepted input.
  private async readMeter<T>(thread: string, unavailable: string, read: (meter: WorkerMeter) => Promise<T>): Promise<T> {
    const epoch = this.epochOf(thread);
    let value: T;
    try { value = await read(this.meterOf(thread)); }
    catch (error) {
      this.checkConnection(thread, epoch);
      if (error instanceof UnmeteredRun) throw error;
      throw new UnmeteredRun(unavailable);
    }
    this.checkConnection(thread, epoch);
    return value;
  }
  private history(thread: string) {
    return this.readMeter(thread, 'The provider could not verify this worker’s turn history for metering.', async meter => {
      const history = await meter.turns(thread);
      if (!Array.isArray(history?.data)) throw new UnmeteredRun('Missing worker turn history.');
      return history;
    });
  }
  private price(thread: string) {
    return this.readMeter(thread, 'This provider connection cannot supply the requested worker usage meter.', async meter => {
      const usage = await meter.usage(thread);
      if (usage && usage.threadId !== thread) throw new UnmeteredRun('The provider returned a usage reading for another worker session.');
      return usage;
    });
  }
  private async requireEmptySession(thread: string) {
    const history = await this.history(thread);
    if (history.data.length || history.nextCursor) throw new UnmeteredRun('The worker session already has activity outside this run.');
  }
  async prepare(worker: string, thread: string) {
    const limits = this.limitFor(worker);
    if (!limits) return;
    const epoch = this.epochOf(thread);
    await this.requireEmptySession(thread);
    const saved = this.prepared(worker);
    if (saved && saved.thread !== thread) throw new UnmeteredRun('The worker meter lost its original session.');
    let basis: Basis | null = null,
      baseline = 0;
    if (limits.usdMicros !== null) {
      const price = await this.price(thread);
      if (count(price?.nativeUsageUsdMicros)) {
        basis = 'native';
        baseline = price.nativeUsageUsdMicros;
      } else if (count(price?.estimatedUsageUsdMicros)) {
        basis = 'estimated';
        baseline = price.estimatedUsageUsdMicros;
      } else throw new UnmeteredRun('The provider did not report a dollar meter for the new worker. No input was sent to this worker.');
      await this.requireEmptySession(thread);
    }
    this.checkConnection(thread, epoch);
    this.db
      .query(
        `INSERT INTO board_run_meter_workers VALUES(?,?,?,?,?,?,?) ON CONFLICT(worker)
      DO UPDATE SET epoch=excluded.epoch,basis=excluded.basis,baseline=excluded.baseline,checked=excluded.checked WHERE thread=excluded.thread`
      )
      .run(worker, limits.run, thread, epoch, basis, baseline, Date.now());
  }
  observe(thread: string, turn: string, value: unknown) {
    if (typeof thread !== 'string' || typeof turn !== 'string' || !turn || !count(value)) return;
    const worker = this.db
      .query<{ worker: string; run: string }, string[]>(
        `SELECT m.worker,m.run FROM board_run_meter_workers m
      JOIN board_workers w ON w.id=m.worker AND w.thread=m.thread WHERE w.forum=? AND m.thread=? AND
      (w.turn=? OR (w.turn IS NULL AND w.stage='sent'))`
      )
      .get(this.forum, thread, turn);
    if (!worker) return;
    // An event can precede the dispatch acknowledgement. Totals join the accepted turn ID, never just the thread.
    this.db
      .query(
        `INSERT INTO board_run_meter_readings(worker,turn,tokens,epoch) VALUES(?,?,?,?)
      ON CONFLICT(worker,turn) DO UPDATE SET tokens=excluded.tokens,epoch=excluded.epoch WHERE tokens IS NULL OR excluded.tokens>tokens`
      )
      .run(worker.worker, turn, value, this.epochOf(thread));
    return worker.run;
  }
  private spent(run: string) {
    return this.db.query<{ tokens: number; usdMicros: number }, [string]>(`
      SELECT TOTAL(e.tokens) tokens, TOTAL(e.usdMicros) usdMicros FROM board_run_meter_workers m
      JOIN board_workers w ON w.id=m.worker AND w.thread=m.thread
      JOIN board_run_meter_readings e ON e.worker=w.id AND e.turn=w.turn WHERE m.run=?
    `).get(run)!;
  }
  reached(run: string) {
    const limits = this.limits(run);
    if (!limits) return;
    const spent = this.spent(run);
    if (limits.tokens !== null && spent.tokens >= limits.tokens) return 'Run reached its observed token budget.';
    if (limits.usdMicros !== null && spent.usdMicros >= limits.usdMicros) return 'Run reached its observed USD budget.';
  }
  usdLeft(run: string): number | undefined {
    const budget = this.limits(run)?.usdMicros;
    if (budget != null) return Math.max(0, budget - this.spent(run).usdMicros);
  }
  needsRecovery(run: string) {
    return this.db
      .query<{ thread: string; epoch: string }, string[]>(
        `SELECT m.thread,m.epoch FROM board_run_meter_workers m JOIN board_workers w ON w.id=m.worker
      LEFT JOIN board_run_meter_readings e ON e.worker=w.id AND e.turn=w.turn WHERE m.run=? AND w.stage='sent'
      AND COALESCE(e.settled,0)=0`
      )
      .all(run)
      .some((m) => m.epoch !== this.epochOf(m.thread));
  }
  async sample(j: Worker, final: boolean) {
    try {
      await this.takeSample(j, final);
    } catch (error) {
      // A concurrent final read may have settled this turn while the periodic read was in flight.
      if (!j.turn || !this.reading(j.id, j.turn)?.settled) throw error;
    }
  }
  private async takeSample(j: Worker, final: boolean) {
    const m = this.prepared(j.id);
    if (!m || !j.thread || !j.turn) return;
    if (m.thread !== j.thread) throw new UnmeteredRun('Worker usage belongs to another session.');
    const epoch = this.epochOf(m.thread),
      previous = this.reading(j.id, j.turn);
    if (previous?.settled) return;
    const recover = m.epoch !== epoch;
    if (!final && !recover && (!m.basis || Date.now() - m.checked < 5000)) return;
    const limits = this.limits(m.run)!;
    let tokens: number | null = null,
      amount: number | null = null;
    const check = async (exclusive: boolean) => {
      const h = await this.history(m.thread),
        t = h.data[0];
      if (
        (exclusive && (h.nextCursor || h.data.length !== 1)) ||
        t?.id !== j.turn ||
        !Array.isArray(t?.items) ||
        !t.items.some((i) => i?.type === 'userMessage' && i.clientId === j.id)
      )
        throw new UnmeteredRun('The provider could not attribute the worker session meter to this run’s turn.');
    };
    const missingTokens = limits.tokens !== null && (previous?.tokens == null || previous.epoch !== epoch);
    if (m.basis || missingTokens) {
      await check(true);
      const p = await this.price(m.thread);
      await check(true);
      if (m.basis) {
        const raw = m.basis === 'native' ? p?.nativeUsageUsdMicros : p?.estimatedUsageUsdMicros;
        if (!count(raw) || raw < m.baseline) throw new UnmeteredRun('The provider lost the worker’s original dollar meter.');
        amount = raw - m.baseline;
      }
      if (Array.isArray(p?.groups) && p.groups.length && p.groups.every((g) => count(g?.totalTokens))) {
        const sum = p.groups.reduce((s, g) => s + (g.totalTokens as number), 0);
        if (count(sum)) tokens = sum;
      }
    } else if (final || recover) await check(false);
    this.checkConnection(m.thread, epoch);
    const latest = this.reading(j.id, j.turn);
    if (latest?.settled) return;
    if (
      limits.tokens !== null &&
      tokens === null &&
      (final || recover) &&
      (latest?.tokens == null || latest.epoch !== epoch)
    )
      throw new UnmeteredRun('The provider could not confirm token usage for the owned turn. Further budgeted work stopped.');
    this.db
      .transaction(() => {
        this.db
          .query(
            `INSERT INTO board_run_meter_readings(worker,turn,tokens,usdMicros,epoch,settled) VALUES(?,?,?,?,?,?)
        ON CONFLICT(worker,turn) DO UPDATE SET tokens=CASE WHEN excluded.tokens IS NULL THEN tokens ELSE MAX(COALESCE(tokens,0),excluded.tokens) END,
        usdMicros=CASE WHEN excluded.usdMicros IS NULL THEN usdMicros ELSE MAX(COALESCE(usdMicros,0),excluded.usdMicros) END,
        epoch=excluded.epoch,settled=MAX(settled,excluded.settled) WHERE settled=0`
          )
          .run(j.id, j.turn, tokens, amount, epoch, final ? 1 : 0);
        this.db
          .query('UPDATE board_run_meter_workers SET epoch=?,checked=? WHERE worker=?')
          .run(epoch, Date.now(), j.id);
      })
      .immediate();
  }
  visible(worker: string, turn: string) {
    return this.db
      .query<{ tokens: number | null; usdMicros: number | null; basis: Basis | null; settled: number }, string[]>(
        `SELECT e.tokens,e.usdMicros,m.basis,e.settled
      FROM board_run_meter_workers m JOIN board_run_meter_readings e ON e.worker=m.worker WHERE m.worker=? AND e.turn=?`
      )
      .get(worker, turn);
  }
}
