import { link, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { sha256Hex, sha256Json } from './digest.js';
import type { ForumAgent, RecordView } from './forum-agent.js';
import { attachmentBytes, attachmentVersion, messageVersion, type ForumMessage } from './forum-api.js';
import { planDecisions, recentDecisions } from './forum-decisions.js';
import { mention } from './forum-delegation.js';
import { attachedReply, readReply, replyHash } from './forum-reply.js';
import { pickupGuidance } from './forum-guidance.js';
import { textLimit } from './forum-task.js';
import { discussion } from './forum-text.js';
import { temporaryDirectory } from './temporary-directory.js';

export type FileTarget = { output: string; sha256?: string; version?: string };
type FileSource = { starter: ForumMessage; target: ForumMessage };

// The CDN can still serve a signed URL after the message or its audience changes.
function sourceVersion({ starter, target }: FileSource) {
  const ref = target.message_reference;
  return sha256Json([starter.id === target.id ? null : attachmentVersion(starter), attachmentVersion(target),
    target.webhook_id, target.author.bot, ref?.guild_id, ref?.channel_id, ref?.type]);
}

export async function saveAttachment(id: string, destination: FileTarget, read: () => Promise<FileSource>) {
  const { output, sha256: expected, version: event } = destination;
  for (const digest of [expected, event]) {
    if (digest !== undefined && !/^[a-f0-9]{64}$/.test(digest)) throw new Error('Supply a lowercase SHA-256 digest.');
  }
  const source = await read();
  if (event && messageVersion(source.target) !== event) throw new Error('The message version changed.');
  const file = source.target.attachments.find(a => a.id === id);
  if (!file) throw new Error('File unavailable on this post.');
  const version = sourceVersion(source);
  const data = await attachmentBytes(file, source.target.channel_id);
  const sha256 = sha256Hex(data);
  if (expected && sha256 !== expected) throw new Error('Discord attachment digest mismatch.');
  if (sourceVersion(await read()) !== version) throw new Error('The attachment source changed during download.');
  await using scratch = await temporaryDirectory(join(dirname(resolve(output)), '.diswarm-download-'));
  const path = join(scratch.path, 'file');
  await writeFile(path, data, { flag: 'wx', mode: 0o600 });
  await link(path, output);
  return { path: output, bytes: data.length, sha256 };
}

function outcome({ task, thread }: RecordView) {
  return { task: thread.id, owner: thread.owner_id, message: task.revision,
    author: task.approved?.reviewer ?? task.holder, result: task.result,
    ...task.approved && { submission: task.approved.message, sha256: task.approved.hash } };
}

export type PrerequisiteResult = ReturnType<typeof outcome>;

function resultFile({ task, messages }: RecordView) {
  if (task.state !== 'done' || task.approved || !task.result) return undefined;
  const message = messages.find(m => m.id === task.revision);
  if (!message?.author.bot) return undefined;
  const reply = { ...message, content:task.result };
  return attachedReply(reply) ? reply : undefined;
}

async function resultText(message: ForumMessage, expected?: string) {
  const hash = replyHash(message);
  if (!hash || (expected && hash !== expected)) throw new Error('The full task result is unavailable.');
  return readReply(message, hash, textLimit);
}

export async function verifyResult(view: RecordView, expected?: string) {
  requireEvidence(view);
  const file = resultFile(view);
  if (file) return resultText(file, expected);
  if (expected) throw new Error('The full task result is unavailable.');
  return view.task.result;
}

export async function verifyDelivery(agent: ForumAgent, view: RecordView, expected: string) {
  const evidence = checkoutEvidence(view);
  await verifyResult(view, expected);
  checkEvidence(await agent.snapshot()(view.thread.id), evidence);
}

export async function expandedResults({ prerequisiteResults, prerequisiteFiles }: RecordView) {
  if (!prerequisiteFiles?.length || !prerequisiteResults) return prerequisiteResults;
  const results = [];
  for (const entry of prerequisiteResults) {
    const file = prerequisiteFiles.find(m => m.id === entry.message && m.channel_id === entry.task);
    results.push(file ? { ...entry, result:await resultText(file) } : entry);
  }
  return results;
}

const guidanceMarker = '\n-# Guidance SHA-256 ';
const instructionsMarker = guidanceMarker + 'v2 ';

const problems = {
  inputs: 'The inputs to the written answer changed. Check the original task and prerequisites.',
  instructions: 'The guidance differs from the submission. Check the original evidence and operator notes.',
  results: 'Prerequisite results changed. Inspect the original tasks.',
  source: 'The evidence is missing or changed. Check the original task.'
};
export type EvidenceIssue = { scope:'patch'|'writing'|'dependency'; reason:keyof typeof problems };

class StaleEvidence extends Error {
  constructor(readonly reason: EvidenceIssue['reason']) { super(problems[reason]); }
}

export function requireEvidence(view: RecordView) {
  if (view.evidenceIssue) throw new StaleEvidence(view.evidenceIssue.reason);
}

function instructionsVersion(view: RecordView, reviewer?: string) {
  const { thread, task } = view;
  const history = discussion(view, reviewer).map(attachmentVersion);
  return sha256Json([thread.id, thread.name, thread.owner_id, task.holder, reviewer, history, view.guidance && pickupGuidance(view)]);
}

export function instructionsLine(view: RecordView, reviewer: string) {
  return instructionsMarker + '`' + instructionsVersion(view, reviewer) + '`';
}

export function writingInputs(view: RecordView) {
  return sha256Json([instructionsVersion(view), view.prerequisiteVersion]);
}

function writingIssue(view: RecordView, expected: string): EvidenceIssue | undefined {
  const end = view.messages.findIndex(m => m.id === view.task.revision);
  if (end < 0) return { scope:'writing', reason:'source' };
  try {
    const original = { ...view, messages:view.messages.slice(0,end) };
    if (writingInputs(original) === expected) return undefined;
    return { scope:'writing', reason:'inputs' };
  } catch {
    return { scope:'writing', reason:'source' };
  }
}

// A rejection or reassignment can reach Discord before the author confirms the upload.
function originalInstructions(view: RecordView, submission: ForumMessage) {
  if (!submission.content.includes(instructionsMarker)) return '';
  const reviewer = submission.content.split(' ', 2)[1]?.match(mention)?.[1];
  const index = view.messages.findIndex(m => m.id === submission.id);
  if (!reviewer || index < 0) throw new Error('Missing original review assignment.');
  const task = { ...view.task, holder: submission.author.id, review: undefined };
  return instructionsLine({ ...view, task, messages: view.messages.slice(0, index) }, reviewer);
}

function checkGuidance(view: RecordView, submission: ForumMessage) {
  const notes = submission.content.replace(/^[^\n]*/, '');
  const start = notes.indexOf(guidanceMarker);
  if (start < 0 && !view.guidance) return notes;
  // The first format covered only the operator notes at pickup.
  const proof = originalInstructions(view, submission) ||
    (view.guidance && guidanceMarker + '`' + sha256Json(pickupGuidance(view)) + '`');
  if (!proof || start < 0 || notes.slice(start) !== proof)
    {throw new StaleEvidence('instructions');}
  return notes.slice(0, start);
}

const resultsMarker = '\n-# Results SHA-256 ';
const decisionsMarker = '\n-# Decisions SHA-256 ';

export function resultsLine({ prerequisiteResults, prerequisiteDecisions }: RecordView) {
  if (!prerequisiteResults) return '';
  const results = resultsMarker + '`' + sha256Json(prerequisiteResults) + '`';
  return prerequisiteDecisions ? results + decisionsMarker + '`' + prerequisiteDecisions.version + '`' : results;
}

// Older submissions have no result digest. Their Git base still identifies the reviewed patches.
export function submissionBrief(view: RecordView, submission: ForumMessage) {
  const notes = checkGuidance(view, submission);
  const start = notes.indexOf(resultsMarker);
  if (start < 0 && notes.includes(decisionsMarker)) throw new Error('Missing prerequisite results.');
  if (start < 0) return notes;
  if (notes.slice(start) !== resultsLine(view)) throw new StaleEvidence('results');
  return notes.slice(0, start);
}

// A completed task keeps its original approval even when its inputs no longer match.
export function resultIssue(view: RecordView): EvidenceIssue | undefined {
  if (view.task.writtenInputs) return writingIssue(view, view.task.writtenInputs);
  const candidate = view.task.review ?? view.task.approved;
  if (!candidate) return undefined;
  const message = view.messages.find(m => m.id === candidate.message);
  if (!message) return { scope:'patch', reason:'source' };
  try { submissionBrief(view, message); }
  catch (error) {
    return { scope:'patch', reason:error instanceof StaleEvidence ? error.reason : 'source' };
  }
  return undefined;
}

export async function downloadPatch(view: RecordView, message: string, hash: string) {
  const submission = view.messages.find(m => m.id === message);
  const file = submission?.attachments[0];
  if (!submission || !file || !view.accepted.has(message)) throw new Error('Missing patch evidence.');
  submissionBrief(view, submission);
  const data = await attachmentBytes(file, view.thread.id);
  if (sha256Hex(data) !== hash) throw new Error('Discord patch digest mismatch.');
  return { hash, data };
}

export type CheckoutEvidence = { base: string; submission?: string; resultFile?: string };

export function checkoutEvidence(view: RecordView): CheckoutEvidence {
  const { thread, task, messages, waitingFor } = view;
  const guidance = view.guidance ? [pickupGuidance(view)] : [];
  const writing = task.writtenInputs ? [task.writtenInputs, view.evidenceIssue] : [];
  const base = sha256Json([thread.id, thread.owner_id, task.commit, task.needs, waitingFor, view.prerequisiteVersion, ...guidance, ...writing]);
  const candidate = task.review ?? task.approved;
  if (!candidate) {
    const file = resultFile(view);
    return file ? { base, resultFile:attachmentVersion(file) } : { base };
  }
  const message = messages.find(m => m.id === candidate.message);
  if (!message) throw new Error('Missing patch evidence.');
  const instructions = view.evidenceIssue ?? originalInstructions(view, message);
  const version = attachmentVersion(message);
  return { base, submission: instructions ? sha256Json([version, instructions]) : version };
}

function usesDecisions({ task, messages }: RecordView) {
  // A legacy submitter only saw the results, even if a parent also had a question.
  const patch = task.review?.message ?? task.approved?.message;
  return !patch || messages.find(m => m.id === patch)?.content.includes(decisionsMarker);
}

function inheritedDecisions(view: RecordView, completed: RecordView[]) {
  const { task, thread } = view;
  if (!task.plan || !task.inboxFor || !task.inboxBot || !usesDecisions(view)) return undefined;
  const rows = planDecisions(completed, parent =>
    parent.thread.owner_id === thread.owner_id && parent.task.plan === task.plan &&
    parent.task.inboxFor === task.inboxFor && parent.task.inboxBot === task.inboxBot);
  if (!rows.length) return undefined;
  const recent = recentDecisions(rows, false);
  const history = rows.map(({ post, question, asker, text, answer, evidenceUnavailable }) =>
    [post, question, asker, text, answer, evidenceUnavailable]);
  return { ...recent, version: sha256Json([recent, history]) };
}

export type PrerequisiteDecisions = NonNullable<ReturnType<typeof inheritedDecisions>>;

// A completed non-code task can carry an entire branch of reviewed patches into another checkout.
type Prerequisites = Pick<RecordView, 'prerequisiteFiles' | 'prerequisiteResults' | 'prerequisiteDecisions' | 'prerequisiteVersion'>;

export function prerequisiteEvidence(parents: Array<RecordView | undefined>, view: RecordView): Prerequisites {
  if (!parents.length) return {};
  const completed = parents.filter((parent): parent is RecordView => parent?.task.state === 'done');
  const ready = completed.length === parents.length;
  const prerequisiteDecisions = ready ? inheritedDecisions(view, completed) : undefined;
  const results = completed.map(outcome);
  const files = completed.map(resultFile).filter((m): m is ForumMessage => !!m);
  return {
    ...files.length && { prerequisiteFiles:files },
    prerequisiteResults: ready ? results : undefined,
    ...prerequisiteDecisions && { prerequisiteDecisions },
    prerequisiteVersion: sha256Json([results, completed.map(checkoutEvidence), ...prerequisiteDecisions ? [prerequisiteDecisions.version] : []])
  };
}

export function checkEvidence(view: RecordView, expected: CheckoutEvidence) {
  const actual = checkoutEvidence(view);
  if (actual.base !== expected.base || (expected.submission && actual.submission !== expected.submission) ||
      (expected.resultFile && expected.resultFile !== actual.resultFile))
    {throw new Error('Checkout evidence changed during verification. Read the task again.');}
}
