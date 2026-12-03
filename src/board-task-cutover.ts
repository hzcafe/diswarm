import { isDeepStrictEqual } from 'node:util';
import { parkWriter, transferWriter, writerHandoff } from './board-writer-park.js';
import { Database } from 'bun:sqlite';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { registryPath } from './install.js';
import { copyRegular, snapshotLiveRegistry } from './board-backup.js';
import { discussionPlan } from './board-task-discussion.js';
import { readSignedTaskStage, sourceState, verifyTaskStage, type StageReport } from './board-task-stage.js';

function capacity(db: Database, forum: string) {
  const exists = (table: string) => db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
  const count = (sql: string) => db.query<{ n: number }, [string]>(sql).get(forum)!.n;
  const admission = db
    .query<{ value: string }, [string]>('SELECT value FROM meta WHERE key=?')
    .get('board-admission:' + forum);
  const { draining, revision } = admission ? JSON.parse(admission.value) : { draining: false, revision: 0 };
  const held = count("SELECT count(*) AS n FROM board_tasks WHERE forum=? AND json_extract(view,'$.state')='claimed'");
  const workers = exists('board_workers')
    ? count("SELECT count(*) AS n FROM board_workers WHERE forum=? AND stage!='ended'")
    : 0;
  const deliveries = count(
    "SELECT count(*) AS n FROM outbox WHERE json_extract(payload,'$.boardTask.forum')=? AND (pending=1 OR blocked=1 OR partial=1)"
  );
  const ingress = exists('board_pending_messages')
    ? count(`SELECT count(*) AS n FROM board_pending_messages p
    JOIN board_tasks t ON t.forum=p.forum AND json_extract(t.view,'$.channel')=p.channel
      AND json_extract(t.view,'$.recordAfter')=p.boundary WHERE p.forum=?`)
    : 0;
  return { draining: draining === true, admissionRevision: Number(revision), held, workers, deliveries, ingress };
}

function inspectSource(db: Database, forum: string, manifest: StageReport) {
  const state = capacity(db, forum);
  const blockers: string[] = [];
  if (!state.draining) blockers.push('admission-open');
  if (state.held) blockers.push('active-claims');
  if (state.workers) blockers.push('active-workers');
  if (state.deliveries) blockers.push('unsettled-deliveries');
  if (state.ingress) blockers.push('pending-ingress');
  const secret = db
    .query<{ value: string }, [string]>('SELECT value FROM meta WHERE key=?')
    .get('board-secret:' + forum)?.value;
  if (!secret) throw new Error('The task forum has no stage signing key.');
  if (state.held || state.workers) return { state, blockers, secret };
  const source = sourceState(db, forum);
  if (source.sourceDigest !== manifest.sourceDigest) {
    blockers.push('source-changed');
    return { state, blockers, secret, source };
  }
  const plan = discussionPlan(db, source, manifest.discussion);
  // Earlier revisions, tombstones and entries outside the current adoption intentionally stay in the bridge archive.
  const unresolved = plan.deferred.filter(
    (d) => !['deleted', 'superseded by edit', 'outside current recorded post'].includes(d.reason)
  );
  if (unresolved.length) blockers.push('unverified-discussion');
  return { state, blockers, secret, source, plan, unresolved };
}

/** Check the running source and a private native read-back. The result describes a checkpoint, never a future write lease. */
export function checkTaskCutover(stateDir: string, forum: string, stage: string, parkGeneration?: number) {
  return evaluateCutover(stateDir, forum, stage, parkGeneration);
}

async function evaluateCutover(
  stateDir: string,
  forum: string,
  stage: string,
  parkGeneration?: number,
  transfer?: { ticket: string; directory: string }
) {
  if (parkGeneration !== undefined && (!Number.isSafeInteger(parkGeneration) || parkGeneration < 0))
    throw new Error('Supply the generation displayed by cutover-check.');
  const scratch = await mkdtemp(join(tmpdir(), 'discordex-cutover-'));
  let snapshot: Database | undefined;
  try {
    snapshotLiveRegistry(stateDir, scratch);
    snapshot = new Database(registryPath(scratch), { readonly: true, strict: true });
    const signingKey = snapshot
      .query<{ value: string }, [string]>('SELECT value FROM meta WHERE key=?')
      .get('board-secret:' + forum)?.value;
    if (!signingKey) throw new Error('The task forum has no stage signing key.');
    const { report: manifest } = await readSignedTaskStage(stage, forum, signingKey);
    const initial = inspectSource(snapshot, forum, manifest);
    let verified = false;
    if (initial.source && initial.plan) {
      const checked = await verifyTaskStage(stage, scratch, snapshot, initial.source, initial.plan, initial.secret);
      if (!isDeepStrictEqual(checked, manifest)) throw new Error('The parked manifest changed during verification.');
      verified = true;
    }

    // A new commit can land during native pagination or attachment read-back. Recheck every prerequisite
    // in a single fresh read transaction, including receipts and pending work outside the task journal.
    const live = new Database(registryPath(stateDir), {
      readonly: parkGeneration === undefined && !transfer,
      readwrite: parkGeneration !== undefined || !!transfer,
      strict: true
    });
    live.exec('PRAGMA busy_timeout=5000');
    try {
      const compareAndPark = live.transaction(() => {
        const now = inspectSource(live, forum, manifest);
        const blockers = [...now.blockers];
        let handoff = writerHandoff(live, forum);
        if (handoff?.state === 'native' || handoff?.state === 'sealed') blockers.push('writer-transferred');
        if (
          now.secret !== initial.secret ||
          now.plan?.fingerprint !== initial.plan?.fingerprint ||
          now.state.admissionRevision !== initial.state.admissionRevision
        )
          blockers.push('source-changed-during-check');
        if (!verified && !blockers.length) blockers.push('repeat-native-verification');
        const ready = verified && !blockers.length;
        let parked = false;
        if (transfer) {
          if (
            !ready ||
            handoff?.sourceDigest !== manifest.sourceDigest ||
            handoff.nativeDigest !== manifest.nativeHistory.sha256
          )
            throw new Error('Task writer activation refused: ' + (blockers.join(', ') || 'checkpoint changed'));
          handoff = transferWriter(live, forum, transfer.ticket, transfer.directory);
        }
        if (
          parkGeneration !== undefined &&
          (ready ||
            (verified &&
              handoff?.state === 'parked' &&
              handoff.generation === parkGeneration + 1 &&
              handoff.sourceDigest === manifest.sourceDigest &&
              handoff.nativeDigest === manifest.nativeHistory.sha256))
        ) {
          handoff = parkWriter(
            live,
            forum,
            parkGeneration,
            manifest.sourceDigest,
            manifest.nativeHistory.sha256,
            manifest.sourceCursor
          );
          parked = true;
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
          verifiedCopies: verified ? manifest.discussion!.copies.length : 0,
          unresolved: now.unresolved ?? []
        };
      });
      // WAL readers can overlap ordinary session writes. If one commits before our read
      // transaction upgrades for the park, SQLite invalidates that snapshot. Read again.
      for (let attempt = 0; ; attempt++) {
        try {
          return transfer ? compareAndPark.immediate() : compareAndPark.deferred();
        } catch (error) {
          const code = (error as { code?: string }).code;
          if (parkGeneration === undefined || (code !== 'SQLITE_BUSY' && code !== 'SQLITE_BUSY_SNAPSHOT')) throw error;
          if (attempt === 2)
            throw new Error('The registry changed while parking. Retry the same stage and generation.');
          await Bun.sleep(10 * (attempt + 1));
        }
      }
    } finally {
      live.close();
    }
  } finally {
    snapshot?.close();
    await rm(scratch, { recursive: true, force: true });
  }
}

export async function activateTaskWriter(state: string, forum: string, stage: string, ticket: string) {
  const registry = new Database(registryPath(state), { readonly: true, strict: true });
  const parent = join(state, 'board', 'task-writers', forum);
  let candidate: string | undefined;
  try {
    const current = writerHandoff(registry, forum);
    if (current?.ticket === ticket && current.state === 'native') return current;
    if (current?.ticket !== ticket || current.state !== 'parked')
      throw new Error('Supply the current parked writer ticket.');
    const secret = registry
      .query<{ value: string }, [string]>('SELECT value FROM meta WHERE key=?')
      .get('board-secret:' + forum);
    if (!secret) throw new Error('Missing task stage signing key.');
    const { report } = await readSignedTaskStage(stage, forum, secret.value);
    if (report.sourceDigest !== current.sourceDigest || report.nativeHistory.sha256 !== current.nativeDigest)
      throw new Error('The signed stage does not identify the parked checkpoint.');
    await mkdir(parent, { recursive: true, mode: 0o700 });
    candidate = await mkdtemp(join(parent, 'writer-'));
    const anchor = join(candidate, 'stage');
    await mkdir(anchor, { mode: 0o700 });
    for (const file of ['manifest.json', 'publication.json', 'upstream'])
      await copyRegular(join(stage, file), join(anchor, file));
    await copyRegular(join(anchor, 'upstream'), join(candidate, 'upstream'));
    try {
      const result = await evaluateCutover(state, forum, anchor, undefined, { ticket, directory: basename(candidate) });
      return result.handoff!;
    } catch (error) {
      const raced = writerHandoff(registry, forum);
      if (raced?.ticket === ticket && raced.state === 'native') return raced;
      throw error;
    }
  } finally {
    try {
      if (candidate && writerHandoff(registry, forum)?.directory !== basename(candidate))
        await rm(candidate, { recursive: true, force: true });
    } finally {
      registry.close();
    }
  }
}
