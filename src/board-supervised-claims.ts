import type { Database } from 'bun:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type { Task, ReviewCandidate } from './board.js';

export function hasNativeWorkers(db: Database) {
  return Boolean(db.query("SELECT 1 FROM pragma_table_info('board_workers') WHERE name='ticket'").get());
}

export function reservedWorker(db: Database, forum: string, ticket: string, task: string) {
  if (!hasNativeWorkers(db)) return;
  return db
    .query<
      { id: string; epoch: number; request: string },
      [string, string, string]
    >("SELECT id,epoch,request FROM board_workers WHERE forum=? AND ticket=? AND task=? AND stage='admitting'")
    .get(forum, ticket, task);
}

export function workerLauncher(db: Database, forum: string, ticket: string, actor: string, task: Task) {
  if (!actor.startsWith('swarm:') || !hasNativeWorkers(db)) return;
  return db
    .query<{ actor: string }, [string, string, string, string, string | null, string | null]>(
      `SELECT actor FROM board_workers WHERE forum=? AND ticket=? AND id=? AND task=?
    AND channel=? AND json_extract(spec,'$.id')=id AND json_extract(spec,'$.discussion.recordAfter')=?`
    )
    .get(forum, ticket, actor.slice(6), task.id, task.channel, task.recordAfter ?? null)?.actor;
}

export function acceptWorkerCandidate(
  db: Database,
  forum: string,
  ticket: string,
  actor: string,
  request: string,
  task: Task,
  entry: number,
  files: Array<{ artifact: { hash: string } }>
) {
  if (!actor.startsWith('swarm:')) return;
  const id = actor.slice(6);
  if (!workerLauncher(db, forum, ticket, actor, task)) throw new Error('Worker reply is outside its launch post.');
  if (request !== id + '-candidate') return;
  const job = db
    .query<
      { spec: string; stage: string },
      string[]
    >("SELECT spec,stage FROM board_workers WHERE forum=? AND ticket=? AND id=? AND stage IN ('sent','external')")
    .get(forum, ticket, id);
  if (!job || task.holder !== actor || files.length !== 1)
    {throw new Error('The candidate does not belong to the active implementer.');}
  if (
    job.stage === 'external' &&
    !db
      .query(
        `SELECT 1 FROM board_run_guests g JOIN board_run_invites i ON i.id=g.invitation
    JOIN board_runs r ON r.id=i.run WHERE g.worker=? AND g.hash=? AND i.accepted=1 AND i.revoked=0 AND g.heartbeat>?
      AND r.phase='active' AND r.deadline>?`
      )
      .get(id, files[0]!.artifact.hash, Date.now(), Date.now())
  )
    {throw new Error('The enrolled implementer no longer has this candidate or invitation.');}
  const spec = JSON.parse(job.spec);
  const hash = files[0]!.artifact.hash;
  const candidate = {
    entry,
    hash,
    revision: spec.revision,
    ...(spec.checkoutRevision && spec.checkoutRevision !== spec.revision ? { base: spec.checkoutRevision } : {})
  };
  if (
    !db
      .query(
        'UPDATE board_worker_reviews SET candidate=?,hash=? WHERE implementer=? AND reviewer IS NULL AND candidate IS NULL'
      )
      .run(JSON.stringify(candidate), hash, id).changes
  )
    {throw new Error('The worker already has an accepted candidate or reviewer.');}
}

export function verifiedReview(
  db: Database,
  forum: string,
  ticket: string,
  actor: string,
  task: Task,
  review: ReviewCandidate
) {
  if (!workerLauncher(db, forum, ticket, actor, task) || task.holder !== actor)
    {throw new Error('The review has no matching worker claim.');}
  const job = db
    .query<
      { candidate: string },
      [string, string, string, number]
    >("SELECT json_extract(spec,'$.candidate') AS candidate FROM board_workers WHERE forum=? AND ticket=? AND id=? AND epoch=?")
    .get(forum, ticket, actor.slice(6), task.epoch);
  if (!job?.candidate || !isDeepStrictEqual(JSON.parse(job.candidate), review))
    {throw new Error('The result has a different candidate from its reviewer checkout.');}
  if (task.review && isDeepStrictEqual(task.review, review)) return review;
  const pair = db
    .query<{ candidate: string; author: string; digest: string }, [string, string, string, number, string]>(
      `SELECT p.candidate,r.actor AS author,p.hash AS digest
    FROM board_worker_reviews p JOIN board_managed_replies e ON e.forum=? AND e.ticket=? AND e.id=? AND e.entry=?
    JOIN board_managed_requests r ON r.forum=e.forum AND r.ticket=e.ticket AND r.event=e.event
    WHERE p.reviewer=? AND p.implementer!=p.reviewer AND r.actor='swarm:'||p.implementer AND r.request=p.implementer||'-candidate'
    AND json_extract(r.command,'$.files[0].artifact.hash')=p.hash`
    )
    .get(forum, ticket, task.id, review.entry, actor.slice(6));
  if (!pair?.candidate || pair.digest !== review.hash || !isDeepStrictEqual(JSON.parse(pair.candidate), review))
    {throw new Error('The result has no independent reviewer for the accepted patch.');}
  return review;
}
