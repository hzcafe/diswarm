import { matchesFields } from './validation.js';
import type { BoardService } from './board-service.js';
import type { RunSteerTarget } from './board-browser.js';
import type { Store } from './store.js';
import type { Binding } from './types.js';

export type SteerOutcome = 'Accepted' | 'Unconfirmed' | 'Rejected';
type Receipt = {
  id: string;
  run: string;
  worker: string;
  actor: string;
  thread: string;
  turn: string;
  digest: string;
  outcome: SteerOutcome;
  task: string;
  post: string;
  boundary: string;
  origin: string;
  originTask: string;
  originBoundary: string;
  role: string;
};

export interface SteerRequest { id: string; interaction: string; member: string; digest: string; target: RunSteerTarget }
const missingReceipt = (): never => { throw new Error('This steer has no receipt.'); };

export class RunSteerHistory {
  constructor(
    private readonly store: Store,
    private readonly board: BoardService
  ) {
    store.db.exec(`CREATE TABLE IF NOT EXISTS board_run_steers(
      id TEXT PRIMARY KEY,forum TEXT NOT NULL,interaction TEXT NOT NULL,run TEXT NOT NULL,worker TEXT NOT NULL,actor TEXT NOT NULL,
      thread TEXT NOT NULL,turn TEXT NOT NULL,digest TEXT NOT NULL,outcome TEXT NOT NULL,role TEXT NOT NULL,
      task TEXT NOT NULL,post TEXT NOT NULL,boundary TEXT NOT NULL,published TEXT,nextAttempt INTEGER NOT NULL,
      UNIQUE(forum,interaction));
      CREATE INDEX IF NOT EXISTS board_run_steer_publication ON board_run_steers(forum,nextAttempt) WHERE outcome IS NOT published;`);
  }
  prior(id: string, target: RunSteerTarget, member: string, digest: string): SteerOutcome | undefined {
    const row = this.store.db
      .query<Receipt, string[]>('SELECT * FROM board_run_steers WHERE forum=? AND id=?')
      .get(this.board.tasks.forum, id);
    if (!row) return undefined;
    const { run, worker, thread, turn } = target;
    if (!matchesFields(row, { run, worker, thread, turn, actor: member, digest }))
      {throw new Error('This form already submitted a different steer.');}
    return row.outcome;
  }
  // One transaction writes the run receipt and the daemon correlation.
  reserve(
    request: SteerRequest,
    checkTarget: () => { binding: Binding; post: string; boundary: string }
  ) {
    const { id, interaction, member, digest, target } = request;
    return this.store.db
      .transaction(() => {
        const prior = this.prior(id, target, member, digest);
        if (prior) return { outcome: prior } as const;
        if (
          this.store.db
            .query('SELECT 1 FROM board_run_steers WHERE forum=? AND interaction=?')
            .get(this.board.tasks.forum, interaction)
        )
          {throw new Error('This Discord interaction already submitted a different steer.');}
        const { binding, post, boundary } = checkTarget();
        this.store.db
          .query(
            `INSERT INTO board_run_steers(id,forum,interaction,run,worker,actor,thread,turn,digest,role,task,post,boundary,outcome,nextAttempt)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'Unconfirmed',?)`
          )
          .run(
            id,
            this.board.tasks.forum,
            interaction,
            target.run,
            target.worker,
            member,
            target.thread,
            target.turn,
            digest,
            target.role,
            target.task,
            post,
            boundary,
            Date.now() + 5000
          );
        if (!this.store.beginSteer(id, binding, target.turn, { runSteer: true }))
          {throw new Error('This steer already has a daemon correlation.');}
        return { binding } as const;
      })
      .immediate();
  }
  finish(id: string, rejected: boolean): SteerOutcome {
    return this.store.db
      .transaction(() => {
        if (rejected) {
          this.store.db
            .query("UPDATE board_run_steers SET outcome='Rejected' WHERE id=? AND outcome='Unconfirmed'")
            .run(id);
          this.store.rejectSteer(id);
        }
        return this.store.db
          .query<
            { outcome: SteerOutcome },
            string[]
          >('UPDATE board_run_steers SET nextAttempt=0 WHERE id=? RETURNING outcome')
          .get(id)?.outcome ?? missingReceipt();
      })
      .immediate();
  }
  nextPublication() {
    return this.store.db
      .query<
        { due: number | null },
        string[]
      >('SELECT MIN(nextAttempt) AS due FROM board_run_steers WHERE forum=? AND outcome IS NOT published')
      .get(this.board.tasks.forum)?.due ?? null;
  }
  async publish(allowed: (member: string) => boolean, closed: () => boolean) {
    const rows = this.store.db
      .query<Receipt, [string, number]>(
        `SELECT s.*,r.channel AS origin,r.task AS originTask,r.boundary AS originBoundary FROM board_run_steers s
      JOIN board_runs r ON s.run=r.id AND r.forum=s.forum WHERE s.forum=? AND s.outcome IS NOT s.published AND s.nextAttempt<=?
      ORDER BY s.nextAttempt,s.rowid LIMIT 20`
      )
      .all(this.board.tasks.forum, Date.now());
    for (const row of rows) {
      if (closed()) return;
      const guard = async <T>(work: () => T) => {
        if (
          !allowed(row.actor) ||
          !(await this.board.postAccess(row.actor, row.origin, 'write')) ||
          !(await this.board.postAccess(row.actor, row.post, 'write'))
        )
          {throw new Error('The steering receipt audience is unavailable.');}
        if (
          closed() ||
          !allowed(row.actor) ||
          !this.board.boundTask(row.originTask, row.origin, row.originBoundary) ||
          !this.board.boundTask(row.task, row.post, row.boundary)
        )
          {throw new Error('The steering receipt post changed.');}
        return work();
      };
      try {
        const text = 'Run ' + row.run + ' · ' + row.role + ' ' + row.worker + ' · Steer active turn · ' + row.outcome;
        await this.board.postLocal({ actor: 'discord:' + row.actor, request: 'run-audit-' + row.id + '-' + row.outcome, id: row.task, text, options: {
          withAccess: guard,
          audit: { member: row.actor, recordAfter: row.boundary }
        } });
        this.store.db.query('UPDATE board_run_steers SET published=? WHERE id=?').run(row.outcome, row.id);
      } catch (error) {
        if (closed()) return;
        this.store.db
          .query('UPDATE board_run_steers SET nextAttempt=? WHERE id=? AND outcome=?')
          .run(Date.now() + 30000, row.id, row.outcome);
        console.error('Run steering receipt', row.id, error instanceof Error ? error.message : String(error));
      }
    }
  }
}
