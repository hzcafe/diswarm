import { sha256Hex, sha256Json } from './digest.js';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import type { MessageView } from '@vercel/board';
import { matchesFields } from './validation.js';
import { temporaryDirectory } from './temporary-directory.js';
import { copyEdits, publishEdits, type CopyEdit } from './board-publication-edit.js';
import { replyTip } from './board-reply-tip.js';
import { copyRegular } from './board-backup.js';
import { readReply, unavailable } from './board-publication-reply.js';
import { readSignedTaskStage, type PublicationBindings } from './board-task-stage.js';
import type { BoardService } from './board-service.js';
import type { ArtifactConfig } from './config.js';
import { outboxDelivery, type Store } from './store.js';
import { sameNamedFile, type Artifact, type Delivery, type UploadedFile } from './types.js';

export { publishedArtifact } from './board-publication-reply.js';

type Binding = PublicationBindings[number];
type Receipt = Binding & { origin: string; native: string; actor: string; digest: string; entry: number };
export function publicationTable(store: Store) {
  store.db.exec(`CREATE TABLE IF NOT EXISTS board_native_publications(
    forum TEXT NOT NULL, origin TEXT NOT NULL, native TEXT NOT NULL, task TEXT NOT NULL, actor TEXT NOT NULL,
    digest TEXT NOT NULL, entry INTEGER NOT NULL, post TEXT NOT NULL, boundary TEXT NOT NULL, adoption INTEGER NOT NULL,
    PRIMARY KEY(forum,origin,native), UNIQUE(forum,entry));
    CREATE TABLE IF NOT EXISTS board_native_copy_edits(forum TEXT NOT NULL,origin TEXT NOT NULL,native TEXT NOT NULL,revision INTEGER NOT NULL,
    journal TEXT NOT NULL,entry INTEGER NOT NULL,before_copy TEXT,PRIMARY KEY(forum,origin,native,revision),UNIQUE(forum,entry))`);
}
export function attachmentReceiptKey(post: string, message: string, delivery: Delivery) {
  const correction = delivery.boardTask?.contributor?.correction;
  return correction?.ticket
    ? 'managed-attachments:' + correction.ticket + ':' + correction.previous + ':' + post + ':' + message
    : 'attachments:' + post + ':' + message;
}
function expectedFiles(delivery: Delivery) {
  const expected: Array<{ name: string; hash: string }> = [...(delivery.artifacts ?? [])];
  if (delivery.file) expected.unshift({ name: delivery.file.name, hash: sha256Hex(delivery.file.content) });
  return expected;
}
export function confirmedFiles(
  store: Pick<Store, 'getMeta'>,
  post: string,
  message: string,
  delivery: Delivery
): UploadedFile[] | undefined {
  const expected = expectedFiles(delivery);
  const raw = store.getMeta(attachmentReceiptKey(post, message, delivery));
  if (raw == null && delivery.boardTask?.contributor?.correction?.ticket) return undefined;
  const files: UploadedFile[] = JSON.parse(raw ?? '[]');
  const confirmed = files.length === expected.length &&
    expected.every((e) => files.some((f) => sameNamedFile(f, e) && /^[1-9]\d{0,19}$/.test(f.id)));
  return confirmed ? files : undefined;
}
const receiptColumns = 'origin,native,task,actor,digest,entry,post,boundary,adoption';

export function recordPublication(store: Store, forum: string, receipt: Receipt) {
  const { origin, native, task, actor, digest, entry, post, boundary, adoption } = receipt;
  store.db.query(`INSERT INTO board_native_publications(forum,${receiptColumns}) VALUES(?,?,?,?,?,?,?,?,?,?)`)
    .run(forum, origin, native, task, actor, digest, entry, post, boundary, adoption);
}

function inspectDelivery(store: Store, forum: string, receipt: Receipt) {
  const row = outboxDelivery(store.db, 'board-entry:' + forum + ':' + receipt.entry, receipt.post);
  if (!row) throw unavailable();
  const delivery: Delivery = JSON.parse(row.payload);
  const { message, blocked, partial, pending } = row;
  const nativeRevision = delivery.boardTask?.publication?.revision;
  function status() {
    if (blocked) return 'blocked' as const;
    if (partial) return 'partial' as const;
    if (pending) return 'pending' as const;
    if (!message) return 'detached' as const;
    const files = confirmedFiles(store, receipt.post, message, delivery);
    return files ? { message, delivery, files } : 'incomplete' as const;
  }
  return { message, revision: nativeRevision ? { nativeRevision } : {}, status: status() };
}

export function publicationReceipt(store: Store, forum: string, origin: string, native: string) {
  const receipt = store.db.query<Receipt, [string, string, string]>(
    'SELECT ' + receiptColumns + ' FROM board_native_publications WHERE forum=? AND origin=? AND native=?'
  ).get(forum, origin, native);
  if (!receipt) return undefined;
  const { message, revision, status } = inspectDelivery(store, forum, receipt);
  const result = typeof status === 'string' ? { message, state: status } : { message: status.message, state: 'delivered' as const };
  return { ...receipt, ...result, ...revision };
}

export type PublishedCopy = Receipt & {
  message: string;
  delivery: Delivery;
  files: UploadedFile[];
  edits?: CopyEdit[];
};

export type PublicationContent = {
  event: string; text: string; attachments: MessageView['attachments']; artifacts: Artifact[]; replyTo?: string;
};
export function publicationDigest(binding: Binding, actor: string, content: PublicationContent) {
  const { event, text, attachments, artifacts, replyTo } = content;
  return sha256Json([binding, actor, event, text, attachments, artifacts, replyTo ?? null]);
}
function receiptSignature(secret: string, forum: string, origin: string, copies: PublishedCopy[]) {
  return createHmac('sha256', secret)
    .update(JSON.stringify(['discordex-native-receipts-v1', forum, origin, copies]))
    .digest('hex');
}
export function exportPublications(store: Store, forum: string, origin: string) {
  return store.db.transaction(() => {
    const copies: PublishedCopy[] = [];
    const receipts = store.db.query<Receipt, [string, string]>(
      'SELECT ' + receiptColumns + ' FROM board_native_publications WHERE forum=? AND origin=? ORDER BY entry'
    );
    for (const receipt of receipts.iterate(forum, origin)) {
      const { status, revision } = inspectDelivery(store, forum, receipt);
      if (typeof status === 'string') throw new Error('Settle native publications before exporting receipts.');
      const edits = copyEdits(store, forum, origin, receipt.native);
      if (revision.nativeRevision !== edits.at(-1)?.revision) throw new Error('The publication revision and delivery disagree.');
      copies.push({ ...receipt, ...status, ...(edits.length ? { edits } : {}) });
    }
    const secret = store.getMeta('board-secret:' + forum);
    if (!secret || !copies.length) throw new Error('No settled publications for this origin.');
    return { format: 1, forum, origin, copies, signature: receiptSignature(secret, forum, origin, copies) };
  }).deferred();
}
type SignedPublications = ReturnType<typeof exportPublications>;
function validSignature(signed: SignedPublications, secret: string | null | undefined, forum: string, origin: string) {
  return !!secret &&
    signed.format === 1 &&
    signed.forum === forum &&
    signed.origin === origin &&
    Array.isArray(signed.copies) &&
    signed.copies.length > 0 &&
    /^[0-9a-f]{64}$/.test(signed.signature) &&
    timingSafeEqual(
      Buffer.from(signed.signature, 'hex'),
      Buffer.from(receiptSignature(secret, forum, origin, signed.copies), 'hex')
    );
}
export async function readPublicationExport(path: string | undefined, store: Store, forum: string, origin: string) {
  const copies = new Map<string, PublishedCopy>();
  if (!path) return copies;
  const signed: SignedPublications = JSON.parse(await readFile(path, 'utf8'));
  if (!validSignature(signed, store.getMeta('board-secret:' + forum), forum, origin))
    {throw new Error('Invalid native publication receipt signature or origin.');}
  for (const copy of signed.copies) {
    if (copies.has(copy.native) || copy.origin !== origin) throw new Error('Invalid native publication identity.');
    copies.set(copy.native, copy);
  }
  return copies;
}

export function currentPublication(board: BoardService, binding: Binding) {
  const task = board.tasks.inThread(binding.post);
  return (
    task?.id === binding.task &&
    task.recordAfter === binding.boundary &&
    board.tasks.snapshotDiscussion(task).after === binding.adoption
  );
}

export type NativePublish = {
  limits: ArtifactConfig; secret: string; actor: string; task: string;
  stage: string; writer: string; native: string; revision?: number;
};
type NativeReply = Awaited<ReturnType<typeof readReply>>;
type StageReport = Awaited<ReturnType<typeof readSignedTaskStage>>['report'];
type DiscussionCopy = StageReport['discussion']['copies'][number];
type Publishing = {
  store: Store; board: BoardService; request: NativePublish; report: StageReport; binding: Binding;
  forum: string; origin: string; reply: NativeReply;
};

async function snapshotReply(request: NativePublish, report: StageReport, root: string) {
  const { stage, writer, native, actor, limits, revision } = request;
  const original = await realpath(join(stage, 'upstream'));
  const changed = await realpath(writer);
  if (
    changed === original ||
    changed.startsWith(original + sep) ||
    original.startsWith(changed + sep) ||
    !(await lstat(join(changed, 'local.db'))).isFile()
  )
    {throw unavailable();}
  await using scratch = await temporaryDirectory(join(tmpdir(), 'discordex-publish-'));
  if (scratch.path.startsWith(changed + sep)) throw unavailable();
  await copyRegular(changed, scratch.path);
  // Awaiting here keeps the scratch copy until the reply has been read from it.
  return await readReply(scratch.path, { report, root, native, actor, limits, revision });
}

function checkWithdrawn({ store, board, forum, request }: Publishing, copy: DiscussionCopy) {
  const currentTask = board.tasks.get(request.task);
  if (!copy.withdrawn) {
    board.tasks.checkDiscussionEntry(currentTask, copy.entry);
    return;
  }
  const tip = replyTip(store.db, forum, currentTask, { selected: copy.entry });
  // The stage manifest is parsed JSON, so its signed direction is checked again here.
  const direction: string = copy.direction;
  if (direction !== 'outgoing' || !tip.removed || !matchesFields(tip, { revision: copy.revision, actor: copy.actor }))
    {throw unavailable();}
}

function checkIncoming({ board, request }: Publishing, copy: DiscussionCopy, correction: boolean) {
  const current = board.tasks.source(copy.post, copy.message);
  if (current?.task !== request.task || (!correction && current.seq !== copy.revision) || current.type === 'message.deleted')
    {throw unavailable();}
}

function checkOutgoing({ store, forum }: Publishing, copy: DiscussionCopy, correction: boolean) {
  const sent = outboxDelivery(store.db, 'board-entry:' + forum + ':' + copy.entry, copy.post);
  if (!sent?.delivered || !copy.delivery || sent.message !== copy.message ||
    sent.generation !== copy.delivery.generation || (!correction && sent.revision !== copy.delivery.revision))
    {throw unavailable();}
}

function copyReplyTarget(p: Publishing, copy: DiscussionCopy, correction: boolean) {
  checkWithdrawn(p, copy);
  if (copy.direction === 'incoming') checkIncoming(p, copy, correction);
  else checkOutgoing(p, copy, correction);
  return copy.message;
}

function publishedReplyTarget({ store, forum, origin, binding, request }: Publishing, native: string) {
  const parent = publicationReceipt(store, forum, origin, native);
  if (parent?.state !== 'delivered' || !matchesFields(parent, { task: request.task, post: binding.post, adoption: binding.adoption }))
    {throw unavailable();}
  return parent.message;
}

function replyTarget(p: Publishing, correction: boolean) {
  const { replyTo } = p.reply;
  if (!replyTo) return undefined;
  const { binding, request: { task } } = p;
  const target = { task, post: binding.post, boundary: binding.boundary, adoption: binding.adoption, native: replyTo };
  const copy = p.report.discussion.copies.find(c => matchesFields(c, target));
  return copy ? copyReplyTarget(p, copy, correction) : publishedReplyTarget(p, replyTo);
}

function settledReceipt({ store, forum, origin, request }: Publishing) {
  const receipt = publicationReceipt(store, forum, origin, request.native);
  if (!receipt) throw new Error('The native publication receipt is missing.');
  return receipt;
}

function commitPublication(p: Publishing) {
  const { store, board, binding, forum, origin, reply: m, request: { actor, task, native, revision, limits } } = p;
  if (!currentPublication(board, binding)) throw unavailable();
  const prior = publicationReceipt(store, forum, origin, native);
  const replyTo = replyTarget(p, revision !== undefined && Boolean(prior));
  const artifacts = m.files.map(({ data: _data, ...f }) => f);
  const digest = publicationDigest(binding, actor, { event: m.event, text: m.text, attachments: m.attachments, artifacts, replyTo });
  if (prior) {
    if (prior.digest !== digest) throw new Error('A different native write already occupies this publication ID.');
    if (revision === undefined) return prior;
    publishEdits(store, board.tasks, prior, { changes: m.changes, files: m.files, limits });
    return settledReceipt(p);
  }
  if (revision !== undefined) throw new Error('Publish the original reply before selecting a correction.');
  const key = 'native-publication-' + sha256Json([origin, native]);
  const publication = { origin, native, recordAfter: binding.boundary, adoption: binding.adoption };
  const { seq } = board.post({
    actor,
    request: key,
    input: { publication, digest },
    id: task,
    entry: { text: m.text, replyTo, files: artifacts },
    files: m.files,
    source: { publication }
  });
  recordPublication(store, forum, { ...binding, origin, native, actor, digest, entry: seq });
  return settledReceipt(p);
}

/** The host explicitly publishes one immutable post from a stopped snapshot. No native worker path or label grants an audience. */
export async function publishNativeReply(store: Store, board: BoardService, request: NativePublish) {
  const { actor, task, stage, native, secret } = request;
  if (!/^[1-9]\d{0,14}$/.test(native) || !/^local:\d+\+[\w.-]{1,80}$/.test(actor)) throw unavailable();
  const forum = board.tasks.forum;
  const { report, bindings } = await readSignedTaskStage(stage, forum, secret);
  const binding = bindings.find((b) => b.task === task);
  const root = report.mappings.find((m) => m.source === task)?.upstream;
  if (!root || !binding || !currentPublication(board, binding)) throw unavailable();
  const reply = await snapshotReply(request, report, root);
  const p: Publishing = { store, board, request, report, binding, forum, origin: report.nativeHistory.sha256, reply };
  return board.transaction(() => commitPublication(p), false);
}
