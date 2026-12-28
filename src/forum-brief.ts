import { sha256Hex, sha256Json } from './digest.js';
import type { ForumAgent, RecordView } from './forum-agent.js';
import { attachmentVersion } from './forum-api.js';
import { expandedResults, submissionBrief } from './forum-evidence.js';
import { measurement } from './forum-meter.js';
import { checkFiles, mediaFile, previews } from './forum-media.js';
import { discussion, taskMessage } from './forum-text.js';

type Options = { reviewer?: string; images?: boolean; signal?: AbortSignal };
type Source = ReturnType<typeof mediaFile>;
type Proof = { message: string; version: string; hashes: string[] };
export type Brief = Awaited<ReturnType<typeof taskBrief>>;

function plan(view: RecordView, options: Options) {
  const reviewer = options.reviewer ?? view.task.review?.reviewer;
  const participants = new Set([view.thread.owner_id, view.task.holder, reviewer, view.task.review?.originalReviewer]);
  const selected = discussion(view, reviewer);
  checkFiles(selected);
  return selected.map(message => {
    if (message.components.length || (message.embeds.length && !(view.accepted.has(message.id) && measurement(view.task,message)))) throw new Error('Review non-text discussion with checkout.');
    if (message.attachments.length && !participants.has(message.author.id))
      {throw new Error('Review files from earlier participants with checkout.');}
    const files = message.attachments.map(file => mediaFile(file, view.thread.id, !!options.images));
    return { message, files };
  });
}

async function read(source: Source, images: ReturnType<typeof previews>, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const bytes = await source.read();
  signal?.throwIfAborted();
  const decoded = await source.decode(bytes);
  const data = { id: source.file.id, name: source.file.filename, sha256: sha256Hex(bytes) };
  if ('text' in decoded) return { ...data, text: decoded.text };
  return { ...data, image: await images.add(decoded.png), preview: decoded.kind };
}

export const briefLine = (hash?: string) => hash ? '\n-# Brief SHA-256 `' + hash + '`' : '';

// A later clarification belongs to the reviewer. Only earlier attachments were available to the author.
function authorProof(view: RecordView, proofs: Proof[]) {
  const review = view.task.review;
  if (!review) return proofs.length ? sha256Json(proofs) : undefined;
  const index = view.messages.findIndex(m => m.id === review.message);
  const submission = view.messages[index];
  if (!submission) throw new Error('Missing task submission.');
  const prior = new Set(view.messages.slice(0, index).map(m => m.id));
  const files = proofs.filter(p => prior.has(p.message));
  const expected = files.length ? briefLine(sha256Json(files)) : '';
  const saved = submissionBrief(view, submission);
  if ((expected || saved.includes('Brief SHA-256')) && saved !== expected)
    {throw new Error('The attached brief differs from the submission. Inspect the task before reviewing.');}
  return undefined;
}

async function verify(view: RecordView, proofs: Proof[], options: Options) {
  const messages = new Map(view.messages.map(m => [m.id, m]));
  for (const proof of proofs) {
    const message = messages.get(proof.message);
    if (!message || attachmentVersion(message) !== proof.version) throw new Error('Task attachments changed.');
    for (const [i, file] of message.attachments.entries()) {
      options.signal?.throwIfAborted();
      const data = await mediaFile(file, view.thread.id, !!options.images).read();
      if (sha256Hex(data) !== proof.hashes[i]) throw new Error('Task attachment digest changed.');
    }
  }
}

export async function taskBrief(view: RecordView, options: Options = {}) {
  const history = []; const proofs: Proof[] = [];
  const images = previews();
  for (const { message, files } of plan(view, options)) {
    const entry = taskMessage(view, message);
    if (!files.length) {
      history.push(entry);
      continue;
    }
    const attachments = [];
    for (const file of files) attachments.push(await read(file, images, options.signal));
    proofs.push({ message: message.id, version: attachmentVersion(message), hashes: attachments.map(a => a.sha256) });
    history.push({ ...entry, attachments });
  }
  const prerequisiteResults = await expandedResults(view);
  const recheck = async (agent: ForumAgent, check: (fresh: RecordView) => void) => {
    if (!proofs.length && !view.prerequisiteFiles) return;
    const fresh = await agent.snapshot()(view.thread.id);
    check(fresh);
    await verify(fresh, proofs, options);
    if (view.prerequisiteFiles) await expandedResults(fresh);
    options.signal?.throwIfAborted();
  };
  return { history, prerequisiteResults, prerequisiteDecisions: view.prerequisiteDecisions, pngs: images.pngs, hash: authorProof(view, proofs), recheck };
}
