import { Database } from 'bun:sqlite';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { lstat, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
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
  nativeCheckpoint,
  readSignedTaskStage,
  taskLog,
  type PublicationBindings,
  type StageReport
} from './board-task-stage.js';
import type { BoardService } from './board-service.js';
import type { ArtifactConfig } from './config.js';
import { artifactExtensions } from './file-references.js';
import type { Store } from './store.js';
import type { Artifact, Delivery, UploadedFile, UploadFile } from './types.js';

type Binding = PublicationBindings[number];
type Receipt = {
  origin: string;
  native: string;
  task: string;
  actor: string;
  digest: string;
  entry: number;
  post: string;
  boundary: string;
  adoption: number;
};
const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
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
  const expected: { name: string; hash: string }[] = [...(delivery.artifacts ?? [])];
  if (delivery.file)
    expected.unshift({
      name: delivery.file.name,
      hash: createHash('sha256').update(delivery.file.content).digest('hex')
    });
  const raw = store.getMeta(attachmentReceiptKey(post, message, delivery));
  if (raw == null && delivery.boardTask?.contributor?.correction?.ticket) return;
  const files: UploadedFile[] = JSON.parse(raw ?? '[]');
  if (
    files.length === expected.length &&
    expected.every((e) => files.some((f) => f.name === e.name && f.hash === e.hash && /^[1-9]\d{0,19}$/.test(f.id)))
  )
    return files;
}
export function publicationReceipt(store: Store, forum: string, origin: string, native: string) {
  const receipt = store.db
    .query<
      Receipt,
      [string, string, string]
    >('SELECT origin,native,task,actor,digest,entry,post,boundary,adoption FROM board_native_publications WHERE forum=? AND origin=? AND native=?')
    .get(forum, origin, native);
  if (!receipt) return;
  const outbox = store.db
    .query<
      { message: string | null; pending: number; partial: number; blocked: number; payload: string },
      [string, string]
    >('SELECT message,pending,partial,blocked,payload FROM outbox WHERE key=? AND channel=?')
    .get('board-entry:' + forum + ':' + receipt.entry, receipt.post);
  if (!outbox) throw unavailable();
  let state: 'blocked' | 'partial' | 'pending' | 'detached' | 'delivered' | 'incomplete';
  if (outbox.blocked) state = 'blocked';
  else if (outbox.partial) state = 'partial';
  else if (outbox.pending) state = 'pending';
  else if (!outbox.message) state = 'detached';
  else
    state = confirmedFiles(store, receipt.post, outbox.message, JSON.parse(outbox.payload))
      ? 'delivered'
      : 'incomplete';
  const nativeRevision = (JSON.parse(outbox.payload) as Delivery).boardTask?.publication?.revision;
  return { ...receipt, message: outbox.message, state, ...(nativeRevision ? { nativeRevision } : {}) };
}

export type PublishedCopy = Receipt & {
  message: string;
  delivery: Delivery;
  files: UploadedFile[];
  edits?: CopyEdit[];
};
export function publicationDigest(
  binding: Binding,
  actor: string,
  event: string,
  text: string,
  attachments: MessageView['attachments'],
  artifacts: Artifact[],
  replyTo?: string
) {
  return hash([binding, actor, event, text, attachments, artifacts, replyTo ?? null]);
}
function receiptSignature(secret: string, forum: string, origin: string, copies: PublishedCopy[]) {
  return createHmac('sha256', secret)
    .update(JSON.stringify(['discordex-native-receipts-v1', forum, origin, copies]))
    .digest('hex');
}
export function exportPublications(store: Store, forum: string, origin: string) {
  const copies: PublishedCopy[] = [];
  for (const { native } of store.db
    .query<
      { native: string },
      [string, string]
    >('SELECT native FROM board_native_publications WHERE forum=? AND origin=? ORDER BY entry')
    .iterate(forum, origin)) {
    const r = publicationReceipt(store, forum, origin, native)!;
    if (r.state !== 'delivered' || !r.message) throw new Error('Settle native publications before exporting receipts.');
    const { state, message, nativeRevision, ...identity } = r;
    const row = store.db
      .query<
        { payload: string },
        [string, string, string]
      >('SELECT payload FROM outbox WHERE key=? AND channel=? AND message=?')
      .get('board-entry:' + forum + ':' + r.entry, r.post, message);
    const delivery: Delivery = JSON.parse(row!.payload);
    const files = confirmedFiles(store, r.post, message, delivery);
    if (!files) throw new Error('Discord has not confirmed all native files.');
    const edits = copyEdits(store, forum, origin, native);
    if (nativeRevision !== edits.at(-1)?.revision) throw new Error('The publication revision and delivery disagree.');
    copies.push({ ...identity, message, delivery, files, ...(edits.length ? { edits } : {}) });
  }
  const secret = store.getMeta('board-secret:' + forum);
  if (!secret || !copies.length) throw new Error('No settled publications for this origin.');
  return { format: 1, forum, origin, copies, signature: receiptSignature(secret, forum, origin, copies) };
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
    throw new Error('Invalid native publication receipt signature or origin.');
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
    throw unavailable();
  const db = new Database(join(dir, 'local.db'), { readonly: true });
  let event,
    changes: ReturnType<typeof nativeEdits> = [];
  try {
    event = db
      .query<
        { event_id: string; payload: string },
        [string, number]
      >("SELECT event_id,payload FROM a2_events WHERE session_id=? AND idx=? AND event_type='message.posted'")
      .get(taskLog, Number(native));
    if (event && revision !== undefined) changes = nativeEdits(db, native, JSON.parse(event.payload).thread, actor);
  } finally {
    db.close();
  }
  if (!event) throw unavailable();
  const body = JSON.parse(event.payload);
  const authority = await openBoardAuthority(dir);
  try {
    const receipt = await authority.request(actor, '/posts/' + encodeURIComponent(event.event_id));
    if (!receipt.ok || (await receipt.json()).message?.id !== native) throw unavailable();
    let after = root;
    let message: MessageView | undefined;
    while (!message) {
      const r = await authority.request(
        actor,
        '/messages/' + root + '?' + new URLSearchParams({ after, limit: '100' })
      );
      if (!r.ok) throw unavailable();
      const page = (await r.json()) as { message: MessageView; replies: MessageView[] };
      if (page.message.id !== root || page.message.deleted || !page.message.task) throw unavailable();
      message = page.replies.find((m) => m.id === native);
      if (!message && page.replies.length < 100) throw unavailable();
      const next = page.replies.at(-1)?.id;
      if (!next || Number(next) <= Number(after)) throw unavailable();
      after = next;
    }
    const m = message,
      author = boardPrincipal(actor);
    if (
      m.channel !== 'tasks/' + report.forum ||
      m.re !== root ||
      m.revision !== (revision ?? Number(native)) ||
      (revision !== undefined && (changes.at(-1)?.revision !== revision || m.text !== changes.at(-1)?.text)) ||
      m.deleted ||
      (revision === undefined && Boolean(m.editedAt)) ||
      !m.noSync ||
      m.origin ||
      m.from ||
      m.blind ||
      m.schedule ||
      m.links.length ||
      m.blocks?.length ||
      m.by.actor !== author ||
      m.by.principal !== author ||
      m.by.profile ||
      (revision === undefined && body.text !== m.text) ||
      body.re !== Number(root) ||
      body.by?.actor !== author ||
      !isDeepStrictEqual(body.attachments ?? [], m.attachments) ||
      !isDeepStrictEqual(body.replyTo, m.replyTo === null ? null : Number(m.replyTo))
    )
      throw unavailable();

    const files: UploadFile[] = [];
    let total = 0;
    if (m.attachments.length && (!limits.enabled || m.attachments.length > limits.maxFiles))
      throw new Error('Native evidence exceeds the configured attachment limits.');
    for (const a of m.attachments) {
      const file = await verifiedNativeUpload(dir, authority, a.id, () => actor);
      const name = safeName(file.name);
      if (
        file.name !== a.name ||
        file.type !== a.type ||
        file.bytes.length !== a.size ||
        file.bytes.length > limits.maxFileBytes ||
        (total += a.size) > limits.maxTotalBytes ||
        !artifactExtensions.has(extname(name).toLowerCase()) ||
        files.some((f) => f.name === name)
      )
        throw new Error('Native evidence has an unsupported name, size or type.');
      files.push({ name, hash: file.digest, size: a.size, kind: artifactKind(name, file.bytes), data: file.bytes });
    }
    const fullText = card(m.text, { title: 'Task reply' }, 'reply.txt').file;
    if (
      fullText &&
      (files.some((f) => f.name === fullText.name) ||
        Buffer.byteLength(m.text) > limits.maxFileBytes ||
        total + Buffer.byteLength(m.text) > limits.maxTotalBytes)
    )
      throw new Error('The complete native reply exceeds the configured attachment limits.');
    return {
      text: body.text as string,
      changes,
      replyTo: m.replyTo,
      files,
      event: event.event_id,
      attachments: m.attachments
    };
  } finally {
    await authority.close();
  }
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
  const binding = bindings.find((b) => b.task === task),
    root = report.mappings.find((m) => m.source === task)?.upstream;
  if (!root || !binding || !currentPublication(board, binding)) throw unavailable();
  const original = await realpath(join(stage, 'upstream')),
    changed = await realpath(writer);
  if (
    changed === original ||
    changed.startsWith(original + sep) ||
    original.startsWith(changed + sep) ||
    !(await lstat(join(changed, 'local.db'))).isFile()
  )
    throw unavailable();
  const scratch = await mkdtemp(join(tmpdir(), 'discordex-publish-'));
  try {
    if (scratch.startsWith(changed + sep)) throw unavailable();
    await copyRegular(changed, scratch);
    const m = await readReply(scratch, report, root, native, actor, limits, revision);
    const origin = report.nativeHistory.sha256;
    return board.transaction(() => {
      if (!currentPublication(board, binding)) throw unavailable();
      const prior = publicationReceipt(store, forum, origin, native);
      const correction = revision !== undefined && Boolean(prior);
      let replyTo: string | undefined;
      if (m.replyTo) {
        const copy = report.discussion?.copies.find(
          (c) =>
            c.native === m.replyTo &&
            c.task === task &&
            c.post === binding.post &&
            c.boundary === binding.boundary &&
            c.adoption === binding.adoption
        );
        if (copy) {
          const currentTask = board.tasks.get(task);
          if (copy.withdrawn) {
            const tip = replyTip(store.db, forum, currentTask, forum, copy.entry);
            if (
              copy.direction !== 'outgoing' ||
              !tip.removed ||
              tip.revision !== copy.revision ||
              tip.actor !== copy.actor
            )
              throw unavailable();
          } else board.tasks.checkDiscussionEntry(currentTask, copy.entry);
          if (copy.direction === 'incoming') {
            const current = board.tasks.source(copy.post, copy.message);
            if (
              current?.task !== task ||
              (!correction && current.seq !== copy.revision) ||
              current.type === 'message.deleted'
            )
              throw unavailable();
          } else if (
            !copy.delivery ||
            !store.db
              .query(
                'SELECT 1 FROM outbox WHERE key=? AND channel=? AND message=? AND (revision=? OR ?=1) AND generation=? AND pending=0 AND partial=0 AND blocked=0 AND failure IS NULL'
              )
              .get(
                'board-entry:' + forum + ':' + copy.entry,
                copy.post,
                copy.message,
                copy.delivery.revision,
                Number(correction),
                copy.delivery.generation
              )
          )
            throw unavailable();
          replyTo = copy.message;
        } else {
          const parent = publicationReceipt(store, forum, origin, m.replyTo);
          if (
            parent?.state !== 'delivered' ||
            parent.task !== task ||
            parent.post !== binding.post ||
            parent.adoption !== binding.adoption ||
            !parent.message
          )
            throw unavailable();
          replyTo = parent.message;
        }
      }
      const artifacts = m.files.map(({ data, ...f }) => f);
      const digest = publicationDigest(binding, actor, m.event, m.text, m.attachments, artifacts, replyTo);
      if (prior) {
        if (prior.digest !== digest) throw new Error('A different native write already occupies this publication ID.');
        if (revision !== undefined) {
          publishEdits(store, board.tasks, prior, m.changes, m.files, limits);
          return publicationReceipt(store, forum, origin, native)!;
        }
        return prior;
      }
      if (revision !== undefined) throw new Error('Publish the original reply before selecting a correction.');
      const request = 'native-publication-' + hash([origin, native]);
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
      store.db
        .query(
          'INSERT INTO board_native_publications(forum,origin,native,task,actor,digest,entry,post,boundary,adoption) VALUES(?,?,?,?,?,?,?,?,?,?)'
        )
        .run(forum, origin, native, task, actor, digest, seq, binding.post, binding.boundary, binding.adoption);
      return publicationReceipt(store, forum, origin, native)!;
    }, false);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
