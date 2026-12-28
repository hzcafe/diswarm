import type { publicationReceipt } from './board-publication.js';
import { retainBoardFile } from './artifacts.js';
import { sha256Json } from './digest.js';
import type { Database } from 'bun:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type { TaskBoard } from './board.js';
import { boardAuthor } from './board-authority.js';
import { journalPayload, matchesJournalAuthor, type JournalChange } from './board-managed-history.js';
import { matchesFields } from './validation.js';
import { card } from './render.js';
import type { Store } from './store.js';
import type { ArtifactConfig } from './config.js';
import type { Delivery, UploadedFile, UploadFile } from './types.js';
import { taskLog } from './board-journal.js';

export type CopySnapshot = { delivery: Delivery; files: UploadedFile[] };
type Change = { revision: number; journal: string };
export type CopyEdit = Change & { before?: CopySnapshot };
type NativeEdit = Change & { at: number; text: string };
type Publication = NonNullable<ReturnType<typeof publicationReceipt>>;
export const editJournal = (row: Pick<JournalChange, 'idx' | 'event_id' | 'created_at' | 'payload'>) =>
  sha256Json([row.idx, row.event_id, row.created_at, row.payload]);

export function nativeEdits(db: Database, native: string, thread: string, actor: string) {
  const changes: NativeEdit[] = [];
  const author = boardAuthor(actor);
  for (const row of db
    .query<
      JournalChange,
      [string, number, number]
    >("SELECT idx,event_id,event_type,created_at,payload FROM a2_events WHERE session_id=? AND idx>? AND event_type IN ('message.edited','message.deleted') AND json_extract(payload,'$.id')=? ORDER BY idx")
    .iterate(taskLog, Number(native), Number(native))) {
    const p = journalPayload(row);
    if (
      row.event_type !== 'message.edited' ||
      !matchesFields(p, { from: null, thread }) ||
      !matchesJournalAuthor(p.by, author) ||
      typeof p.text !== 'string' ||
      !p.text.trim() ||
      p.text.length > 4000
    )
      {throw new Error('The native correction is unavailable for this author or message.');}
    changes.push({ revision: row.idx, journal: editJournal(row), at: row.created_at, text: p.text });
  }
  return changes;
}
const snapshot = (text: string): CopySnapshot => JSON.parse(text);
export function copyEdits(store: Store, forum: string, origin: string, native: string): CopyEdit[] {
  return store.db
    .query<{ revision: number; journal: string; before_copy: string | null }, [string, string, string]>(
      'SELECT revision,journal,before_copy FROM board_native_copy_edits WHERE forum=? AND origin=? AND native=? ORDER BY revision'
    )
    .all(forum, origin, native)
    .map(({ revision, journal, before_copy }) => ({
      revision,
      journal,
      ...(before_copy ? { before: snapshot(before_copy) } : {})
    }));
}

export type RecordedEdit = {
  copy: Pick<Publication, 'origin' | 'native' | 'entry' | 'actor' | 'task'>;
  change: NativeEdit;
  delivery: Delivery;
  selected: boolean;
  before?: CopySnapshot | undefined;
};
// Both live publication and rollback keep the audit event and its stable message identity together.
export function recordCopyEdit(store: Store, board: TaskBoard, edit: RecordedEdit) {
  const { copy, change, delivery, selected, before } = edit;
  const task = board.get(copy.task);
  const entry = board.revisePublishedEntry(task, copy.actor, copy.entry, {
    text: change.text, files: delivery.artifacts, replyTo: delivery.boardTask?.replyTo, at: change.at, selected
  });
  store.db
    .query(
      'INSERT INTO board_native_copy_edits(forum,origin,native,revision,journal,entry,before_copy) VALUES(?,?,?,?,?,?,?)'
    )
    .run(
      board.forum,
      copy.origin,
      copy.native,
      change.revision,
      change.journal,
      entry,
      before ? JSON.stringify(before) : null
    );
  return entry;
}
export function revisedCopy(before: Delivery, change: Change, text: string, entry: number): Delivery {
  const boardTask = before.boardTask;
    const publication = boardTask?.publication;
    const previousFooter = before.card?.footer;
  if (!boardTask || !publication?.marker || !previousFooter || !before.card)
    {throw new Error('Missing original publication identity.');}
  const footer =
    'Board reply · Revision ' + change.revision + ' · ' + change.journal.slice(0, 12) + ' · ' + publication.marker;
  return {
    ...card(text, { ...before.card, footer }, 'reply.txt'),
    artifacts: before.artifacts,
    boardTask: { ...boardTask, entry, publication: { ...publication, revision: change.revision, previousFooter } }
  };
}
export type EditPublication = { changes: NativeEdit[]; files: UploadFile[]; limits: ArtifactConfig };
function checkKnown(known: CopyEdit[], changes: NativeEdit[]) {
  if (!changes.length || known.some(({ revision, journal }, i) => {
    const step = changes[i];
    return !step || !matchesFields(step, { revision, journal });
  }))
    {throw new Error('This writer has stale or divergent native revisions.');}
}
function deliveredCopy(store: Store, key: string, copy: Extract<Publication, { state: 'delivered' }>, files: UploadFile[]): Delivery {
  const row = store.db
    .query<
      { payload: string },
      [string, string, string]
    >('SELECT payload FROM outbox WHERE key=? AND channel=? AND message=?')
    .get(key, copy.post, copy.message);
  if (!row) throw new Error('The original Discord copy is missing from the outbox.');
  const delivery: Delivery = JSON.parse(row.payload);
  if (
    !isDeepStrictEqual(
      delivery.artifacts ?? [],
      files.map(({ data: _data, ...a }) => a)
    )
  )
    {throw new Error('The native correction changed its original evidence.');}
  return delivery;
}
export function publishEdits(store: Store, board: TaskBoard, copy: Publication, publication: EditPublication) {
  const { changes, files, limits } = publication;
  const known = copyEdits(store, board.forum, copy.origin, copy.native);
  checkKnown(known, changes);
  const added = changes.slice(known.length);
  if (!added.length && copy.state !== 'incomplete') return;
  const key = 'board-entry:' + board.forum + ':' + copy.entry;
  const retain = () => {
    for (const file of files) retainBoardFile(store, { id: key + ':' + file.hash, delivery: key, file, limits });
  };
  const updated = added.at(-1);
  if (!updated) {
    retain();
    store.db
      .query('UPDATE outbox SET pending=1,partial=1,nextAttempt=0 WHERE key=? AND message=? AND blocked=0')
      .run(key, copy.message);
    return;
  }
  if (copy.state !== 'delivered')
    {throw new Error('Settle the original Discord copy before publishing another revision.');}
  const delivery = deliveredCopy(store, key, copy, files);
  const before: CopySnapshot = {
    delivery,
    files: JSON.parse(store.getMeta('attachments:' + copy.post + ':' + copy.message) ?? '[]')
  };
  const next = revisedCopy(delivery, updated, updated.text, copy.entry);
  retain();
  for (const [i, step] of added.entries())
    {recordCopyEdit(store, board, { copy, change: step, delivery, selected: step === updated, before: i === 0 ? before : undefined });}
  store.revise(key, next);
}
