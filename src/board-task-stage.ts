import { nativeCheckpoint } from './board-journal.js';
export { journalCheckpoints, logColumns, nativeCheckpoint, taskJournal, taskLog, type NativeRow } from './board-journal.js';
import { temporaryDirectory } from './temporary-directory.js';
import { sha256Json } from './digest.js';
import { registryPath } from './install.js';
import { Database } from 'bun:sqlite';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { lstat, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { openBoardAuthority } from './board-authority.js';
import { copyBoardDatabase, copyRegular, outputDirectory, present, snapshotLiveRegistry } from './board-backup.js';
import { transferred, writerHandoff } from './board-writer-park.js';
import { discussionPlan, stageDiscussion, type Discussion } from './board-task-discussion.js';
import { sourceState, type Source } from './board-task-stage-source.js';
import { importTasks, verifyTasks } from './board-task-stage-native.js';
export { sourceState, type Source } from './board-task-stage-source.js';
export {
  assignmentIdentity, deterministicTask, matchesTaskContent, nativeActor, nativeLeaseEpoch, readTaskListing,
  sourceLeaseEpoch, workerProfile, type Mapping
} from './board-task-stage-native.js';

type StageFormat = { format: 2; discussion?: never } | { format: 3; discussion: Discussion };
export type StageReport = Awaited<ReturnType<typeof buildStageReport>>;
export type PublicationBindings = ReturnType<typeof discussionPlan>['bindings'];
export function stageSigningKey(db: Database, forum: string) {
  return db.query<{ value: string }, [string]>('SELECT value FROM meta WHERE key=?').get('board-secret:' + forum)?.value;
}
export function publicationSignature(secret: string, report: StageReport, bindings: PublicationBindings) {
  return createHmac('sha256', secret)
    .update(JSON.stringify(['discordex-native-publication-v1', report, bindings]))
    .digest('hex');
}

const stageAuthority = '@vercel/board@0.57.0';
type StageClaims = { format?: unknown; forum?: unknown; authority?: unknown; discussion?: unknown };
const signedFormat = (report: StageClaims, forum: string): report is StageClaims & { format: 3; discussion: Discussion } =>
  report.format === 3 && report.forum === forum && report.authority === stageAuthority && !!report.discussion;
const isBindings = (value: unknown): value is PublicationBindings => Array.isArray(value);
const matchingSignature = (signature: unknown, expected: string) =>
  typeof signature === 'string' && /^[a-f0-9]{64}$/.test(signature) &&
  timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(expected, 'hex'));

async function regularFile(path: string) {
  return (await lstat(path)).isFile();
}

export async function readSignedTaskStage(stage: string, forum: string, secret: string) {
  const manifest = join(stage, 'manifest.json');
  const certificate = join(stage, 'publication.json');
  if (!(await regularFile(manifest)) || !(await regularFile(certificate)))
    {throw new Error('Invalid signed task stage.');}
  const report: StageReport = JSON.parse(await readFile(manifest, 'utf8'));
  const { signature, bindings }: { signature: unknown; bindings: unknown } = JSON.parse(await readFile(certificate, 'utf8'));
  if (!signedFormat(report, forum) || !isBindings(bindings) || !matchingSignature(signature, publicationSignature(secret, report, bindings)))
    {throw new Error('The signed native stage audience is unavailable for this forum.');}
  return { report, bindings };
}

type StageOperation =
  | { kind: 'import' | 'verify'; plan: ReturnType<typeof discussionPlan> }
  | { kind: 'recover'; parked: Parameters<typeof discussionPlan>[2] };

export async function buildStageReport(dir: string, db: Database, source: Source, operation: StageOperation) {
  await using native = await openBoardAuthority(dir);
  if (operation.kind === 'import') await importTasks(native, source);
  const mappings = await verifyTasks(native, source);
  const plan = operation.kind === 'recover'
    ? operation.parked && discussionPlan(db, source, operation.parked)
    : operation.plan;
  const discussion = plan ? await stageDiscussion({ db, plan, source, mappings, authority: native, dir, write: operation.kind === 'import' }) : undefined;
  // On macOS the read-only checkpoint needs the SQLite files held open by the native Board.
  const nativeHistory = nativeCheckpoint(dir);
  const format: StageFormat = discussion ? { format: 3, discussion } : { format: 2 };
  return {
    ...format, nativeHistory, authority: stageAuthority, forum: source.forum,
    sourceDigest: source.sourceDigest, sourceCursor: source.cursor, events: source.events, requestReceipts: source.receipts,
    deliveries: source.deliveries, ingress: source.ingress, mappings
  };
}

export type StageCheck = {
  scratch: string;
  db: Database;
  source: Source;
  plan: ReturnType<typeof discussionPlan>;
  signingKey: string | undefined;
};

export async function verifyTaskStage(location: string, { scratch, db, source, plan, signingKey }: StageCheck) {
  if (!(await lstat(location)).isDirectory() || !(await lstat(join(location, 'manifest.json'))).isFile())
    {throw new Error('Invalid staged authority directory.');}
  const saved = JSON.parse(await readFile(join(location, 'manifest.json'), 'utf8'));
  if (saved.sourceDigest !== source.sourceDigest) throw new Error('Staged source fingerprint changed.');
  const check = await mkdtemp(join(scratch, 'verification-'));
  await copyRegular(join(location, 'upstream'), check);
  const expected = await buildStageReport(check, db, source, { kind: 'verify', plan });
  if (!isDeepStrictEqual(saved, expected)) throw new Error('Staged mapping or delivery checkpoint changed.');
  if (signingKey && !isDeepStrictEqual(JSON.parse(await readFile(join(location, 'publication.json'), 'utf8')), {
    bindings: plan.bindings, signature: publicationSignature(signingKey, expected, plan.bindings)
  })) throw new Error('Staged publication audience differs from the source.');
  return expected;
}

/** Create an isolated, immutable-by-convention candidate. Runtime cutover is a separate operation. */
export async function stageBoardTasks(backup: string, forum: string, output: string, mode: 'stopped' | 'live' = 'stopped') {
  if (!/^[0-9]{1,20}$/.test(forum)) throw new Error('Supply a Discord forum ID.');
  const sourceDir = await realpath(backup);
  const parent = await outputDirectory(output, [sourceDir], 'Put the staged authority outside the backup.');
  await using scratch = await temporaryDirectory(join(tmpdir(), 'discordex-stage-source-'));
  if (mode === 'live') snapshotLiveRegistry(sourceDir, scratch.path);
  else await copyBoardDatabase(sourceDir, scratch.path);
  using db = new Database(registryPath(scratch.path), { readonly: true, strict: true });
  if (mode === 'live' && transferred(writerHandoff(db, forum)))
    {throw new Error('This forum has transferred its writer. Use the managed stage and seal-native for recovery.');}
  const source = sourceState(db, forum);
    const plan = discussionPlan(db, source);
  const signingKey = stageSigningKey(db, forum);
  const digest = sha256Json([source.sourceDigest, plan.fingerprint, signingKey ? 'publication-v1' : null]);
  const directory = join(parent, 'task-board-v3-' + forum + '-' + digest);
  const verify = (path: string) => verifyTaskStage(path, { scratch: scratch.path, db, source, plan, signingKey });
  async function buildStage() {
    await using build = await temporaryDirectory(join(parent, '.discordex-task-stage-'));
    const report = await buildStageReport(join(build.path, 'upstream'), db, source, { kind: 'import', plan });
    const exclusive = { mode: 0o600, flag: 'wx' } as const;
    await writeFile(join(build.path, 'manifest.json'), JSON.stringify(report, null, 2) + '\n', exclusive);
    if (signingKey) {
      const certificate = { bindings: plan.bindings, signature: publicationSignature(signingKey, report, plan.bindings) };
      await writeFile(join(build.path, 'publication.json'), JSON.stringify(certificate) + '\n', exclusive);
    }
    const reportOnDisk = await verify(build.path);
    return await build.publish(directory) ? reportOnDisk : undefined;
  }
  const created = await present(directory) ? undefined : await buildStage();
  const checked = created ?? await verify(directory);
  if (!checked.discussion) throw new Error('The staged board has no discussion copy.');
  return {
    directory,
    reused: created === undefined,
    sourceDigest: source.sourceDigest,
    tasks: checked.mappings.length,
    events: checked.events,
    requestReceipts: checked.requestReceipts,
    deliveryCheckpoints: checked.deliveries.length,
    ingressCursors: checked.ingress.length,
    discussionCopies: checked.discussion.copies.length,
    deferredEntries: checked.discussion.deferred.length
  };
}
