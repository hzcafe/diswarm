import type { Database } from 'bun:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type { Task, ReviewCandidate } from './board.js';

export type WorkerScope = { db: Database; forum: string; ticket: string };

export type WorkerCandidate = {
  actor: string;
  request: string;
  task: Task;
  entry: number;
  files: Array<{ artifact: { hash: string } }>;
};

type CandidateSpec = { revision?: unknown; checkoutRevision?: unknown };

export function hasNativeWorkers(db: Database) {
  return Boolean(db.query("SELECT 1 FROM pragma_table_info('board_workers') WHERE name='ticket'").get());
}

export function reservedWorker(scope: WorkerScope, task: string) {
  if (!hasNativeWorkers(scope.db)) return undefined;
  return scope.db
    .query<
      { id: string; epoch: number; request: string },
      [string, string, string]
    >("SELECT id,epoch,request FROM board_workers WHERE forum=? AND ticket=? AND task=? AND stage='admitting'")
    .get(scope.forum, scope.ticket, task);
}

export function workerLauncher(scope: WorkerScope, actor: string, task: Task) {
  if (!actor.startsWith('swarm:') || !hasNativeWorkers(scope.db)) return undefined;
  return scope.db
    .query<{ actor: string }, [string, string, string, string, string | null, string | null]>(
      `SELECT actor FROM board_workers WHERE forum=? AND ticket=? AND id=? AND task=?
    AND channel=? AND json_extract(spec,'$.id')=id AND json_extract(spec,'$.discussion.recordAfter')=?`
    )
    .get(scope.forum, scope.ticket, actor.slice(6), task.id, task.channel, task.recordAfter ?? null)?.actor;
}

function soleCandidateHash(files: WorkerCandidate['files']) {
  const [file] = files;
  if (!file || files.length !== 1) throw new Error('The candidate does not belong to the active implementer.');
  return file.artifact.hash;
}

function hasLiveGuest(db: Database, id: string, hash: string) {
  return Boolean(
    db
      .query(
        `SELECT 1 FROM board_run_guests g JOIN board_run_invites i ON i.id=g.invitation
    JOIN board_runs r ON r.id=i.run WHERE g.worker=? AND g.hash=? AND i.accepted=1 AND i.revoked=0 AND g.heartbeat>?
      AND r.phase='active' AND r.deadline>?`
      )
      .get(id, hash, Date.now(), Date.now())
  );
}

function parseCandidateSpec(text: string): CandidateSpec {
  const parsed: unknown = JSON.parse(text);
  return typeof parsed === 'object' && parsed !== null ? parsed : {};
}

function candidateRecord(spec: CandidateSpec, entry: number, hash: string) {
  return {
    entry,
    hash,
    revision: spec.revision,
    ...(spec.checkoutRevision && spec.checkoutRevision !== spec.revision ? { base: spec.checkoutRevision } : {})
  };
}

export function acceptWorkerCandidate(scope: WorkerScope, candidate: WorkerCandidate) {
  const { db, forum, ticket } = scope;
  const { actor, request, task, entry, files } = candidate;
  if (!actor.startsWith('swarm:')) return;
  const id = actor.slice(6);
  if (!workerLauncher(scope, actor, task)) throw new Error('Worker reply is outside its launch post.');
  if (request !== id + '-candidate') return;
  const job = db
    .query<
      { spec: string; stage: string },
      string[]
    >("SELECT spec,stage FROM board_workers WHERE forum=? AND ticket=? AND id=? AND stage IN ('sent','external')")
    .get(forum, ticket, id);
  if (!job || task.holder !== actor) throw new Error('The candidate does not belong to the active implementer.');
  const hash = soleCandidateHash(files);
  if (job.stage === 'external' && !hasLiveGuest(db, id, hash))
    {throw new Error('The enrolled implementer no longer has this candidate or invitation.');}
  const record = candidateRecord(parseCandidateSpec(job.spec), entry, hash);
  if (
    !db
      .query(
        'UPDATE board_worker_reviews SET candidate=?,hash=? WHERE implementer=? AND reviewer IS NULL AND candidate IS NULL'
      )
      .run(JSON.stringify(record), hash, id).changes
  )
    {throw new Error('The worker already has an accepted candidate or reviewer.');}
}

function sameCandidate(text: string | undefined | null, review: ReviewCandidate) {
  return Boolean(text) && isDeepStrictEqual(JSON.parse(text ?? ''), review);
}

function hasIndependentReviewer(scope: WorkerScope, actor: string, task: Task, review: ReviewCandidate) {
  const pair = scope.db
    .query<{ candidate: string; author: string; digest: string }, [string, string, string, number, string]>(
      `SELECT p.candidate,r.actor AS author,p.hash AS digest
    FROM board_worker_reviews p JOIN board_managed_replies e ON e.forum=? AND e.ticket=? AND e.id=? AND e.entry=?
    JOIN board_managed_requests r ON r.forum=e.forum AND r.ticket=e.ticket AND r.event=e.event
    WHERE p.reviewer=? AND p.implementer!=p.reviewer AND r.actor='swarm:'||p.implementer AND r.request=p.implementer||'-candidate'
    AND json_extract(r.command,'$.files[0].artifact.hash')=p.hash`
    )
    .get(scope.forum, scope.ticket, task.id, review.entry, actor.slice(6));
  return pair?.digest === review.hash && sameCandidate(pair.candidate, review);
}

export function verifiedReview(scope: WorkerScope, actor: string, task: Task, review: ReviewCandidate) {
  if (!workerLauncher(scope, actor, task) || task.holder !== actor)
    {throw new Error('The review has no matching worker claim.');}
  const job = scope.db
    .query<
      { candidate: string },
      [string, string, string, number]
    >("SELECT json_extract(spec,'$.candidate') AS candidate FROM board_workers WHERE forum=? AND ticket=? AND id=? AND epoch=?")
    .get(scope.forum, scope.ticket, actor.slice(6), task.epoch);
  if (!sameCandidate(job?.candidate, review))
    {throw new Error('The result has a different candidate from its reviewer checkout.');}
  if (task.review && isDeepStrictEqual(task.review, review)) return review;
  if (!hasIndependentReviewer(scope, actor, task, review))
    {throw new Error('The result has no independent reviewer for the accepted patch.');}
  return review;
}
