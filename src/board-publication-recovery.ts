import { matchesFields } from './validation.js';
import { journalPayload, matchesJournalAuthor } from './board-managed-history.js';
import type { ReplyReplay } from './board-task-recovery.js';
import { isDeepStrictEqual } from 'node:util';
import { boardAuthor, boardPrincipal } from './board-authority.js';
import { publishedArtifact, publicationReceipt, publicationDigest, recordPublication, publicationTable, type PublishedCopy } from './board-publication.js';
import {
  editJournal,
  recordCopyEdit,
  revisedCopy,
  type CopyEdit,
  type CopySnapshot
} from './board-publication-edit.js';
import { sameNamedFile, type Delivery } from './types.js';

function matchesPublication({ task, actor, copies: { origin }, message }: ReplyReplay, copy: PublishedCopy) {
  const principal = boardPrincipal(actor);
  return matchesFields(copy, { origin, native: message.id, task: task.id, actor }) &&
    matchesFields(task, { channel: copy.post, recordAfter: copy.boundary }) &&
    matchesFields(message.by, { actor: principal, principal }) && !message.by.profile && !message.deleted && message.noSync;
}

const invalidReply = () => new Error('Native publication differs from the confirmed Discord copy or original audience.');
const invalidEdit = () => new Error('Native edit differs from the confirmed revision or Discord recipient.');
type Snapshot = PublishedCopy | CopySnapshot;

function intactReply(replay: ReplyReplay, copy: PublishedCopy) {
  const { board, task, message: m } = replay;
  return matchesPublication(replay, copy) && !m.editedAt && m.revision === Number(m.id) &&
    board.snapshotDiscussion(task).after === copy.adoption &&
    /^[1-9]\d{0,19}$/.test(copy.message) &&
    BigInt(copy.message) > BigInt(copy.boundary);
}

function matchesMark(replay: ReplyReplay, copy: PublishedCopy, d: Delivery, parent: string | undefined) {
  const { board, task, copies: { origin }, message: m } = replay;
  const mark = d.boardTask?.publication;
  return !!d.boardTask && matchesFields(d.boardTask, { forum: board.forum, id: task.id, replyTo: parent }) &&
    !!mark?.marker && matchesFields(mark, { origin, native: m.id, recordAfter: copy.boundary, adoption: copy.adoption }) &&
    !!d.card?.footer?.endsWith(' · ' + mark.marker);
}

function matchesContent(d: Delivery, text: string, actor: string) {
  return (d.file?.content ?? d.content) === (text || 'Attached evidence') && d.card?.subtitle === actor;
}

function matchesReplyCopy(replay: ReplyReplay, copy: PublishedCopy, base: Snapshot, parent: string | undefined) {
  const { actor, message: m } = replay;
  const d = base.delivery;
  return intactReply(replay, copy) && matchesMark(replay, copy, d, parent) &&
    matchesContent(d, m.text, actor) &&
    !(m.replyTo && !parent) &&
    base.files.length === m.attachments.length + Number(Boolean(d.file));
}

function restoredArtifacts(replay: ReplyReplay, base: Snapshot) {
  const { actor, message: m, row: { created_at: at } } = replay;
  return m.attachments.map(attachment => {
    const file = replay.copies.restoreUpload(actor, at, attachment);
    if (!file) throw invalidReply();
    const artifact = publishedArtifact(file);
    if (!base.files.some(f => sameNamedFile(f, artifact))) throw invalidReply();
    return artifact;
  });
}

export function recoverPublishedReply(replay: ReplyReplay, copy: PublishedCopy, parent?: string) {
  const { store, board, task, actor, copies: { origin }, message: m, row: { event_id: event, created_at: at } } = replay;
  const base = copy.edits?.[0]?.before ?? copy;
  const d = base.delivery;
  const forum = board.forum;
  if (!matchesReplyCopy(replay, copy, base, parent) || !d.boardTask) throw invalidReply();
  const binding = { task: task.id, post: copy.post, boundary: copy.boundary, adoption: copy.adoption };
  const artifacts = restoredArtifacts(replay, base);
  if (
    !isDeepStrictEqual(artifacts, d.artifacts ?? []) ||
    publicationDigest(binding, actor, { event, text: m.text, attachments: m.attachments, artifacts, replyTo: parent }) !== copy.digest
  )
    {throw invalidReply();}
  const entry = board.restoreFact(task.id, { actor, at, fact: {
    type: 'message.replied',
    text: m.text,
    files: artifacts,
    replyTo: parent
  } });
  board.activity.posted(board.get(task.id), { entry, seq: entry, actor, text: m.text, edit: false });
  // A recovered local sequence can differ after interleaved native events. Keep Discord's actual message and footer.
  const key = 'board-entry:' + forum + ':' + entry;
  store.restoreDelivery(key, copy.post, copy.message, { ...d, boardTask: { ...d.boardTask, entry } });
  store.setMeta('attachments:' + copy.post + ':' + copy.message, JSON.stringify(base.files));
  publicationTable(store);
  recordPublication(store, forum, { ...copy, origin, native: m.id, task: task.id, actor, entry });
  replay.copies.record({
    ...copy, native: m.id, task: task.id, entry, revision: entry, direction: 'outgoing'
  });
  return entry;
}

type ConfirmedEdit = { copy: PublishedCopy; edit: CopyEdit; after?: CopySnapshot | undefined };
function editAfter(copy: PublishedCopy, edits: CopyEdit[], i: number) {
  return edits[i + 1]?.before ?? (i === edits.length - 1 ? { delivery: copy.delivery, files: copy.files } : undefined);
}
function editSteps(copy: PublishedCopy, edits: CopyEdit[], result: Map<number, ConfirmedEdit>) {
  for (const [i, edit] of edits.entries()) {
    const floor = edits[i - 1]?.revision ?? Number(copy.native);
    if (!Number.isSafeInteger(edit.revision) || edit.revision <= floor || result.has(edit.revision))
      {throw new Error('Invalid native correction history.');}
    result.set(edit.revision, { copy, edit, after: editAfter(copy, edits, i) });
  }
}
export function publicationEditSteps(copies: Map<string, PublishedCopy>) {
  const result = new Map<number, ConfirmedEdit>();
  for (const copy of copies.values()) {
    const edits = copy.edits ?? [];
    if (edits.length && !edits[0]?.before)
      {throw new Error('Missing original Discord delivery for a published correction.');}
    editSteps(copy, edits, result);
  }
  return result;
}

function intactEdit(replay: ReplyReplay, { copy, edit }: ConfirmedEdit) {
  const { board, task, row, message: m } = replay;
  const payload = journalPayload(row);
  return matchesPublication(replay, copy) && m.revision === row.idx && !!m.editedAt &&
    matchesJournalAuthor(payload.by, boardAuthor(replay.actor)) &&
    matchesFields(payload, { text: m.text, from: null, thread: m.thread, id: Number(m.id) }) &&
    edit.journal === editJournal(row) &&
    board.snapshotDiscussion(task).after === copy.adoption;
}

function localized(d: Delivery, entry: number): Delivery {
  if (!d.boardTask) throw invalidEdit();
  return { ...d, boardTask: { ...d.boardTask, entry } };
}

function confirmedDelivery(replay: ReplyReplay, copy: PublishedCopy, key: string): Delivery {
  const saved = replay.store.db
    .query<
      { payload: string },
      [string, string, string]
    >('SELECT payload FROM outbox WHERE key=? AND channel=? AND message=? AND pending=0 AND blocked=0 AND partial=0')
    .get(key, copy.post, copy.message);
  if (!saved) throw invalidEdit();
  return JSON.parse(saved.payload);
}

function confirmedBefore(replay: ReplyReplay, { copy, edit }: ConfirmedEdit, delivery: Delivery, entry: number) {
  const before = edit.before && { delivery: localized(edit.before.delivery, entry), files: edit.before.files };
  if (
    before &&
    (!isDeepStrictEqual(before.delivery, delivery) ||
      !isDeepStrictEqual(
        before.files,
        JSON.parse(replay.store.getMeta('attachments:' + copy.post + ':' + copy.message) ?? '[]')
      ))
  )
    {throw invalidEdit();}
  return before;
}

type Revised = { key: string; delivery: Delivery; entry: number; after: CopySnapshot };
function reviseConfirmed(replay: ReplyReplay, { copy, edit }: ConfirmedEdit, revision: Revised) {
  const { store, board, copies: { origin }, message: m } = replay;
  const { key, delivery, entry, after } = revision;
  const revised = revisedCopy(delivery, edit, m.text, entry);
  if (!isDeepStrictEqual(JSON.parse(JSON.stringify(revised)), localized(after.delivery, entry))) throw invalidEdit();
  store.db.query('UPDATE outbox SET payload=?,revision=revision+1 WHERE key=?').run(JSON.stringify(revised), key);
  store.setMeta('attachments:' + copy.post + ':' + copy.message, JSON.stringify(after.files));
  if (publicationReceipt(store, board.forum, origin, m.id)?.state !== 'delivered') throw invalidEdit();
}

export function recoverPublishedEdit(replay: ReplyReplay, step: ConfirmedEdit, entry: number) {
  const { store, board, row, message: m } = replay;
  const { copy, edit, after } = step;
  if (!intactEdit(replay, step)) throw invalidEdit();
  const key = 'board-entry:' + board.forum + ':' + entry;
  const delivery = confirmedDelivery(replay, copy, key);
  const before = confirmedBefore(replay, step, delivery, entry);
  const seq = recordCopyEdit(store, board, {
    copy: { ...copy, entry },
    change: { ...edit, text: m.text, at: row.created_at },
    delivery,
    selected: Boolean(after),
    before
  });
  if (after) reviseConfirmed(replay, step, { key, delivery, entry, after });
  replay.copies.revise(m.id, seq);
  return seq;
}
