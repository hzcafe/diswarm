import { canWork } from './forum-team.js';
import { execFile } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { readSharedFile } from './artifacts.js';
import { sha256Hex } from './digest.js';
import { summary, type ForumAgent } from './forum-agent.js';
import { checkClaim } from './forum-claims.js';
import { checkEvidence, checkoutEvidence, downloadPatch, expandedResults, instructionsLine, requireEvidence, resultsLine, verifyResult } from './forum-evidence.js';
import { attachmentVersion } from './forum-api.js';
import { compareIds, discordId, fileLimit } from './forum-task.js';
import { pickupGuidance } from './forum-guidance.js';
import { briefLine } from './forum-brief.js';
import { taskMessage } from './forum-text.js';
import { prepareWorkerCheckout, reviewerFile } from './swarm-provider.js';

type Read = ReturnType<ForumAgent['snapshot']>;
type View = Awaited<ReturnType<Read>>;
type Evidence = { task: string; entry: string; hash: string; base: string; read: () => Promise<Buffer> };
type Commit = { repository: string; revision: string };
type Patch = { hash: string; data: Buffer };
const exec = promisify(execFile);

async function submitted(view: View) {
  const candidate = view.task.review ?? view.task.approved;
  return candidate && downloadPatch(view, candidate.message, candidate.hash);
}

async function rootFor(view: View, repository = process.cwd()): Promise<Commit> {
  const revision = view.task.commit;
  if (!revision) throw new Error('Use a task pinned to a Git commit.');
  if (view.evidenceIssue?.scope === 'dependency') requireEvidence(view);
  if (view.waitingFor.length || view.task.state === 'cancelled') throw new Error('This task is not ready.');
  return { repository: await realpath(repository), revision };
}

export async function scratch<T>(work: (path: string) => Promise<T>) {
  const dir = await mkdtemp(join(tmpdir(), 'diswarm-verify-'));
  try { return await work(join(dir, 'checkout')); }
  finally { await rm(dir, { recursive: true, force: true }); }
}

function evidence(view: View): Evidence {
  const proof = view.task.approved;
  if (!proof) throw new Error('Prerequisite lacks a reviewed patch.');
  let bytes: Buffer | undefined;
  return { task: view.thread.id, entry: proof.message, hash: proof.hash, base: proof.base,
    async read() {
      bytes ??= (await downloadPatch(view, proof.message, proof.hash)).data;
      return bytes;
    } };
}

type Step = Evidence & { expectedBase?: string };

// Only an exact prefix represents the ancestor's own checkout. Sibling branches can have different bases.
async function planStep(root: Commit, patch: Evidence, parents: Evidence[], ordered: Step[]): Promise<Step> {
  if (parents.length && parents.length === ordered.length && parents.every((p, i) => p.task === ordered[i]?.task))
    {return { ...patch, expectedBase: patch.base };}
  const base = parents.length ? await scratch(cwd =>
    prepareWorkerCheckout({ ...root, cwd, id: patch.task }, { prerequisites: parents })) : root.revision;
  if (patch.base !== base) throw new Error('Prerequisite was reviewed on a different base.');
  return patch;
}

export async function prerequisites(root: Commit, roots: string[], read: Read) {
  const visited = new Map<string, Evidence[]>();
  const ordered: Step[] = [];
  const visit = async (id: string): Promise<Evidence[]> => {
    const saved = visited.get(id);
    if (saved) return saved;
    const prior = await read(id);
    if (prior.task.state !== 'done') throw new Error('Prerequisite is incomplete.');
    const parents = await collect(prior.task.needs);
    if (prior.task.commit) {
      if (prior.task.commit !== root.revision) throw new Error('Prerequisites use different Git commits.');
      const patch = evidence(prior);
      ordered.push(await planStep(root, patch, parents, ordered));
      parents.push(patch);
    } else if (!roots.includes(id)) await verifyResult(prior);
    visited.set(id, parents);
    return parents;
  };
  async function collect(ids: string[]) {
    const inputs = new Map<string, Evidence>();
    for (const id of ids) for (const input of await visit(id)) inputs.set(input.task, input);
    return [...inputs.values()];
  }
  for (const id of roots) await visit(id);
  return ordered;
}

async function apply(cwd: string, patch: Patch) {
  const file = reviewerFile(patch.hash, true);
  await exec('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'protocol.allow=never', 'apply', '--index', '--', file], {
    cwd, env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' }
  });
}

type Plan = { root: Commit; view: View; read: Read; candidate?: Patch };

function reviewHistory(view: View) {
  const { task, messages, accepted } = view;
  const submission = task.review?.message ?? task.approved?.message;
  if (!submission) return [];
  return messages.filter(m => compareIds(m.id, submission) > 0 && accepted.has(m.id) &&
    /^!(ask|clarify)\s/.test(m.content.trimStart())).map(m => ({
      ...taskMessage(view, m), replyTo: m.message_reference?.message_id
    }));
}

function details(view: View) {
  const { task } = view;
  return { ...view.guidance && { operatorGuidance:pickupGuidance(view) }, submission: task.review?.message ?? task.approved?.message,
    ...view.prerequisiteDecisions && { prerequisiteDecisions:view.prerequisiteDecisions },
    reviewId: task.state === 'review' ? task.revision : undefined, discussion: reviewHistory(view) };
}

async function build(cwd: string, { root, view, read, candidate }: Plan) {
  const inputs = await prerequisites(root, view.task.needs, read);
  const spec = { ...root, cwd, id: view.thread.id, reviewInMetadata: true as const };
  const base = await prepareWorkerCheckout(spec, { candidate, prerequisites: inputs });
  const approved = view.task.approved;
  const expected = view.task.review?.base ?? approved?.base;
  if (expected && base !== expected) throw new Error('Patch was submitted against a different checkout.');
  if (candidate) await apply(cwd, candidate);
  return { cwd, base, commit: root.revision, ...details(view), prerequisiteResults: await expandedResults(view),
    sha256: candidate?.hash, prerequisites: inputs.map(({ task, entry, hash }) => ({ task, message: entry, sha256: hash })) };
}

export async function inCheckout<T>(output: string, work: (cwd: string) => Promise<T>) {
  const dir = await mkdtemp(join(await realpath(output), 'diswarm-'));
  try { return await work(join(dir, 'work')); }
  catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

type CheckoutOptions = { repo?: string; claim?: string; check?: (view: View) => void };

export async function checkout(agent: ForumAgent, id: string, output: string, options: CheckoutOptions = {}) {
  const read = agent.snapshot(); const view = await read(id);
  checkClaim(view.task, agent.me, options.claim);
  options.check?.(view);
  const root = await rootFor(view, options.repo);
  return inCheckout(output, async cwd => {
    const result = await build(cwd, { root, view, read, candidate: await submitted(view) });
    const current = await agent.snapshot()(id);
    checkClaim(current.task, agent.me, options.claim);
    options.check?.(current);
    checkEvidence(current, checkoutEvidence(view));
    if (!options.check && current.task.revision !== view.task.revision) throw new Error('The task changed during verification.');
    return result;
  });
}

type Submission = { usage?:string; repo?: string; claim?: string } & (
  { file: string; brief?: never; check?: never; finish?: never } | { bytes: Buffer; base: string; brief?: string; check: (view: View) => void; finish: () => Promise<void> }
);

async function verifiedPatch(view: View, read: Read, options: Submission) {
  const root = await rootFor(view, options.repo);
  const { bytes } = 'file' in options
    ? await readSharedFile(resolve(options.file), [process.cwd()], fileLimit, new Set(['.patch', '.diff'])) : options;
  const candidate = { hash: sha256Hex(bytes), data: bytes };
  const { base } = await scratch(cwd => build(cwd, { root, view, read, candidate }));
  if ('base' in options && base !== options.base) throw new Error('The working base changed before submission.');
  return { base, bytes, hash: candidate.hash };
}

function checkSubmission({task}:View, actor:string, reviewer:string) {
  if (!canWork(task.team,actor,reviewer)) throw new Error('Check the worker and reviewer on this plan.');
  if (reviewer===actor || task.holder!==actor || task.state!=='claimed')
    {throw new Error('Only the holder can submit to an independent reviewer.');}
}

export async function submit(agent: ForumAgent, id: string, reviewer: string, options: Submission) {
  const read = agent.snapshot(); const view = await read(id);
  const target = discordId(reviewer);
  checkClaim(view.task, agent.me, options.claim);
  const { check, finish } = options;
  check?.(view);
  checkSubmission(view,agent.me,target);
  const { base, bytes, hash } = await verifiedPatch(view, read, options);
  const instructions = instructionsLine(view, target);
  const extra = briefLine(options.brief) + resultsLine(view) + instructions;
  const command = `!submit <@${target}> ${base} ${hash}` + extra;
  // Drain a renewal before replying to the latest control, including one confirmed during verification.
  if (finish) await finish();
  const expected = check ? undefined : view.task.revision;
  const confirm = check ?? ((fresh: View) => {
    if (instructionsLine(fresh, target) !== instructions) throw new Error('Task instructions changed before submission.');
  });
  const result = await agent.change(id, command, { expected, usage:options.usage, patch: bytes, claim: options.claim, check:confirm, evidence: checkoutEvidence(view) });
  const fresh = await agent.snapshot()(id);
  checkEvidence(fresh, checkoutEvidence(view));
  const message = fresh.messages.find(m => m.id === result.receipt?.revision);
  if (!message || attachmentVersion(message) !== result.receipt?.version) throw new Error('The submitted patch evidence changed.');
  await downloadPatch(fresh, message.id, hash);
  return { ...summary(fresh), receipt: result.receipt };
}

type ReviewOptions = {
  repo?: string;
  check?: (view: View) => void;
  inspect?: (cwd: string, candidate: Buffer) => Promise<void>;
};

export async function verifyReview(agent: ForumAgent, id: string, message: string, options: ReviewOptions) {
  const read = agent.snapshot(); const view = await read(id);
  const { review, revision } = view.task;
  if (view.task.state !== 'review' || review?.reviewer !== agent.me || revision !== discordId(message)) throw new Error('This review is unavailable or stale.');
  options.check?.(view);
  const root = await rootFor(view, options.repo);
  const candidate = await downloadPatch(view, review.message, review.hash);
  await scratch(async cwd => {
    await build(cwd, { root, view, read, candidate });
    await options.inspect?.(cwd, candidate.data);
  });
  return { view, candidate };
}

export async function accept(agent: ForumAgent, id: string, message: string, options: { note: string; repo?: string }) {
  const { candidate, view } = await verifyReview(agent, id, message, options);
  const note = options.note ? '\n' + options.note : '';
  return agent.change(id, `!accept ${message} ${candidate.hash}${note}`, { expected: message, evidence: checkoutEvidence(view) });
}
