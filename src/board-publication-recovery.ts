import { isDeepStrictEqual } from 'node:util';
import type { MessageView } from '@vercel/board';
import { boardPrincipal } from './board-authority.js';
import { artifactKind, safeName } from './artifacts.js';
import { publicationReceipt, publicationDigest, publicationTable, type PublishedCopy } from './board-publication.js';
import type { Task, TaskBoard } from './board.js';
import type { Store } from './store.js';
import type { NativeRow } from './board-task-stage.js';
import {
  editJournal,
  recordCopyEdit,
  revisedCopy,
  type CopyEdit,
  type CopySnapshot
} from './board-publication-edit.js';
import type { Artifact, Delivery } from './types.js';

export function recoverPublishedReply(
  store: Store,
  board: TaskBoard,
  task: Task,
  origin: string,
  copy: PublishedCopy,
  m: MessageView,
  event: string,
  actor: string,
  at: number,
  parent?: string
) {
  const invalid = () => new Error('Native publication differs from the confirmed Discord copy or original audience.');
  const base = copy.edits?.[0]?.before ?? copy;
  const d = base.delivery,
    mark = d.boardTask?.publication,
    forum = board.forum;
  if (
    copy.origin !== origin ||
    copy.native !== m.id ||
    copy.task !== task.id ||
    copy.actor !== actor ||
    m.by.principal !== boardPrincipal(actor) ||
    m.by.actor !== boardPrincipal(actor) ||
    m.by.profile ||
    m.deleted ||
    !m.noSync ||
    m.editedAt ||
    m.revision !== Number(m.id) ||
    task.channel !== copy.post ||
    task.recordAfter !== copy.boundary ||
    board.snapshotDiscussion(task).after !== copy.adoption ||
    !/^[1-9]\d{0,19}$/.test(copy.message) ||
    BigInt(copy.message) <= BigInt(copy.boundary) ||
    d.boardTask?.forum !== forum ||
    d.boardTask.id !== task.id ||
    mark?.origin !== origin ||
    mark.native !== m.id ||
    mark.recordAfter !== copy.boundary ||
    mark.adoption !== copy.adoption ||
    !mark.marker ||
    (d.file?.content ?? d.content) !== (m.text || 'Attached evidence') ||
    d.card?.subtitle !== actor ||
    !d.card.footer?.endsWith(' · ' + mark.marker) ||
    d.boardTask.replyTo !== parent ||
    (m.replyTo && !parent) ||
    base.files.length !== m.attachments.length + Number(Boolean(d.file))
  )
    throw invalid();
  const binding = { task: task.id, post: copy.post, boundary: copy.boundary, adoption: copy.adoption };
  const artifacts: Artifact[] = [];
  for (const a of m.attachments) {
    const file = store.db
      .query<
        { name: string; type: string; size: number; sha256: string; bytes: Uint8Array },
        [string, string, string, string]
      >('SELECT name,type,size,sha256,bytes FROM board_native_files WHERE forum=? AND authority=? AND id=? AND owner=?')
      .get(forum, origin, a.id, actor);
    if (!file || file.name !== a.name || file.type !== a.type || file.size !== a.size) throw invalid();
    const name = safeName(file.name),
      kind = artifactKind(name, Buffer.from(file.bytes));
    if (!base.files.some((f) => f.hash === file.sha256 && f.name === name)) throw invalid();
    artifacts.push({ name, hash: file.sha256, size: file.size, kind });
  }
  if (
    !isDeepStrictEqual(artifacts, d.artifacts ?? []) ||
    publicationDigest(binding, actor, event, m.text, m.attachments, artifacts, parent) !== copy.digest
  )
    throw invalid();
  const entry = board.restoreFact(task.id, actor, at, {
    type: 'message.replied',
    text: m.text,
    files: artifacts,
    replyTo: parent
  });
  board.activity.posted(board.get(task.id), entry, entry, actor, m.text, false);
  // A recovered local sequence can differ after interleaved native events. Keep Discord's actual message and footer.
  const key = 'board-entry:' + forum + ':' + entry;
  store.db
    .query('INSERT INTO outbox(key,channel,message,payload,pending,firstSendRevision) VALUES(?,?,?,?,0,1)')
    .run(key, copy.post, copy.message, JSON.stringify({ ...d, boardTask: { ...d.boardTask, entry } }));
  for (const [i, f] of artifacts.entries()) {
    store.db
      .query(
        'INSERT OR IGNORE INTO artifact_blobs(hash,content,touchedAt) SELECT sha256,bytes,? FROM board_native_files WHERE forum=? AND authority=? AND id=?'
      )
      .run(at, forum, origin, m.attachments[i]!.id);
    store.saveArtifactResult(key + ':' + f.hash, key, JSON.stringify({ name: f.name }), f.hash);
  }
  store.setMeta('attachments:' + copy.post + ':' + copy.message, JSON.stringify(base.files));
  publicationTable(store);
  store.db
    .query(
      'INSERT INTO board_native_publications(forum,origin,native,task,actor,digest,entry,post,boundary,adoption) VALUES(?,?,?,?,?,?,?,?,?,?)'
    )
    .run(forum, origin, m.id, task.id, actor, copy.digest, entry, copy.post, copy.boundary, copy.adoption);
  store.db
    .query('INSERT INTO board_native_discussion_copies VALUES(?,?,?,?,?,?,?,?,?,?)')
    .run(forum, origin, m.id, task.id, entry, entry, copy.post, copy.message, copy.boundary, 'outgoing');
  return entry;
}

type ConfirmedEdit = { copy: PublishedCopy; edit: CopyEdit; after?: CopySnapshot };
export function publicationEditSteps(copies: Map<string, PublishedCopy>) {
  const result = new Map<number, ConfirmedEdit>();
  for (const copy of copies.values()) {
    const edits = copy.edits ?? [];
    if (edits.length && !edits[0]?.before)
      throw new Error('Missing original Discord delivery for a published correction.');
    for (const [i, edit] of edits.entries()) {
      if (
        !Number.isSafeInteger(edit.revision) ||
        edit.revision <= (edits[i - 1]?.revision ?? Number(copy.native)) ||
        result.has(edit.revision)
      )
        throw new Error('Invalid native correction history.');
      const after =
        edits[i + 1]?.before ?? (i === edits.length - 1 ? { delivery: copy.delivery, files: copy.files } : undefined);
      result.set(edit.revision, { copy, edit, after });
    }
  }
  return result;
}
export function recoverPublishedEdit(
  store: Store,
  board: TaskBoard,
  task: Task,
  origin: string,
  step: ConfirmedEdit,
  m: MessageView,
  row: NativeRow,
  actor: string,
  entry: number
) {
  const { copy, edit, after } = step,
    payload = JSON.parse(row.payload);
  const invalid = () => new Error('Native edit differs from the confirmed revision or Discord recipient.');
  if (
    copy.origin !== origin ||
    copy.task !== task.id ||
    copy.native !== m.id ||
    m.revision !== row.idx ||
    m.deleted ||
    !m.noSync ||
    !m.editedAt ||
    m.by.actor !== boardPrincipal(actor) ||
    m.by.principal !== m.by.actor ||
    m.by.profile ||
    copy.actor !== actor ||
    payload.by?.actor !== m.by.actor ||
    payload.by.principal !== m.by.principal ||
    payload.by.profile !== null ||
    payload.text !== m.text ||
    payload.from !== null ||
    payload.thread !== m.thread ||
    payload.id !== Number(m.id) ||
    edit.journal !== editJournal(row) ||
    task.channel !== copy.post ||
    task.recordAfter !== copy.boundary ||
    board.snapshotDiscussion(task).after !== copy.adoption
  )
    throw invalid();
  const key = 'board-entry:' + board.forum + ':' + entry;
  const saved = store.db
    .query<
      { payload: string },
      [string, string, string]
    >('SELECT payload FROM outbox WHERE key=? AND channel=? AND message=? AND pending=0 AND blocked=0 AND partial=0')
    .get(key, copy.post, copy.message);
  if (!saved) throw invalid();
  const delivery = JSON.parse(saved.payload) as Delivery;
  const localize = (d: Delivery) => ({ ...d, boardTask: { ...d.boardTask!, entry } });
  const before = edit.before && { delivery: localize(edit.before.delivery), files: edit.before.files };
  if (
    before &&
    (!isDeepStrictEqual(before.delivery, delivery) ||
      !isDeepStrictEqual(
        before.files,
        JSON.parse(store.getMeta('attachments:' + copy.post + ':' + copy.message) ?? '[]')
      ))
  )
    throw invalid();
  const seq = recordCopyEdit(
    store,
    board,
    { ...copy, entry },
    { ...edit, text: m.text, at: row.created_at },
    delivery,
    Boolean(after),
    before
  );
  if (after) {
    const revised = revisedCopy(delivery, edit, m.text, entry);
    if (!isDeepStrictEqual(JSON.parse(JSON.stringify(revised)), localize(after.delivery))) throw invalid();
    store.db.query('UPDATE outbox SET payload=?,revision=revision+1 WHERE key=?').run(JSON.stringify(revised), key);
    store.setMeta('attachments:' + copy.post + ':' + copy.message, JSON.stringify(after.files));
    if (publicationReceipt(store, board.forum, origin, m.id)?.state !== 'delivered') throw invalid();
  }
  store.db
    .query('UPDATE board_native_discussion_copies SET revision=? WHERE forum=? AND authority=? AND native=?')
    .run(seq, board.forum, origin, m.id);
  return seq;
}
