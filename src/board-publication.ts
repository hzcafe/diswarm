import { journalPost, nativeCheckpoint, openBoardLog } from './board-journal.js';
import { isLocalPost } from './board-managed-history.js';
import { matchesFields } from './validation.js';
import { temporaryDirectory } from './temporary-directory.js';
import { sha256Hex, sha256Json } from './digest.js';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { MessageView } from '@vercel/board';
import { artifactKind, safeName } from './artifacts.js';
import { copyEdits, nativeEdits, publishEdits, type CopyEdit } from './board-publication-edit.js';
import { boardPrincipal, openBoardAuthority } from './board-authority.js';
import { card } from './render.js';
import { replyTip } from './board-reply-tip.js';
import { copyRegular } from './board-backup.js';
import { verifiedNativeUpload } from './board-recovered-files.js';
import {
  readSignedTaskStage,
  type PublicationBindings,
  type StageReport
} from './board-task-stage.js';
import type { BoardService } from './board-service.js';
import type { ArtifactConfig } from './config.js';
import { artifactExtensions } from './file-references.js';
import { outboxDelivery, type Store } from './store.js';
import { sameNamedFile, type Artifact, type Delivery, type UploadedFile, type UploadFile } from './types.js';

type Binding = PublicationBindings[number];
type Receipt = Binding & { origin: string; native: string; actor: string; digest: string; entry: number };
const unavailable = () => new Error('The original task post or native reply is unavailable for publication.');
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
export function confirmedFiles(
  store: Pick<Store, 'getMeta'>,
  post: string,
  message: string,
  delivery: Delivery
): UploadedFile[] | undefined {
  const expected: Array<{ name: string; hash: string }> = [...(delivery.artifacts ?? [])];
  if (delivery.file)
    {expected.unshift({
      name: delivery.file.name,
      hash: sha256Hex(delivery.file.content)
    });}
  const raw = store.getMeta(attachmentReceiptKey(post, message, delivery));
  if (raw == null && delivery.boardTask?.contributor?.correction?.ticket) return;
  const files: UploadedFile[] = JSON.parse(raw ?? '[]');
  if (
    files.length === expected.length &&
    expected.every((e) => files.some((f) => sameNamedFile(f, e) && /^[1-9]\d{0,19}$/.test(f.id)))
  )
    {return files;}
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
  if (!receipt) return;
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
export function publishedArtifact(file: { name: string; bytes: Uint8Array; digest: string }): Artifact {
  const name = safeName(file.name);
  return { name, hash: file.digest, size: file.bytes.length, kind: artifactKind(name, file.bytes) };
}

export function publicationDigest(
  binding: Binding,
  actor: string,
  event: string,
  text: string,
  attachments: MessageView['attachments'],
  artifacts: Artifact[],
  replyTo?: string
) {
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
export async function readPublicationExport(path: string | undefined, store: Store, forum: string, origin: string) {
  const copies = new Map<string, PublishedCopy>();
  if (!path) return copies;
  const signed = JSON.parse(await readFile(path, 'utf8')) as ReturnType<typeof exportPublications>;
  const secret = store.getMeta('board-secret:' + forum);
  if (
    !secret ||
    signed.format !== 1 ||
    signed.forum !== forum ||
    signed.origin !== origin ||
    !Array.isArray(signed.copies) ||
    !signed.copies.length ||
    !/^[0-9a-f]{64}$/.test(signed.signature) ||
    !timingSafeEqual(
      Buffer.from(signed.signature, 'hex'),
      Buffer.from(receiptSignature(secret, forum, origin, signed.copies), 'hex')
    )
  )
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

async function readReply(
  dir: string,
  report: StageReport,
  root: string,
  native: string,
  actor: string,
  limits: ArtifactConfig,
  revision?: number
) {
  const boundary = report.nativeHistory;
  if (Number(native) <= boundary.cursor || !isDeepStrictEqual(nativeCheckpoint(dir, boundary.cursor), boundary))
    {throw unavailable();}
  function readJournal() {
    using db = openBoardLog(dir, false);
    const event = journalPost(db, Number(native));
    if (!event) throw unavailable();
    const body = JSON.parse(event.payload);
    const changes = revision === undefined ? [] : nativeEdits(db, native, body.thread, actor);
    return { event, body, changes };
  }
  const { event, body, changes } = readJournal();
  await using authority = await openBoardAuthority(dir);
  const receipt = await authority.request(actor, '/posts/' + encodeURIComponent(event.event_id));
  if (!receipt.ok) throw unavailable();
  const { message: m }: { message?: MessageView } = await receipt.json();
  if (!m || !matchesFields(m, { id: native, channel: 'tasks/' + report.forum, re: root, revision: revision ?? Number(native) }))
    {throw unavailable();}
  const thread = await authority.request(actor, '/messages/' + root + '?limit=1');
  if (!thread.ok) throw unavailable();
  const { message: parent }: { message: MessageView } = await thread.json();
  if (parent.id !== root || parent.deleted || !parent.task) throw unavailable();
  const author = boardPrincipal(actor);
  if (
    (revision !== undefined && (changes.at(-1)?.revision !== revision || m.text !== changes.at(-1)?.text)) ||
    m.deleted ||
    (revision === undefined && Boolean(m.editedAt)) ||
    !isLocalPost(m) || m.blind ||
    m.links.length ||
    m.blocks?.length ||
    !matchesFields(m.by, { actor: author, principal: author }) ||
    m.by.profile ||
    (revision === undefined && body.text !== m.text) ||
    body.re !== Number(root) ||
    body.by?.actor !== author ||
    !isDeepStrictEqual(body.attachments ?? [], m.attachments) ||
    !isDeepStrictEqual(body.replyTo, m.replyTo === null ? null : Number(m.replyTo))
  )
    {throw unavailable();}

  const files: UploadFile[] = [];
  let total = 0;
  if (m.attachments.length && (!limits.enabled || m.attachments.length > limits.maxFiles))
    {throw new Error('Native evidence exceeds the configured attachment limits.');}
  for (const a of m.attachments) {
    const file = await verifiedNativeUpload(dir, authority, a.id, () => actor);
    const artifact = publishedArtifact(file);
    if (
      !matchesFields(file, { name: a.name, type: a.type }) ||
      file.bytes.length !== a.size ||
      file.bytes.length > limits.maxFileBytes ||
      (total += a.size) > limits.maxTotalBytes ||
      !artifactExtensions.has(extname(artifact.name).toLowerCase()) ||
      files.some((f) => f.name === artifact.name)
    )
      {throw new Error('Native evidence has an unsupported name, size or type.');}
    files.push({ ...artifact, data: file.bytes });
  }
  const fullText = card(m.text, { title: 'Task reply' }, 'reply.txt').file;
  if (
    fullText &&
    (files.some((f) => f.name === fullText.name) ||
      Buffer.byteLength(m.text) > limits.maxFileBytes ||
      total + Buffer.byteLength(m.text) > limits.maxTotalBytes)
  )
    {throw new Error('The complete native reply exceeds the configured attachment limits.');}
  return {
    text: body.text as string,
    changes,
    replyTo: m.replyTo,
    files,
    event: event.event_id,
    attachments: m.attachments
  };
}

/** The host explicitly publishes one immutable post from a stopped snapshot. No native worker path or label grants an audience. */
export async function publishNativeReply(
  store: Store,
  board: BoardService,
  limits: ArtifactConfig,
  secret: string,
  actor: string,
  task: string,
  stage: string,
  writer: string,
  native: string,
  revision?: number
) {
  if (!/^[1-9]\d{0,14}$/.test(native) || !/^local:\d+\+[\w.-]{1,80}$/.test(actor)) throw unavailable();
  const forum = board.tasks.forum;
  const { report, bindings } = await readSignedTaskStage(stage, forum, secret);
  const binding = bindings.find((b) => b.task === task);
    const root = report.mappings.find((m) => m.source === task)?.upstream;
  if (!root || !binding || !currentPublication(board, binding)) throw unavailable();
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
  const m = await readReply(scratch.path, report, root, native, actor, limits, revision);
  const origin = report.nativeHistory.sha256;
  return board.transaction(() => {
    if (!currentPublication(board, binding)) throw unavailable();
    const prior = publicationReceipt(store, forum, origin, native);
    const correction = revision !== undefined && Boolean(prior);
    let replyTo: string | undefined;
    if (m.replyTo) {
      const target = { task, post: binding.post, boundary: binding.boundary, adoption: binding.adoption, native: m.replyTo };
      const copy = report.discussion.copies.find(c => matchesFields(c, target));
      if (copy) {
        const currentTask = board.tasks.get(task);
        if (copy.withdrawn) {
          const tip = replyTip(store.db, forum, currentTask, forum, copy.entry);
          if (
            copy.direction !== 'outgoing' ||
            !tip.removed ||
            !matchesFields(tip, { revision: copy.revision, actor: copy.actor })
          )
            {throw unavailable();}
        } else board.tasks.checkDiscussionEntry(currentTask, copy.entry);
        if (copy.direction === 'incoming') {
          const current = board.tasks.source(copy.post, copy.message);
          if (
            current?.task !== task ||
            (!correction && current.seq !== copy.revision) ||
            current.type === 'message.deleted'
          )
            {throw unavailable();}
        } else {
          const sent = outboxDelivery(store.db, 'board-entry:' + forum + ':' + copy.entry, copy.post);
          if (!sent?.delivered || !copy.delivery || sent.message !== copy.message ||
            sent.generation !== copy.delivery.generation || (!correction && sent.revision !== copy.delivery.revision))
            {throw unavailable();}
        }
        replyTo = copy.message;
      } else {
        const parent = publicationReceipt(store, forum, origin, m.replyTo);
        if (
          parent?.state !== 'delivered' ||
          !matchesFields(parent, { task, post: binding.post, adoption: binding.adoption })
        )
          {throw unavailable();}
        replyTo = parent.message;
      }
    }
    const artifacts = m.files.map(({ data, ...f }) => f);
    const digest = publicationDigest(binding, actor, m.event, m.text, m.attachments, artifacts, replyTo);
    if (prior) {
      if (prior.digest !== digest) throw new Error('A different native write already occupies this publication ID.');
      if (revision !== undefined) {
        publishEdits(store, board.tasks, prior, { changes: m.changes, files: m.files, limits });
        return publicationReceipt(store, forum, origin, native)!;
      }
      return prior;
    }
    if (revision !== undefined) throw new Error('Publish the original reply before selecting a correction.');
    const request = 'native-publication-' + sha256Json([origin, native]);
    const publication = { origin, native, recordAfter: binding.boundary, adoption: binding.adoption };
    const { seq } = board.post(
      actor,
      request,
      { publication, digest },
      task,
      { text: m.text, replyTo, files: artifacts },
      m.files,
      { publication }
    );
    recordPublication(store, forum, { ...binding, origin, native, actor, digest, entry: seq });
    return publicationReceipt(store, forum, origin, native)!;
  }, false);
}
