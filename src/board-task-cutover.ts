import { hasTable } from './sqlite-columns.js';
import { isDeepStrictEqual } from 'node:util';
import { matchesStage, transferred, parkWriter, transferWriter, writerHandoff } from './board-writer-park.js';
import { Database } from 'bun:sqlite';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { registryPath } from './install.js';
import { copyRegular, snapshotLiveRegistry } from './board-backup.js';
import { discussionPlan } from './board-task-discussion.js';
import { readSignedTaskStage, sourceState, stageSigningKey, verifyTaskStage, type StageReport } from './board-task-stage.js';

function capacity(db: Database, forum: string) {
  const count = (sql: string) => db.query<{ n: number }, [string]>(sql).get(forum)!.n;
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

async function evaluateCutover(
  stateDir: string,
  forum: string,
  stage: string,
  mode: Cutover
) {
  if (mode.kind === 'park' && (!Number.isSafeInteger(mode.generation) || mode.generation < 0))
    throw new Error('Supply the generation displayed by cutover-check.');
  const scratch = await mkdtemp(join(tmpdir(), 'discordex-cutover-'));
  try {
    snapshotLiveRegistry(stateDir, scratch);
    using snapshot = new Database(registryPath(scratch), { readonly: true, strict: true });
    const signingKey = requiredKey(snapshot, forum);
    const { report: manifest } = await readSignedTaskStage(stage, forum, signingKey);
    const initial = inspectSource(snapshot, forum, manifest);
    let verified = false;
    if (initial.plan) {
      const checked = await verifyTaskStage(stage, scratch, snapshot, initial.source, initial.plan, signingKey);
      if (!isDeepStrictEqual(checked, manifest)) throw new Error('The parked manifest changed during verification.');
      verified = true;
    }

    // A new commit can land during native pagination or attachment read-back. Recheck every prerequisite
    // in a single fresh read transaction, including receipts and pending work outside the task journal.
    using live = new Database(registryPath(stateDir), {
      readonly: mode.kind === 'check',
      readwrite: mode.kind !== 'check',
      strict: true
    });
    live.exec('PRAGMA busy_timeout=5000');
    const compareAndPark = live.transaction(() => {
      const now = inspectSource(live, forum, manifest);
      const blockers = [...now.blockers];
      let handoff = writerHandoff(live, forum);
      if (transferred(handoff)) blockers.push('writer-transferred');
      if (
        requiredKey(live, forum) !== signingKey ||
        now.plan?.fingerprint !== initial.plan?.fingerprint ||
        now.state.admissionRevision !== initial.state.admissionRevision
      )
        blockers.push('source-changed-during-check');
      if (!verified && !blockers.length) blockers.push('repeat-native-verification');
      const ready = verified && !blockers.length;
      let parked = false;
      if (mode.kind === 'transfer') {
        if (!ready || !matchesStage(handoff, manifest))
          throw new Error('Task writer activation refused: ' + (blockers.join(', ') || 'checkpoint changed'));
        handoff = transferWriter(live, forum, mode.ticket, mode.directory);
      } else if (mode.kind === 'park' && verified) {
        const receipt = parkWriter(live, forum, mode.generation, manifest, ready);
        if (receipt) {
          handoff = receipt;
          parked = true;
        }
      }
      return {
        ready,
        parked,
        forum,
        blockers,
        ...now.state,
        generation: handoff?.generation ?? 0,
        handoff: handoff ?? null,
        nativeVerified: verified,
        sourceCursor: now.source?.cursor ?? null,
        sourceDigest: now.source?.sourceDigest ?? null,
        nativeHistory: verified ? manifest.nativeHistory : null,
        verifiedCopies: verified ? manifest.discussion.copies.length : 0,
        unresolved: now.unresolved ?? []
      };
    });
    // WAL readers can overlap ordinary session writes. If one commits before our read
    // transaction upgrades for the park, SQLite invalidates that snapshot. Read again.
    for (let attempt = 0; ; attempt++) {
      try {
        return mode.kind === 'transfer' ? compareAndPark.immediate() : compareAndPark.deferred();
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (mode.kind !== 'park' || (code !== 'SQLITE_BUSY' && code !== 'SQLITE_BUSY_SNAPSHOT')) throw error;
        if (attempt === 2)
          throw new Error('The registry changed while parking. Retry the same stage and generation.');
        await Bun.sleep(10 * (attempt + 1));
      }
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export async function activateTaskWriter(state: string, forum: string, stage: string, ticket: string) {
  using registry = new Database(registryPath(state), { readonly: true, strict: true });
  const parent = join(state, 'board', 'task-writers', forum);
  let candidate: string | undefined;
  try {
    const current = writerHandoff(registry, forum);
    if (current?.ticket === ticket && current.state === 'native') return current;
    if (current?.ticket !== ticket || current.state !== 'parked')
      throw new Error('Supply the current parked writer ticket.');
    const key = requiredKey(registry, forum, 'Missing task stage signing key.');
    const { report } = await readSignedTaskStage(stage, forum, key);
    if (!matchesStage(current, report))
      throw new Error('The signed stage does not identify the parked checkpoint.');
    await mkdir(parent, { recursive: true, mode: 0o700 });
    candidate = await mkdtemp(join(parent, 'writer-'));
    const anchor = join(candidate, 'stage');
    await mkdir(anchor, { mode: 0o700 });
    for (const file of ['manifest.json', 'publication.json', 'upstream'])
      await copyRegular(join(stage, file), join(anchor, file));
    await copyRegular(join(anchor, 'upstream'), join(candidate, 'upstream'));
    try {
      const result = await evaluateCutover(state, forum, anchor, { kind: 'transfer', ticket, directory: basename(candidate) });
      return result.handoff!;
    } catch (error) {
      const raced = writerHandoff(registry, forum);
      if (raced?.ticket === ticket && raced.state === 'native') return raced;
      throw error;
    }
  } finally {
    if (candidate && writerHandoff(registry, forum)?.directory !== basename(candidate))
      await rm(candidate, { recursive: true, force: true });
  }
}
