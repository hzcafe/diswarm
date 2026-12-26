import { temporaryDirectory } from './temporary-directory.js';
import { hasTable } from './sqlite-columns.js';
import { isDeepStrictEqual } from 'node:util';
import { matchesStage, transferred, parkWriter, transferWriter, writerHandoff, type Park } from './board-writer-park.js';
import { Database } from 'bun:sqlite';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { registryPath } from './install.js';
import { copyRegular, snapshotLiveRegistry } from './board-backup.js';
import { discussionPlan } from './board-task-discussion.js';
import { readSignedTaskStage, sourceState, stageSigningKey, verifyTaskStage, type StageReport } from './board-task-stage.js';

function capacity(db: Database, forum: string) {
  const count = (sql: string) => db.query<{ n: number }, [string]>(sql).get(forum)?.n ?? 0;
  const admission = db
    .query<{ value: string }, [string]>('SELECT value FROM meta WHERE key=?')
    .get('board-admission:' + forum);
  const { draining, revision } = admission ? JSON.parse(admission.value) : { draining: false, revision: 0 };
  const held = count("SELECT count(*) AS n FROM board_tasks WHERE forum=? AND json_extract(view,'$.state')='claimed'");
  const workers = hasTable(db, 'board_workers')
    ? count("SELECT count(*) AS n FROM board_workers WHERE forum=? AND stage!='ended'")
    : 0;
  const deliveries = count(
    "SELECT count(*) AS n FROM outbox WHERE json_extract(payload,'$.boardTask.forum')=? AND (pending=1 OR blocked=1 OR partial=1)"
  );
  const ingress = hasTable(db, 'board_pending_messages')
    ? count(`SELECT count(*) AS n FROM board_pending_messages p
    JOIN board_tasks t ON t.forum=p.forum AND json_extract(t.view,'$.channel')=p.channel
      AND json_extract(t.view,'$.recordAfter')=p.boundary WHERE p.forum=?`)
    : 0;
  return { draining: draining === true, admissionRevision: Number(revision), held, workers, deliveries, ingress };
}

function requiredKey(db: Database, forum: string, missing = 'The task forum has no stage signing key.') {
  const key = stageSigningKey(db, forum);
  if (!key) throw new Error(missing);
  return key;
}

function inspectSource(db: Database, forum: string, manifest: StageReport) {
  const state = capacity(db, forum);
  const blockers: string[] = [];
  if (!state.draining) blockers.push('admission-open');
  if (state.held) blockers.push('active-claims');
  if (state.workers) blockers.push('active-workers');
  if (state.deliveries) blockers.push('unsettled-deliveries');
  if (state.ingress) blockers.push('pending-ingress');
  if (state.held || state.workers) return { state, blockers };
  const source = sourceState(db, forum);
  if (source.sourceDigest !== manifest.sourceDigest) {
    blockers.push('source-changed');
    return { state, blockers, source };
  }
  const plan = discussionPlan(db, source, manifest.discussion);
  // Earlier revisions, tombstones and entries outside the current adoption intentionally stay in the bridge archive.
  const unresolved = plan.deferred.filter(
    (d) => !['deleted', 'superseded by edit', 'outside current recorded post'].includes(d.reason)
  );
  if (unresolved.length) blockers.push('unverified-discussion');
  return { state, blockers, source, plan, unresolved };
}

/** Check the running source and a private native read-back. Without a park generation the registry is opened read-only and the result describes a checkpoint. */
export function checkTaskCutover(stateDir: string, forum: string, stage: string, parkGeneration?: number) {
  return evaluateCutover(stateDir, forum, stage, parkGeneration === undefined ? { kind: 'check' } : { kind: 'park', generation: parkGeneration });
}

type Cutover = { kind: 'check' } | { kind: 'park'; generation: number } | { kind: 'transfer'; ticket: string; directory: string };

type Inspection = ReturnType<typeof inspectSource>;
type SignedStage = Awaited<ReturnType<typeof readSignedTaskStage>>['report'];

type LiveCheck = {
  live: Database;
  forum: string;
  manifest: SignedStage;
  signingKey: string;
  initial: Inspection;
  verified: boolean;
  mode: Cutover;
};

async function verifySnapshot(stateDir: string, forum: string, stage: string) {
  await using scratch = await temporaryDirectory(join(tmpdir(), 'discordex-cutover-'));
  snapshotLiveRegistry(stateDir, scratch.path);
  using snapshot = new Database(registryPath(scratch.path), { readonly: true, strict: true });
  const signingKey = requiredKey(snapshot, forum);
  const { report: manifest } = await readSignedTaskStage(stage, forum, signingKey);
  const initial = inspectSource(snapshot, forum, manifest);
  if (!initial.plan) return { signingKey, manifest, initial, verified: false };
  const checked = await verifyTaskStage(stage, { scratch: scratch.path, db: snapshot, source: initial.source, plan: initial.plan, signingKey });
  if (!isDeepStrictEqual(checked, manifest)) throw new Error('The parked manifest changed during verification.');
  return { signingKey, manifest, initial, verified: true };
}

function changedDuringCheck(check: LiveCheck, now: Inspection) {
  return (
    requiredKey(check.live, check.forum) !== check.signingKey ||
    now.plan?.fingerprint !== check.initial.plan?.fingerprint ||
    now.state.admissionRevision !== check.initial.state.admissionRevision
  );
}

function liveBlockers(check: LiveCheck, now: Inspection, handoff: Park | undefined) {
  const blockers = [...now.blockers];
  if (transferred(handoff)) blockers.push('writer-transferred');
  if (changedDuringCheck(check, now)) blockers.push('source-changed-during-check');
  if (!check.verified && !blockers.length) blockers.push('repeat-native-verification');
  return blockers;
}

function applyMode(check: LiveCheck, handoff: Park | undefined, blockers: string[]) {
  const { mode, live, forum, manifest, verified } = check;
  const ready = verified && !blockers.length;
  if (mode.kind === 'transfer') {
    if (!ready || !matchesStage(handoff, manifest))
      {throw new Error('Task writer activation refused: ' + (blockers.join(', ') || 'checkpoint changed'));}
    return { ready, parked: false, handoff: transferWriter(live, forum, { ticket: mode.ticket, directory: mode.directory }) };
  }
  const receipt = mode.kind === 'park' && verified ? parkWriter(live, forum, { expectedGeneration: mode.generation, stage: manifest, ready }) : undefined;
  return receipt ? { ready, parked: true, handoff: receipt } : { ready, parked: false, handoff };
}

function sourceFields(now: Inspection) {
  return { sourceCursor: now.source?.cursor ?? null, sourceDigest: now.source?.sourceDigest ?? null };
}

function verifiedFields({ verified, manifest }: LiveCheck) {
  return {
    nativeHistory: verified ? manifest.nativeHistory : null,
    verifiedCopies: verified ? manifest.discussion.copies.length : 0
  };
}

function compareAndPark(check: LiveCheck) {
  const now = inspectSource(check.live, check.forum, check.manifest);
  const current = writerHandoff(check.live, check.forum);
  const blockers = liveBlockers(check, now, current);
  const { ready, parked, handoff } = applyMode(check, current, blockers);
  return {
    ready,
    parked,
    forum: check.forum,
    blockers,
    ...now.state,
    generation: handoff?.generation ?? 0,
    handoff: handoff ?? null,
    nativeVerified: check.verified,
    ...sourceFields(now),
    ...verifiedFields(check),
    unresolved: now.unresolved ?? []
  };
}

function isBusy(error: unknown) {
  const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
  return code === 'SQLITE_BUSY' || code === 'SQLITE_BUSY_SNAPSHOT';
}

async function evaluateCutover(stateDir: string, forum: string, stage: string, mode: Cutover) {
  if (mode.kind === 'park' && (!Number.isSafeInteger(mode.generation) || mode.generation < 0))
    {throw new Error('Supply the generation displayed by cutover-check.');}
  const snapshot = await verifySnapshot(stateDir, forum, stage);

  // A new commit can land during native pagination or attachment read-back. Recheck every prerequisite
  // in a single fresh read transaction, including receipts and pending work outside the task journal.
  using live = new Database(registryPath(stateDir), {
    readonly: mode.kind === 'check',
    readwrite: mode.kind !== 'check',
    strict: true
  });
  live.exec('PRAGMA busy_timeout=5000');
  const check = live.transaction(() => compareAndPark({ ...snapshot, live, forum, mode }));
  // WAL readers can overlap ordinary session writes. If one commits before our read
  // transaction upgrades for the park, SQLite invalidates that snapshot. Read again.
  for (let attempt = 0; ; attempt++) {
    try {
      return mode.kind === 'transfer' ? check.immediate() : check.deferred();
    } catch (error) {
      if (mode.kind !== 'park' || !isBusy(error)) throw error;
      if (attempt === 2)
        {throw new Error('The registry changed while parking. Retry the same stage and generation.', { cause: error });}
      await Bun.sleep(10 * (attempt + 1));
    }
  }
}

const nativeFor = (park: Park | undefined, ticket: string) =>
  park?.ticket === ticket && park.state === 'native' ? park : undefined;

async function confirmParkedStage(registry: Database, forum: string, stage: string, current: Park) {
  const key = requiredKey(registry, forum, 'Missing task stage signing key.');
  const { report } = await readSignedTaskStage(stage, forum, key);
  if (!matchesStage(current, report))
    {throw new Error('The signed stage does not identify the parked checkpoint.');}
}

async function copyStage(stage: string, candidate: string) {
  const anchor = join(candidate, 'stage');
  await mkdir(anchor, { mode: 0o700 });
  for (const file of ['manifest.json', 'publication.json', 'upstream'])
    {await copyRegular(join(stage, file), join(anchor, file));}
  await copyRegular(join(anchor, 'upstream'), join(candidate, 'upstream'));
  return anchor;
}

type Activation = { registry: Database; state: string; forum: string; stage: string; ticket: string };

async function transferCandidate({ registry, state, forum, stage, ticket }: Activation, candidate: string) {
  const anchor = await copyStage(stage, candidate);
  try {
    const result = await evaluateCutover(state, forum, anchor, { kind: 'transfer', ticket, directory: basename(candidate) });
    if (!result.handoff) throw new Error('The task writer transfer recorded no handoff.');
    return result.handoff;
  } catch (error) {
    const raced = nativeFor(writerHandoff(registry, forum), ticket);
    if (raced) return raced;
    throw error;
  }
}

export async function activateTaskWriter(state: string, forum: string, stage: string, ticket: string) {
  using registry = new Database(registryPath(state), { readonly: true, strict: true });
  const current = writerHandoff(registry, forum);
  const done = nativeFor(current, ticket);
  if (done) return done;
  if (current?.ticket !== ticket || current.state !== 'parked')
    {throw new Error('Supply the current parked writer ticket.');}
  await confirmParkedStage(registry, forum, stage, current);
  const parent = join(state, 'board', 'task-writers', forum);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const candidate = await mkdtemp(join(parent, 'writer-'));
  try {
    return await transferCandidate({ registry, state, forum, stage, ticket }, candidate);
  } finally {
    if (writerHandoff(registry, forum)?.directory !== basename(candidate))
      {await rm(candidate, { recursive: true, force: true });}
  }
}
