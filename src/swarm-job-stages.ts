import type { Store } from './store.js';
import type { Job, WorkerSession } from './swarm-job.js';

/**
 * The stages of a worker job and where each may go. A job is admitted, reserves its task, then
 * either waits for an enrolled external agent or starts a managed session, binds it and sends the
 * turn. One failed dispatch returns `sent` to `bound` for a single retry. `ended` is final and
 * reachable from every stage. `test/harness-parity.test.ts` checks every stage write in this file
 * against the table.
 */
export const jobStages = {
  admitting: ['reserved', 'ended'],
  reserved: ['starting', 'external', 'ended'],
  starting: ['bound', 'ended'],
  bound: ['sent', 'ended'],
  sent: ['bound', 'ended'],
  external: ['ended'],
  ended: [],
} as const satisfies Record<WorkerSession['stage'], ReadonlyArray<WorkerSession['stage']>>;

type Db = Store['db'];

/** The columns every new job row shares, in insertion order. */
export type JobRow = readonly [id: string, request: string, forum: string, task: string, actor: string, channel: string, spec: string, deadline: number];

export function insertAdmitting(db: Db, row: JobRow, epoch: number, ticket: string): void {
  db.query(`INSERT INTO board_workers(id,request,forum,task,actor,channel,spec,deadline,epoch,ticket,renewAt,stage)
    VALUES(?,?,?,?,?,?,?,?,?,?,0,'admitting')`).run(...row, epoch, ticket);
}

export function insertReserved(db: Db, row: JobRow, epoch: number, renewAt: number): void {
  db.query(`INSERT INTO board_workers(id,request,forum,task,actor,channel,spec,deadline,epoch,renewAt,stage)
    VALUES(?,?,?,?,?,?,?,?,?,?,'reserved')`).run(...row, epoch, renewAt);
}

export const stageWrites = {
  ended: (db: Db, id: string) => db.query("UPDATE board_workers SET stage='ended' WHERE id=?").run(id),
  claimed: (db: Db, id: string, renewAt: number) =>
    db.query("UPDATE board_workers SET stage='reserved',renewAt=? WHERE id=? AND stage='admitting'").run(renewAt, id),
  external: (db: Db, id: string, spec: string) =>
    db.query("UPDATE board_workers SET stage='external',spec=? WHERE id=? AND stage='reserved'").run(spec, id),
  starting: (db: Db, id: string, spec: string) => db.query("UPDATE board_workers SET stage='starting', spec=? WHERE id=?").run(spec, id),
  bound: (db: Db, id: string, thread: string) => db.query("UPDATE board_workers SET stage='bound',thread=? WHERE id=?").run(thread, id),
  sent: (db: Db, id: string) => db.query("UPDATE board_workers SET stage='sent' WHERE id=?").run(id),
  retryDispatch: (db: Db, id: string) => db.query("UPDATE board_workers SET stage='bound',retriedDispatch=1 WHERE id=?").run(id),
};

export function currentStage(db: Db, id: string): Job['stage'] | undefined {
  return db.query<Pick<Job, 'stage'>, [string]>('SELECT stage FROM board_workers WHERE id=?').get(id)?.stage;
}
