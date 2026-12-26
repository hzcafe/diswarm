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

export function recoverPublishedReply(replay: ReplyReplay, copy: PublishedCopy, parent?: string) {
  const { store, board, task, actor, copies: { origin }, message: m, row: { event_id: event, created_at: at } } = replay;
  const invalid = () => new Error('Native publication differs from the confirmed Discord copy or original audience.');
  const base = copy.edits?.[0]?.before ?? copy;
  const d = base.delivery;
    const mark = d.boardTask?.publication;
    const forum = board.forum;
  if (
    !matchesPublication(replay, copy) || m.editedAt || m.revision !== Number(m.id) ||
    board.snapshotDiscussion(task).after !== copy.adoption ||
    !/^[1-9]\d{0,19}$/.test(copy.message) ||
    BigInt(copy.message) <= BigInt(copy.boundary) ||
    !d.boardTask || !matchesFields(d.boardTask, { forum, id: task.id, replyTo: parent }) ||
    !mark?.marker || !matchesFields(mark, { origin, native: m.id, recordAfter: copy.boundary, adoption: copy.adoption }) ||
    (d.file?.content ?? d.content) !== (m.text || 'Attached evidence') ||
    d.card?.subtitle !== actor ||
    !d.card.footer?.endsWith(' · ' + mark.marker) ||
    (m.replyTo && !parent) ||
    base.files.length !== m.attachments.length + Number(Boolean(d.file))
  )
    {throw invalid();}
  const binding = { task: task.id, post: copy.post, boundary: copy.boundary, adoption: copy.adoption };
  const artifacts = m.attachments.map(attachment => {
    const file = replay.copies.restoreUpload(actor, at, attachment);
    if (!file) throw invalid();
    const artifact = publishedArtifact(file);
    if (!base.files.some(f => sameNamedFile(f, artifact))) throw invalid();
    return artifact;
  });
  if (
    !isDeepStrictEqual(artifacts, d.artifacts ?? []) ||
    publicationDigest(binding, actor, event, m.text, m.attachments, artifacts, parent) !== copy.digest
  )
    {throw invalid();}
  const entry = board.restoreFact(task.id, actor, at, {
    type: 'message.replied',
    text: m.text,
    files: artifacts,
    replyTo: parent
  });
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

type ConfirmedEdit = { copy: PublishedCopy; edit: CopyEdit; after?: CopySnapshot };
export function publicationEditSteps(copies: Map<string, PublishedCopy>) {
  const result = new Map<number, ConfirmedEdit>();
  for (const copy of copies.values()) {
    const edits = copy.edits ?? [];
    if (edits.length && !edits[0]?.before)
      {throw new Error('Missing original Discord delivery for a published correction.');}
    for (const [i, edit] of edits.entries()) {
      if (
        !Number.isSafeInteger(edit.revision) ||
        edit.revision <= (edits[i - 1]?.revision ?? Number(copy.native)) ||
        result.has(edit.revision)
      )
        {throw new Error('Invalid native correction history.');}
      const after =
        edits[i + 1]?.before ?? (i === edits.length - 1 ? { delivery: copy.delivery, files: copy.files } : undefined);
      result.set(edit.revision, { copy, edit, after });
    }
  }
  return result;
}
export function recoverPublishedEdit(replay: ReplyReplay, step: ConfirmedEdit, entry: number) {
  const { store, board, task, copies: { origin }, row, message: m } = replay;
  const { copy, edit, after } = step;
  const payload = journalPayload(row);
  const invalid = () => new Error('Native edit differs from the confirmed revision or Discord recipient.');
  if (
    !matchesPublication(replay, copy) || m.revision !== row.idx || !m.editedAt ||
    !matchesJournalAuthor(payload.by, boardAuthor(replay.actor)) ||
    !matchesFields(payload, { text: m.text, from: null, thread: m.thread, id: Number(m.id) }) ||
    edit.journal !== editJournal(row) ||
    board.snapshotDiscussion(task).after !== copy.adoption
  )
    {throw invalid();}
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
    {throw invalid();}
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
  replay.copies.revise(m.id, seq);
  return seq;
}
