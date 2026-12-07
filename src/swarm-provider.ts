import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import type { SwarmConfig } from './config.js';
import { readSharedFile } from './artifacts.js';
import { reviewInputFile } from './review-evidence.js';
import type { WorkerModel } from './models.js';
import type { CodexPort, Thread } from './types.js';

const exec = promisify(execFile);
export interface WorkerSpec {
  id: string; cwd: string; repository: string; revision: string; permissionProfile?: string; codexExecutable?: string; readOnly?: true; reviewInMetadata?: true;
  /** Absent for Codex. */
  provider?: 'claude';
}
interface WorkerSettings {
  model?: string; reasoningEffort?: string | null;
  thread: Thread; cwd: string; runtimeWorkspaceRoots: string[]; activePermissionProfile?: { id: string } | null;
  approvalPolicy: string; approvalsReviewer: string;
}

/**
 * `review` marks a read-only Review run worker, which may use `reviewProvider`. Other read-only
 * workers stay on Codex. `codexOnly` keeps a writable worker on Codex, for work whose acceptance
 * reads Codex command records, such as regression receipts.
 */
export function workerSpec(config: SwarmConfig, id: string, readOnly = false, review = false, codexOnly = false): WorkerSpec {
  const provider = readOnly ? (review ? config.reviewProvider : undefined) : (codexOnly ? undefined : config.implementerProvider);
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
      throw new Error(mismatch);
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
interface PrerequisitePatch { task: string; entry: number; hash: string; read: () => Buffer | Promise<Buffer> }
export async function prepareWorkerCheckout(spec: WorkerSpec, candidate?: { hash: string; data: Buffer }, discussion?: Iterable<string>,
  prerequisites: readonly PrerequisitePatch[] = [], reviewInput?: string): Promise<string> {
  if (candidate && createHash('sha256').update(candidate.data).digest('hex') !== candidate.hash)
    throw new Error('Review candidate digest mismatch');
  const git = async (cwd: string, ...args: string[]) => (await exec('git',
    ['-c', 'core.hooksPath=/dev/null', '-c', 'protocol.allow=never', '-c', 'protocol.file.allow=always', ...args], {
      cwd, env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
        GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z' }
    })).stdout.trim();
  const existing = await lstat(spec.cwd).catch((e: NodeJS.ErrnoException) => { if (e.code !== 'ENOENT') throw e; });
  const verifyExisting = async (revision: string) => {
    if (!existing?.isDirectory() || !(await lstat(join(spec.cwd, '.git'))).isDirectory() ||
        await git(spec.cwd, 'rev-parse', 'HEAD') !== revision) throw new Error('Worker checkout does not match the prepared revision');
    if (prerequisites.length || spec.readOnly) await git(spec.cwd, 'diff-index', '--quiet', 'HEAD', '--');
    if (reviewInput !== undefined)
      await verifyInput(spec.cwd,reviewInputFile,Buffer.from(reviewInput),'Prepared Review input changed');
    if (candidate) {
      const name = reviewerFile(candidate.hash, spec.reviewInMetadata);
      if (spec.reviewInMetadata) await verifyInput(spec.cwd,name,candidate.data,'Prepared review evidence changed');
      else {
        const {result} = await readSharedFile(join(spec.cwd,name), [spec.cwd], candidate.data.length);
        if (result.artifact.hash !== candidate.hash) throw new Error('Prepared review evidence changed');
      }
    }
    if (discussion) {
      const file = await open(join(spec.cwd, discussionFile), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        if (!(await file.stat()).isFile()) throw new Error('Prepared discussion is not a file');
        const expected = createHash('sha256'), actual = createHash('sha256');
        for (const line of discussion) expected.update(line);
        for await (const bytes of file.createReadStream({ autoClose: false })) actual.update(bytes);
        if (!expected.digest().equals(actual.digest())) throw new Error('Prepared discussion changed');
      } finally { await file.close(); }
    }
    return revision;
  };
  if (existing && !prerequisites.length) return verifyExisting(spec.revision);
  const root = dirname(spec.cwd);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const stage = await mkdtemp(join(root, '.prepare-'));
  try {
    await git(stage, 'init', '--quiet', '--template=', '--object-format=' + (spec.revision.length === 64 ? 'sha256' : 'sha1'));
    await git(stage, 'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', '--depth=1', '--', spec.repository, spec.revision);
    await git(stage, 'checkout', '--quiet', '--detach', spec.revision);
    if (await git(stage, 'rev-parse', 'HEAD') !== spec.revision) throw new Error('Registered object is not the requested commit');
    let revision = spec.revision;
    if (prerequisites.length) {
      const manifest: string[] = [];
      const patch = join(stage, '.git', 'discordex-prerequisite.patch');
      for (const input of prerequisites) {
        const data = await input.read();
        if (createHash('sha256').update(data).digest('hex') !== input.hash) throw new Error('Prerequisite patch digest mismatch');
        await writeFile(patch, data, { mode: 0o600 });
        await git(stage, 'apply', '--3way', '--index', '--whitespace=nowarn', '--', patch);
        manifest.push(`${input.task} entry ${input.entry} sha256 ${input.hash}`);
      }
      await rm(patch);
      await git(stage, '-c', 'user.name=Discordex', '-c', 'user.email=board@localhost', '-c', 'commit.gpgSign=false',
        'commit', '--quiet', '--allow-empty', '-m', 'Reviewed prerequisites', '-m', manifest.join('\n'));
      revision = await git(stage, 'rev-parse', 'HEAD');
    }
    if (existing) return await verifyExisting(revision);
    if (candidate) await writeFile(join(stage, reviewerFile(candidate.hash, spec.reviewInMetadata)), candidate.data, { flag: 'wx', mode: 0o400 });
    if (discussion) await writeFile(join(stage, discussionFile), discussion, { flag: 'wx', mode: 0o400 });
    if (reviewInput !== undefined) await writeFile(join(stage, reviewInputFile), reviewInput, { flag: 'wx', mode: 0o400 });
    await rename(stage, spec.cwd);
    return revision;
  } finally { await rm(stage, { recursive: true, force: true }); }
}

const workerSource = 'discordex-swarm/';
export const isSwarmWorker = (thread: Thread) => thread.threadSource?.startsWith(workerSource) === true;
export const workerMarker = (spec: WorkerSpec) => workerSource + spec.id;
const marker = workerMarker;
export function ownsWorker(spec: WorkerSpec, thread: Thread): boolean {
  return thread.threadSource === marker(spec) && thread.cwd === spec.cwd && !thread.ephemeral && !thread.parentThreadId;
}
export class WorkerSettingsMismatch extends Error {}
export function workerProfile(spec: WorkerSpec): string {
  if (spec.readOnly) return 'discordex_review_' + spec.id.replaceAll('-', '');
  return spec.permissionProfile ?? 'discordex_worker_' + spec.id.replaceAll('-', '');
}
export async function openWorkerSession(codex: CodexPort, spec: WorkerSpec, threadId?: string, selection?: WorkerModel): Promise<Thread> {
  const permissions = workerProfile(spec);
  const filesystem: Record<string, 'read' | 'write'> = { ':minimal': 'read', ':workspace_roots': spec.readOnly ? 'read' : 'write' };
  if (spec.codexExecutable) filesystem[spec.codexExecutable] = 'read';
  const config = spec.permissionProfile && !spec.readOnly ? undefined : { default_permissions: permissions,
    permissions: { [permissions]: { filesystem, network: { enabled: false } } },
    features: { apps: false, multi_agent: false }, web_search: 'disabled' };
  const settings = { cwd: spec.cwd, runtimeWorkspaceRoots: [spec.cwd], permissions,
    ...(selection ? {model:selection.model} : {}),
    config: selection?.effort ? {...config, model_reasoning_effort:selection.effort} : config, approvalPolicy: spec.readOnly ? 'never' : 'on-request', approvalsReviewer: 'user' };
  const result = threadId
    ? await codex.request<WorkerSettings>('thread/resume', { ...settings, threadId, excludeTurns: true })
    : await codex.request<WorkerSettings>('thread/start', { ...settings, ...(selection ? {allowProviderModelFallback:false} : {}), ephemeral: false, threadSource: marker(spec) });
  if ((threadId && result.thread.id !== threadId) || !ownsWorker(spec, result.thread) || result.cwd !== spec.cwd || result.runtimeWorkspaceRoots?.length !== 1 ||
      result.runtimeWorkspaceRoots[0] !== spec.cwd || result.activePermissionProfile?.id !== permissions ||
      result.approvalPolicy !== settings.approvalPolicy || result.approvalsReviewer !== 'user') throw new WorkerSettingsMismatch('Codex did not confirm the requested worker identity and permissions');
  if (selection && (result.model !== selection.model || (selection.effort && result.reasoningEffort !== selection.effort)))
    throw new WorkerSettingsMismatch('Codex did not confirm the requested worker model and reasoning effort.');
  return { ...result.thread, model:result.model ?? result.thread.model,
    reasoningEffort:result.reasoningEffort !== undefined ? result.reasoningEffort : result.thread.reasoningEffort };
}

export async function findWorker(codex: CodexPort, spec: WorkerSpec): Promise<Thread | undefined> {
  const matches = new Map<string, Thread>();
  let cursor: string | null = null;
  do {
    const page: { data: Thread[]; nextCursor?: string | null } = await codex.request('thread/list', { cwd: spec.cwd, cursor, limit: 100,
      sourceKinds: ['appServer', 'exec', 'cli', 'unknown'] });
    for (const thread of page.data) if (ownsWorker(spec, thread)) matches.set(thread.id, thread);
    cursor = page.nextCursor ?? null;
  } while (cursor);
  do {
    const page: { data: string[]; nextCursor?: string | null } = await codex.request('thread/loaded/list', { cursor, limit: 100 });
    for (const threadId of page.data) {
      if (matches.has(threadId)) continue;
      const { thread } = await codex.request<{ thread: Thread }>('thread/read', { threadId });
      if (ownsWorker(spec, thread)) matches.set(thread.id, thread);
    }
    cursor = page.nextCursor ?? null;
  } while (cursor);
  if (matches.size > 1) throw new Error('Multiple Codex sessions match this worker launch');
  return matches.values().next().value;
}
