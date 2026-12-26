import { nativeCheckpoint } from './board-journal.js';
import { temporaryDirectory } from './temporary-directory.js';
import { z } from 'zod';
import { checked } from './validation.js';
import { sha256Json } from './digest.js';
import { registryPath } from './install.js';
import { auxiliaryVerifier } from './board-lease-clock.js';
import { latestAdmission } from './board-managed-history.js';
import { matchesStage, writerHandoff, releaseWriter } from './board-writer-park.js';
import { lstat, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { copyBoardDatabase, copyRegular, outputDirectory, present } from './board-backup.js';
import { parkedDiscussion } from './board-task-discussion.js';
import { sourceState, buildStageReport, type StageReport } from './board-task-stage.js';
import { Store } from './store.js';
import { fileDigest, incompatible } from './board-task-recovery-common.js';
import { replay } from './board-task-recovery-replay.js';

export type { ReplyReplay } from './board-task-recovery-common.js';

const cardId = z.string().regex(/^\d{1,20}$/);
const stageHeader = z.object({
  forum: cardId, authority: z.literal('@vercel/board@0.57.0'), sourceDigest: z.string()
});
const parkedStage = z.discriminatedUnion('format', [
  stageHeader.extend({ format: z.literal(2), discussion: z.undefined().optional() }),
  stageHeader.extend({ format: z.literal(3), discussion: parkedDiscussion })
]);

/** Where a recovery reads its stopped snapshots and where it publishes the detached registry. */
export type RecoveryInputs = { backup: string; stage: string; changed: string; output: string; receiptFile?: string };

function adoptSealedRequests(store: Store, forum: string, ticket: string) {
  const admission = latestAdmission(store.db, forum, ticket);
  if (admission) store.setMeta('board-admission:' + forum, admission.response);
  const pending = store.db.query('SELECT 1 FROM board_managed_requests WHERE forum=? AND ticket=? AND response IS NULL')
    .get(forum, ticket);
  if (pending) throw incompatible('a managed request is unresolved');
  store.db.query(`INSERT INTO board_requests(forum,actor,request,digest,response)
    SELECT forum,actor,request,digest,response FROM board_managed_requests WHERE forum=? AND ticket=? AND json_extract(command,'$.action')<>'expire'`).run(forum, ticket);
}

function releaseParkedWriter(store: Store, forum: string, expectedStage: StageReport, fork: string) {
  const handoff = writerHandoff(store.db, forum);
  if (handoff?.state === 'native') throw incompatible('seal the managed task writer before reverse migration');
  if (handoff?.state !== 'parked' && handoff?.state !== 'sealed') return;
  if (!matchesStage(handoff, expectedStage))
    {throw incompatible('the parked task writer identifies a different checkpoint');}
  const sealed = handoff.state === 'sealed';
  // Only the disposable destination opens for replay. The original source keeps its ticket.
  releaseWriter(store.db, forum, handoff.ticket, sealed ? nativeCheckpoint(fork,undefined,auxiliaryVerifier(store.db,forum,handoff.ticket)) : undefined);
  if (sealed) adoptSealedRequests(store, forum, handoff.ticket);
}

async function readParkedManifest(stageDir: string) {
  const manifestPath = join(stageDir, 'manifest.json');
  if (!(await lstat(manifestPath)).isFile()) throw new Error('Invalid parked stage manifest.');
  const savedManifest: unknown = JSON.parse(await readFile(manifestPath, 'utf8'));
  const manifest = checked(parkedStage, savedManifest, 'Use a sealed task stage created by board stage-tasks before native writes.');
  return { savedManifest, manifest };
}

async function databaseDigest(dbPath: string) {
  const wal = dbPath + '-wal';
  return sha256Json([await fileDigest(dbPath), (await present(wal)) ? await fileDigest(wal) : null]);
}

type Restore = {
  dbPath: string; anchor: string; fork: string; receiptFile?: string; baseDigest: string;
  parked: Awaited<ReturnType<typeof readParkedManifest>>;
};

async function restoreRegistry({ dbPath, anchor, fork, receiptFile, baseDigest, parked }: Restore) {
  const { savedManifest, manifest } = parked;
  const store = new Store(dbPath);
  try {
    const source = sourceState(store.db, manifest.forum);
    if (source.sourceDigest !== manifest.sourceDigest)
      {throw incompatible('the task journal, grants, requests or delivery checkpoints differ from the parked stage');}
    const expectedStage = await buildStageReport(anchor, store.db, source, { kind: 'recover', parked: manifest.discussion });
    if (!isDeepStrictEqual(savedManifest, expectedStage)) throw incompatible('the parked mappings or checkpoint changed');
    releaseParkedWriter(store, manifest.forum, expectedStage, fork);
    const restored = await replay(store, source, expectedStage, { anchor, fork, receiptFile });
    const report = { format: 3, forum: source.forum, baseDigest, sourceDigest: source.sourceDigest, ...restored };
    store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    return report;
  } finally {
    store.close();
  }
}

async function unchangedRecovery(directory: string, receipt: unknown, registrySha256: string) {
  if (
    !(await lstat(directory)).isDirectory() ||
    !(await lstat(join(directory, 'recovery.json'))).isFile() ||
    !(await lstat(registryPath(directory))).isFile() ||
    (await present(registryPath(directory) + '-wal'))
  )
    {throw incompatible('the previously published recovery is open or changed');}
  const saved: unknown = JSON.parse(await readFile(join(directory, 'recovery.json'), 'utf8'));
  if (!isDeepStrictEqual(saved, receipt) || registrySha256 !== await fileDigest(registryPath(directory)))
    {throw incompatible('the previously published recovery was modified');}
}

/** Build a detached rollback registry from copies of stopped snapshots. */
export async function recoverBoardTasks({ backup, stage, changed, output, receiptFile }: RecoveryInputs) {
  const inputs = await Promise.all([realpath(backup), realpath(stage), realpath(changed)]);
  const [sourceDir, stageDir, changedDir] = inputs;
  const original = await realpath(join(stageDir, 'upstream'));
  if (original === changedDir) throw new Error('Supply the separate native writer snapshot and its parked original stage.');
  const parent = await outputDirectory(output, inputs, 'Put recovery output outside the input snapshots.');
  await using build = await temporaryDirectory(join(parent, '.task-recovery-'));
  const work = join(build.path, 'scratch');
  await mkdir(work, { mode: 0o700 });
  const parked = await readParkedManifest(stageDir);
  await copyBoardDatabase(sourceDir, build.path);
  const dbPath = registryPath(build.path);
  const baseDigest = await databaseDigest(dbPath);
  const anchor = join(work, 'anchor');
  const fork = join(work, 'writer');
  await copyRegular(original, anchor);
  await copyRegular(changedDir, fork);
  const report = await restoreRegistry({ dbPath, anchor, fork, receiptFile, baseDigest, parked });
  await rm(work, { recursive: true });
  const registrySha256 = await fileDigest(dbPath);
  const directory = join(parent, 'recovered-tasks-' + report.forum + '-' + sha256Json(report));
  const receipt = { ...report, registrySha256 };
  await writeFile(join(build.path, 'recovery.json'), JSON.stringify(receipt, null, 2) + '\n', {
    mode: 0o600,
    flag: 'wx'
  });
  if (!(await present(directory)) && await build.publish(directory))
    {return { ...report, directory, registrySha256, reused: false };}
  await unchangedRecovery(directory, receipt, registrySha256);
  return { ...report, directory, registrySha256, reused: true };
}
