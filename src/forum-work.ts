import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { sha256Json } from './digest.js';
import type { ForumAgent, RecordView } from './forum-agent.js';
import { attachmentVersion } from './forum-api.js';
import { checkClaim } from './forum-claims.js';
import { nativeReply, type Harness, type Respond } from './forum-native.js';
import { underLease } from './forum-lease.js';
import { nextReady, takeReady } from './forum-pickup.js';
import { questionText } from './forum-question.js';
import { checkout, submit } from './forum-review.js';
import { matchesSource, validateSource, verifyLocalBase } from './forum-project.js';
import { controlText } from './forum-task.js';
import { patch, sources, type Source } from './forum-files.js';
import { taskBrief, type Brief } from './forum-brief.js';
import { discussion, textLimit } from './forum-text.js';
import { temporaryDirectory } from './temporary-directory.js';

type Work = {
  harness: Harness; images?: boolean; respond?: Respond; signal?: AbortSignal; repo?: string; from: string[]; reviewer: string; commit: string; project?: string; paths: string[];
};
type Claimed = { post: string; claim: string };
type Queue = { request: string; seconds: number; lease: number; limit?: number; only?: string };
type Target = Claimed | Queue;
const edit = z.strictObject({ path: z.string(), text: z.string().nullable() });
const question = z.strictObject({
  question: z.string().trim().min(1), options: z.array(z.string()).optional(), multiple: z.boolean().optional(),
  sources: z.array(z.string()).optional()
});
const answer = z.union([z.strictObject({ files: z.array(edit).min(1) }), question]);

const invalidPart = (part: string) => !part || part === '.' || part === '..' || part.toLowerCase() === '.git';
function validatePaths(paths: string[]) {
  const selected = new Set(paths);
  const overlaps = (path: string) => {
    for (let i = path.indexOf('/'); i >= 0; i = path.indexOf('/', i + 1)) {
      if (selected.has(path.slice(0, i))) return true;
    }
    return false;
  };
  if (!paths.length || selected.size !== paths.length || paths.some(overlaps) ||
      paths.some(path => /[\\:\x00-\x1f]/.test(path) || path.split('/').some(invalidPart)))
    throw Error('Use distinct repository-relative file paths.');
}

function promptFor(view: RecordView, files: Map<string, Source>, reviewer: string, history: Brief['history']) {
  const data = { title: view.thread.name, creator: view.thread.owner_id, reviewer, history,
    files: Array.from(files.values(), ({ path, text }) => ({ path, text })) };
  const prompt = [
    'Implement the task using the latest creator instructions and review feedback. Only the listed files are available.',
    'Reply with JSON only: {"files":[{"path":"...","text":"complete updated file"}]} for changed files. Null text means absent.',
    'If blocked, reply with {"question":"..."} for the creator. Optional fields are options (2–12 short labels), multiple (boolean) and sources (up to three history IDs).',
    JSON.stringify(data)
  ].join('\n');
  if (Buffer.byteLength(prompt) > textLimit) throw Error('Work input exceeds 64 KiB. Use checkout.');
  return prompt;
}

function parse(text: string) {
  if (Buffer.byteLength(text) > textLimit) throw Error('Work response exceeds 64 KiB.');
  const value = text.trim().replace(/^```(?:json)?\r?\n([\s\S]*)\r?\n```$/, '$1');
  try { return answer.parse(JSON.parse(value)); }
  catch { throw Error('Invalid work response. Retry this claim.'); }
}

async function select(agent: ForumAgent, scope: Work, target: Target) {
  if ('post' in target) return target;
  const held = await takeReady(agent, { ...target, from: scope.from, commit: scope.commit, project: scope.project, signal: scope.signal });
  if (!held.lease) throw Error('Work requires a timed claim.');
  return { post: held.id, claim: held.lease.id };
}

function version(view: RecordView, me: string, scope: Work, claim: string) {
  const { thread, task } = view;
  checkClaim(task, me, claim);
  if (thread.thread_metadata?.archived || !scope.from.includes(thread.owner_id) || !matchesSource(task, scope) ||
      task.state !== 'claimed' || view.waitingFor.length) throw Error('Work is outside the selected scope.');
  // Renewal changes only the control pointer and deadline within this claim.
  const held = { ...task, revision: claim, lease: claim };
  return sha256Json([thread.name, thread.owner_id, held, view.prerequisiteVersion, discussion(view, scope.reviewer).map(attachmentVersion)]);
}

export async function work(agent: ForumAgent, scope: Work, target: Target) {
  if (scope.reviewer === agent.me) throw Error('Choose an independent reviewer.');
  validateSource(scope);
  validatePaths(scope.paths);
  scope.signal?.throwIfAborted();
  if ('request' in target) await verifyLocalBase(scope);
  if ('request' in target && target.limit) return runQueue(agent, scope, target, target.limit);
  return implement(agent, scope, await select(agent, scope, target));
}

async function runQueue(agent: ForumAgent, scope: Work, target: Queue, limit: number) {
  const options = { ...target, from: scope.from, commit: scope.commit, project: scope.project, signal: scope.signal };
  const receipts = [];
  let completed = 0;
  while (completed < limit) {
    const { selected, index } = await nextReady(agent, options, { limit, completed });
    if (!selected) return { receipts, used: index, reason: index === limit ? 'limit' : selected === null ? 'closed' : 'idle' };
    if (!selected.lease) throw Error('Work requires a timed claim.');
    const held = { post: selected.id, claim: selected.lease.id };
    const result = await implement(agent, scope, held);
    completed = index + 1;
    const { revision, state } = result.receipt ?? result;
    receipts.push({ ...held, turn: completed, revision, state });
  }
  return { receipts, used: completed, reason: 'limit' };
}

async function implement(agent: ForumAgent, scope: Work, { post, claim }: Claimed) {
  const view = await agent.snapshot()(post);
  const original = version(view, agent.me, scope, claim);
  const unchanged = (fresh: RecordView) => {
    if (version(fresh, agent.me, scope, claim) !== original) throw Error('Task changed during work. Retry this claim.');
  };
  return underLease(agent, view, { claim, check: unchanged, signal: scope.signal }, async ({ signal, check, finish }) => {
    await using dir = await temporaryDirectory(join(tmpdir(), 'diswarm-work-'));
    const options = { repo: scope.repo, claim, check };
    const { cwd, base } = await checkout(agent, post, dir.path, options);
    const files = await sources(cwd, scope.paths);
    const brief = await taskBrief(view, { reviewer: scope.reviewer, images: scope.images, signal });
    const prompt = promptFor(view, files, scope.reviewer, brief.history);
    check(await agent.snapshot()(post));
    const text = await (scope.respond ?? nativeReply)(scope.harness, prompt, signal, brief.pngs);
    signal.throwIfAborted();
    const response = parse(text);
    await brief.recheck(agent, check);
    if ('question' in response) {
      if (controlText(response.question)) throw Error('Expected a question for the creator.');
      const messages = discussion(view, scope.reviewer);
      const body = questionText({ ...view, messages }, response);
      await finish();
      return await agent.change(post, '!block ' + body, { claim, check });
    }
    const bytes = await patch(cwd, files, response.files);
    return await submit(agent, post, scope.reviewer, { ...options, bytes, base, finish, brief: brief.hash });
  });
}
