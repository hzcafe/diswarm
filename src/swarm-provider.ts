import { sha256Hex } from './digest.js';
import { execFile } from 'node:child_process';
import { constants, type Stats } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import type { SwarmConfig } from './config.js';
import { readSharedFile } from './artifacts.js';
import { reviewInputFile } from './review-evidence.js';
import type { WorkerModel } from './models.js';
import { loadedThreadIds, pagedItems, readThread } from './codex.js';
import type { CodexPort, Page, Thread } from './types.js';

const exec = promisify(execFile);
export interface WorkerSpec {
  id: string; cwd: string; repository: string; revision: string; permissionProfile?: string; codexExecutable?: string; readOnly?: true; reviewInMetadata?: true;
  /** Absent for Codex. */
  provider?: 'claude';
}
interface WorkerSettings {
  model?: string; reasoningEffort?: string | null;
  thread: Thread; cwd: string; runtimeWorkspaceRoots?: string[]; activePermissionProfile?: { id: string } | null;
  approvalPolicy: string; approvalsReviewer: string;
}

/** A read-only worker runs on `reviewProvider` and a writable one on `implementerProvider`. Without one, the worker runs on Codex. */
export function workerSpec(config: SwarmConfig, id: string, readOnly = false): WorkerSpec {
  const provider = readOnly ? config.reviewProvider : config.implementerProvider;
  return { id, cwd: join(config.workspaceRoot, id), repository: config.repository, revision: config.revision,
    permissionProfile: config.permissionProfile, codexExecutable: config.codexExecutable, ...(readOnly ? { readOnly: true } : {}),
    ...(provider ? { provider } : {}) };
}

export function candidateFile(id: string): string {
  return `candidate-${id}.patch.txt`;
}
export function reviewerFile(hash: string, metadata = false): string {
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error('Invalid review evidence digest');
  const name = `review-${hash}.patch.txt`;
  return metadata ? '.git/' + name : name;
}
export const discussionFile = '.git/discordex-task-history.jsonl';
// Compare supervisor-written checkout inputs with their original bytes, including on a retried prepare.
async function verifyInput(root: string, name: string, expected: Buffer, mismatch: string) {
  const path = join(await realpath(root), name);
  if ((await realpath(path)) !== path) throw new Error(mismatch);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size !== expected.length) throw new Error(mismatch);
    if (process.platform === 'linux' && (await realpath(`/proc/self/fd/${file.fd}`)) !== path)
      {throw new Error(mismatch);}
    let offset = 0;
    for await (const chunk of file.createReadStream({ autoClose: false })) {
      if (!expected.subarray(offset, offset + chunk.length).equals(chunk)) throw new Error(mismatch);
      offset += chunk.length;
    }
    if (offset !== expected.length) throw new Error(mismatch);
  } finally {
    await file.close();
  }
}
interface PrerequisitePatch {
  task: string; entry: number | string; hash: string; read: () => Buffer | Promise<Buffer>;
  expectedBase?: string;
}
export class PatchConflict extends Error {
  constructor(readonly task: string, cause: unknown) {
    super('Conflicting reviewed patch for task ' + task + '.', { cause });
  }
}
async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec('git',
    ['-c', 'core.hooksPath=/dev/null', '-c', 'protocol.allow=never', '-c', 'protocol.file.allow=always', ...args], {
      cwd, env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
        GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z' }
    });
  return stdout.trim();
}

async function applyReviewed(stage: string, patch: string, task: string) {
  try { await git(stage, 'apply', '--3way', '--index', '--whitespace=nowarn', '--', patch); }
  catch (error) {
    if (await git(stage, 'ls-files', '--unmerged')) throw new PatchConflict(task, error);
    throw error;
  }
}

const commitSettings = ['-c', 'user.name=Discordex', '-c', 'user.email=board@localhost', '-c', 'commit.gpgSign=false'];
const commitMessage = (manifest: string[]) => ['-m', 'Reviewed prerequisites', '-m', manifest.join('\n')];

// Each review used a single aggregate commit on the original revision. commit-tree leaves HEAD and the index in place.
async function checkPrefix(stage: string, manifest: string[], expected?: string) {
  if (!expected) return;
  const tree = await git(stage, 'write-tree');
  const base = await git(stage, ...commitSettings, 'commit-tree', tree, '-p', 'HEAD', ...commitMessage(manifest));
  if (base !== expected) throw new Error('Prerequisite was reviewed on a different base.');
}

/** What a worker checkout holds beside the revision. */
export interface CheckoutInputs {
  candidate?: { hash: string; data: Buffer };
  discussion?: Iterable<string>;
  prerequisites?: readonly PrerequisitePatch[];
  reviewInput?: string;
}
interface ExistingCheckout { spec: WorkerSpec; inputs: CheckoutInputs; existing: Stats }

async function verifyCandidate(spec: WorkerSpec, candidate: { hash: string; data: Buffer }) {
  const name = reviewerFile(candidate.hash, spec.reviewInMetadata);
  if (spec.reviewInMetadata) {
    await verifyInput(spec.cwd, name, candidate.data, 'Prepared review evidence changed');
    return;
  }
  const { result } = await readSharedFile(join(spec.cwd, name), [spec.cwd], candidate.data.length);
  if (result.artifact.hash !== candidate.hash) throw new Error('Prepared review evidence changed');
}

async function verifyDiscussion(cwd: string, discussion: Iterable<string>) {
  const file = await open(join(cwd, discussionFile), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await file.stat()).isFile()) throw new Error('Prepared discussion is not a file');
    const expected = createHash('sha256'); const actual = createHash('sha256');
    for (const line of discussion) expected.update(line);
    for await (const bytes of file.createReadStream({ autoClose: false })) actual.update(bytes);
    if (!expected.digest().equals(actual.digest())) throw new Error('Prepared discussion changed');
  } finally { await file.close(); }
}

async function verifyExisting({ spec, inputs, existing }: ExistingCheckout, revision: string): Promise<string> {
  if (!existing.isDirectory() || !(await lstat(join(spec.cwd, '.git'))).isDirectory() ||
      await git(spec.cwd, 'rev-parse', 'HEAD') !== revision) throw new Error('Worker checkout does not match the prepared revision');
  if (inputs.prerequisites?.length || spec.readOnly) await git(spec.cwd, 'diff-index', '--quiet', 'HEAD', '--');
  if (inputs.reviewInput !== undefined) await verifyInput(spec.cwd, reviewInputFile, Buffer.from(inputs.reviewInput), 'Prepared Review input changed');
  if (inputs.candidate) await verifyCandidate(spec, inputs.candidate);
  if (inputs.discussion) await verifyDiscussion(spec.cwd, inputs.discussion);
  return revision;
}

async function applyPrerequisites(stage: string, prerequisites: readonly PrerequisitePatch[]): Promise<string> {
  const manifest: string[] = [];
  const patch = join(stage, '.git', 'discordex-prerequisite.patch');
  for (const input of prerequisites) {
    await checkPrefix(stage, manifest, input.expectedBase);
    const data = await input.read();
    if (sha256Hex(data) !== input.hash) throw new Error('Prerequisite patch digest mismatch');
    await writeFile(patch, data, { mode: 0o600 });
    await applyReviewed(stage, patch, input.task);
    manifest.push(`${input.task} entry ${input.entry} sha256 ${input.hash}`);
  }
  await rm(patch);
  await git(stage, ...commitSettings, 'commit', '--quiet', '--allow-empty', ...commitMessage(manifest));
  return git(stage, 'rev-parse', 'HEAD');
}

async function stageRevision(spec: WorkerSpec, stage: string, prerequisites: readonly PrerequisitePatch[]): Promise<string> {
  await git(stage, 'init', '--quiet', '--template=', '--object-format=' + (spec.revision.length === 64 ? 'sha256' : 'sha1'));
  await git(stage, 'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', '--depth=1', '--', spec.repository, spec.revision);
  await git(stage, 'checkout', '--quiet', '--detach', spec.revision);
  if (await git(stage, 'rev-parse', 'HEAD') !== spec.revision) throw new Error('Registered object is not the requested commit');
  return prerequisites.length ? applyPrerequisites(stage, prerequisites) : spec.revision;
}

async function writeInputs(stage: string, spec: WorkerSpec, inputs: CheckoutInputs) {
  const { candidate, discussion, reviewInput } = inputs;
  if (candidate) await writeFile(join(stage, reviewerFile(candidate.hash, spec.reviewInMetadata)), candidate.data, { flag: 'wx', mode: 0o400 });
  if (discussion) await writeFile(join(stage, discussionFile), discussion, { flag: 'wx', mode: 0o400 });
  if (reviewInput !== undefined) await writeFile(join(stage, reviewInputFile), reviewInput, { flag: 'wx', mode: 0o400 });
}

export async function prepareWorkerCheckout(spec: WorkerSpec, inputs: CheckoutInputs = {}): Promise<string> {
  const { candidate, prerequisites = [] } = inputs;
  if (candidate && sha256Hex(candidate.data) !== candidate.hash) throw new Error('Review candidate digest mismatch');
  const existing = await lstat(spec.cwd).catch((e: NodeJS.ErrnoException) => { if (e.code !== 'ENOENT') throw e; });
  if (existing && !prerequisites.length) return verifyExisting({ spec, inputs, existing }, spec.revision);
  const root = dirname(spec.cwd);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const stage = await mkdtemp(join(root, '.prepare-'));
  try {
    const revision = await stageRevision(spec, stage, prerequisites);
    if (existing) return await verifyExisting({ spec, inputs, existing }, revision);
    await writeInputs(stage, spec, inputs);
    await rename(stage, spec.cwd);
    return revision;
  } finally { await rm(stage, { recursive: true, force: true }); }
}

const workerSource = 'discordex-swarm/';
export const isSwarmWorker = (thread: Thread) => thread.threadSource?.startsWith(workerSource) === true;
export const workerMarker = (spec: WorkerSpec) => workerSource + spec.id;
export function ownsWorker(spec: WorkerSpec, thread: Thread): boolean {
  return thread.threadSource === workerMarker(spec) && thread.cwd === spec.cwd && !thread.ephemeral && !thread.parentThreadId;
}
export class WorkerSettingsMismatch extends Error {}
export function workerProfile(spec: WorkerSpec): string {
  if (spec.readOnly) return 'discordex_review_' + spec.id.replaceAll('-', '');
  return spec.permissionProfile ?? 'discordex_worker_' + spec.id.replaceAll('-', '');
}
function workerConfig(spec: WorkerSpec, permissions: string) {
  if (spec.permissionProfile && !spec.readOnly) return undefined;
  const filesystem: Record<string, 'read' | 'write'> = { ':minimal': 'read', ':workspace_roots': spec.readOnly ? 'read' : 'write' };
  if (spec.codexExecutable) filesystem[spec.codexExecutable] = 'read';
  return { default_permissions: permissions,
    permissions: { [permissions]: { filesystem, network: { enabled: false } } },
    features: { apps: false, multi_agent: false }, web_search: 'disabled' };
}

function workerSettings(spec: WorkerSpec, selection?: WorkerModel) {
  const permissions = workerProfile(spec);
  const config = workerConfig(spec, permissions);
  return { cwd: spec.cwd, runtimeWorkspaceRoots: [spec.cwd], permissions,
    ...(selection ? {model:selection.model} : {}),
    config: selection?.effort ? {...config, model_reasoning_effort:selection.effort} : config, approvalPolicy: spec.readOnly ? 'never' : 'on-request', approvalsReviewer: 'user' };
}

function confirmsIdentity(spec: WorkerSpec, result: WorkerSettings, settings: ReturnType<typeof workerSettings>): boolean {
  const roots = result.runtimeWorkspaceRoots;
  return ownsWorker(spec, result.thread) && result.cwd === spec.cwd && roots?.length === 1 && roots[0] === spec.cwd &&
    result.activePermissionProfile?.id === settings.permissions && result.approvalPolicy === settings.approvalPolicy && result.approvalsReviewer === 'user';
}

function confirmsModel(result: WorkerSettings, selection?: WorkerModel): boolean {
  if (!selection) return true;
  return result.model === selection.model && (!selection.effort || result.reasoningEffort === selection.effort);
}

export async function openWorkerSession(codex: CodexPort, spec: WorkerSpec, threadId?: string, selection?: WorkerModel): Promise<Thread> {
  const settings = workerSettings(spec, selection);
  const result = threadId
    ? await codex.request<WorkerSettings>('thread/resume', { ...settings, threadId, excludeTurns: true })
    : await codex.request<WorkerSettings>('thread/start', { ...settings, ...(selection ? {allowProviderModelFallback:false} : {}), ephemeral: false, threadSource: workerMarker(spec) });
  if ((threadId && result.thread.id !== threadId) || !confirmsIdentity(spec, result, settings)) throw new WorkerSettingsMismatch('Codex did not confirm the requested worker identity and permissions');
  if (!confirmsModel(result, selection)) throw new WorkerSettingsMismatch('Codex did not confirm the requested worker model and reasoning effort.');
  return { ...result.thread, model:result.model ?? result.thread.model,
    reasoningEffort:result.reasoningEffort !== undefined ? result.reasoningEffort : result.thread.reasoningEffort };
}

export async function findWorker(codex: CodexPort, spec: WorkerSpec): Promise<Thread | undefined> {
  const matches = new Map<string, Thread>();
  const saved = pagedItems(cursor => codex.request<Page<Thread>>('thread/list', {
    cwd: spec.cwd, cursor, limit: 100, sourceKinds: ['appServer', 'exec', 'cli', 'unknown']
  }));
  for await (const thread of saved) if (ownsWorker(spec, thread)) matches.set(thread.id, thread);
  for await (const threadId of loadedThreadIds(codex)) {
    if (matches.has(threadId)) continue;
    const thread = await readThread(codex, threadId);
    if (ownsWorker(spec, thread)) matches.set(thread.id, thread);
  }
  if (matches.size > 1) throw new Error('Multiple Codex sessions match this worker launch');
  return matches.values().next().value;
}
