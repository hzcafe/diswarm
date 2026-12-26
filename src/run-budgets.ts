import type { Database } from 'bun:sqlite';
export { codexMeter } from './codex.js';
import { attributes, count, dollarsSpent, groupTokens, turnHistory, UnmeteredRun, type Basis, type RunLimits, type SessionUsage, type VisibleReading, type WorkerMeter } from './run-budget-values.js';
export { budgetUsage, runLimits, UnmeteredRun, usd, type RunLimits, type SessionUsage, type WorkerMeter } from './run-budget-values.js';

type LimitsRow = { tokens: number | null; usdMicros: number | null };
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
interface Sample { worker: string; turn: string; m: Prepared; epoch: string; final: boolean; recover: boolean; limits: LimitsRow }
type Measured = { tokens: number | null; amount: number | null };

const sampleDue = (m: Prepared, final: boolean, recover: boolean) =>
  final || recover || (m.basis !== null && Date.now() - m.checked >= 5000);
const staleTokens = (sample: Sample, reading: Reading | null) =>
  sample.limits.tokens !== null && (reading?.tokens == null || reading.epoch !== sample.epoch);

export class RunBudgets {
  private readonly instance = crypto.randomUUID();
  private readonly meterOf: (thread: string) => WorkerMeter;
  private epochOf(thread: string) {
    return this.instance + ':' + this.meterOf(thread).epoch;
  }
  /** `meter` is one provider's meter, or chooses the meter of the provider that runs a worker session. */
  constructor(
    private readonly db: Database,
    meter: WorkerMeter | ((thread: string) => WorkerMeter),
    private readonly forum: string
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
      {throw new Error('Choose a positive run budget.');}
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
    try { return await read(this.meterOf(thread)); }
    catch (error) {
      if (error instanceof UnmeteredRun) throw error;
      throw new UnmeteredRun(unavailable);
    } finally { this.checkConnection(thread, epoch); }
  }
  private history(thread: string) {
    return this.readMeter(thread, 'The provider could not verify this worker’s turn history for metering.', async meter => {
      return turnHistory(await meter.turns(thread));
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
    let basis: Basis | null = null;
      let baseline = 0;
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
    if (typeof thread !== 'string' || typeof turn !== 'string' || !turn || !count(value)) return undefined;
    const worker = this.db
      .query<{ worker: string; run: string }, string[]>(
        `SELECT m.worker,m.run FROM board_run_meter_workers m
      JOIN board_workers w ON w.id=m.worker AND w.thread=m.thread WHERE w.forum=? AND m.thread=? AND
      (w.turn=? OR (w.turn IS NULL AND w.stage='sent'))`
      )
      .get(this.forum, thread, turn);
    if (!worker) return undefined;
    // An event can precede the dispatch acknowledgement, so the reading is stored under the event's own turn ID.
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
    `).get(run) ?? { tokens: 0, usdMicros: 0 };
  }
  reached(run: string) {
    const limits = this.limits(run);
    if (!limits) return undefined;
    const spent = this.spent(run);
    if (limits.tokens !== null && spent.tokens >= limits.tokens) return 'Run reached its observed token budget.';
    if (limits.usdMicros !== null && spent.usdMicros >= limits.usdMicros) return 'Run reached its observed USD budget.';
    return undefined;
  }
  usdLeft(run: string): number | undefined {
    const budget = this.limits(run)?.usdMicros;
    return budget == null ? undefined : Math.max(0, budget - this.spent(run).usdMicros);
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
  private sampleFor(j: Worker, final: boolean): { sample: Sample; previous: Reading | null } | undefined {
    const m = this.prepared(j.id);
    if (!m || !j.thread || !j.turn) return undefined;
    if (m.thread !== j.thread) throw new UnmeteredRun('Worker usage belongs to another session.');
    const epoch = this.epochOf(m.thread);
    const previous = this.reading(j.id, j.turn);
    if (previous?.settled) return undefined;
    const recover = m.epoch !== epoch;
    if (!sampleDue(m, final, recover)) return undefined;
    const limits = this.limits(m.run);
    if (!limits) throw new UnmeteredRun('The run budget is unavailable.');
    return { sample: { worker: j.id, turn: j.turn, m, epoch, final, recover, limits }, previous };
  }
  private async attribute(sample: Sample, exclusive: boolean) {
    const history = await this.history(sample.m.thread);
    if (!attributes(history, { id: sample.worker, turn: sample.turn }, exclusive))
      {throw new UnmeteredRun('The provider could not attribute the worker session meter to this run’s turn.');}
  }
  private async measure(sample: Sample, previous: Reading | null): Promise<Measured> {
    const { m } = sample;
    if (!m.basis && !staleTokens(sample, previous)) {
      if (sample.final || sample.recover) await this.attribute(sample, false);
      return { tokens: null, amount: null };
    }
    await this.attribute(sample, true);
    const usage: SessionUsage | undefined = await this.price(m.thread);
    await this.attribute(sample, true);
    return { amount: m.basis ? dollarsSpent(m.basis, m.baseline, usage) : null, tokens: groupTokens(usage) };
  }
  private async takeSample(j: Worker, final: boolean) {
    const due = this.sampleFor(j, final);
    if (!due) return;
    const { sample } = due;
    const { tokens, amount } = await this.measure(sample, due.previous);
    this.checkConnection(sample.m.thread, sample.epoch);
    const latest = this.reading(sample.worker, sample.turn);
    if (latest?.settled) return;
    if (tokens === null && (final || sample.recover) && staleTokens(sample, latest))
      {throw new UnmeteredRun('The provider could not confirm token usage for the owned turn. Further budgeted work stopped.');}
    this.db
      .transaction(() => {
        this.db
          .query(
            `INSERT INTO board_run_meter_readings(worker,turn,tokens,usdMicros,epoch,settled) VALUES(?,?,?,?,?,?)
        ON CONFLICT(worker,turn) DO UPDATE SET tokens=CASE WHEN excluded.tokens IS NULL THEN tokens ELSE MAX(COALESCE(tokens,0),excluded.tokens) END,
        usdMicros=CASE WHEN excluded.usdMicros IS NULL THEN usdMicros ELSE MAX(COALESCE(usdMicros,0),excluded.usdMicros) END,
        epoch=excluded.epoch,settled=MAX(settled,excluded.settled) WHERE settled=0`
          )
          .run(sample.worker, sample.turn, tokens, amount, sample.epoch, final ? 1 : 0);
        this.db
          .query('UPDATE board_run_meter_workers SET epoch=?,checked=? WHERE worker=?')
          .run(sample.epoch, Date.now(), sample.worker);
      })
      .immediate();
  }
  visible(worker: string, turn: string): VisibleReading {
    return this.db
      .query<NonNullable<VisibleReading>, string[]>(
        `SELECT e.tokens,e.usdMicros,m.basis,e.settled
      FROM board_run_meter_workers m JOIN board_run_meter_readings e ON e.worker=m.worker WHERE m.worker=? AND e.turn=?`
      )
      .get(worker, turn);
  }
}
