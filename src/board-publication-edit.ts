import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { TaskBoard } from './board.js';
import { boardPrincipal } from './board-authority.js';
import { card } from './render.js';
import type { Store } from './store.js';
import type { ArtifactConfig } from './config.js';
import type { Delivery, UploadedFile, UploadFile } from './types.js';
import { taskLog } from './board-task-stage.js';

export type CopySnapshot = { delivery: Delivery; files: UploadedFile[] };
type Change = { revision: number; journal: string };
export type CopyEdit = Change & { before?: CopySnapshot };
type NativeEdit = Change & { at: number; text: string };
type NativeEvent = { idx: number; event_id: string; payload: string; created_at: number };
type Publication = {
  origin: string;
  native: string;
  task: string;
  actor: string;
  entry: number;
  post: string;
  message: string | null;
  state: string;
};
export const editJournal = (row: NativeEvent) =>
  createHash('sha256')
    .update(JSON.stringify([row.idx, row.event_id, row.created_at, row.payload]))
    .digest('hex');

export function nativeEdits(db: Database, native: string, thread: string, actor: string) {
  const changes: NativeEdit[] = [];
  const author = boardPrincipal(actor);
  for (const row of db
    .query<
      NativeEvent & { event_type: string },
      [string, number, number]
    >("SELECT idx,event_id,event_type,created_at,payload FROM a2_events WHERE session_id=? AND idx>? AND event_type IN ('message.edited','message.deleted') AND json_extract(payload,'$.id')=? ORDER BY idx")
    .iterate(taskLog, Number(native), Number(native))) {
    const p = JSON.parse(row.payload);
    if (
      row.event_type !== 'message.edited' ||
      p.from !== null ||
      p.thread !== thread ||
      p.by?.actor !== author ||
      p.by.principal !== author ||
      p.by.profile !== null ||
      typeof p.text !== 'string' ||
      !p.text.trim() ||
      p.text.length > 4000
    )
      throw new Error('The native correction is unavailable for this author or message.');
    changes.push({ revision: row.idx, journal: editJournal(row), at: row.created_at, text: p.text });
  }
  return changes;
}
export function copyEdits(store: Store, forum: string, origin: string, native: string): CopyEdit[] {
  return store.db
    .query<{ revision: number; journal: string; before_copy: string | null }, [string, string, string]>(
      'SELECT revision,journal,before_copy FROM board_native_copy_edits WHERE forum=? AND origin=? AND native=? ORDER BY revision'
    )
    .all(forum, origin, native)
    .map(({ revision, journal, before_copy }) => ({
      revision,
      journal,
      ...(before_copy ? { before: JSON.parse(before_copy) as CopySnapshot } : {})
    }));
}

// Both live publication and rollback keep the audit event and its stable message identity together.
export function recordCopyEdit(
  store: Store,
  board: TaskBoard,
  copy: Pick<Publication, 'origin' | 'native' | 'entry' | 'actor' | 'task'>,
  change: NativeEdit,
  delivery: Delivery,
  selected: boolean,
  before?: CopySnapshot
) {
  const task = board.get(copy.task);
  const entry = board.editPublishedEntry(
    task,
    copy.actor,
    change.at,
    copy.entry,
    {
      text: change.text,
      files: delivery.artifacts,
      replyTo: delivery.boardTask?.replyTo
    },
    selected
  );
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
  const boardTask = before.boardTask,
    publication = boardTask?.publication,
    previousFooter = before.card?.footer;
  if (!boardTask || !publication?.marker || !previousFooter || !before.card)
    throw new Error('Missing original publication identity.');
  const footer =
    'Board reply · Revision ' + change.revision + ' · ' + change.journal.slice(0, 12) + ' · ' + publication.marker;
  return {
    ...card(text, { ...before.card, footer }, 'reply.txt'),
    artifacts: before.artifacts,
    boardTask: { ...boardTask, entry, publication: { ...publication, revision: change.revision, previousFooter } }
  };
}
export function publishEdits(
  store: Store,
  board: TaskBoard,
  copy: Publication,
  changes: NativeEdit[],
  files: UploadFile[],
  limits: ArtifactConfig
) {
  const known = copyEdits(store, board.forum, copy.origin, copy.native);
  if (
    !changes.length ||
    known.length > changes.length ||
    known.some((e, i) => e.revision !== changes[i]!.revision || e.journal !== changes[i]!.journal)
  )
    throw new Error('This writer has stale or divergent native revisions.');
  const added = changes.slice(known.length);
  if (!added.length && copy.state !== 'incomplete') return;
  const key = 'board-entry:' + board.forum + ':' + copy.entry;
  const retain = () => {
    for (const f of files)
      if (
        !store.saveArtifact(
          key + ':' + f.hash,
          key,
          JSON.stringify({ name: f.name }),
          f.hash,
          f.data,
          limits.cacheBytes,
          Date.now() + limits.retentionDays * 86400000
        )
      )
        throw new Error('Board evidence storage is full');
  };
  if (!added.length) {
    retain();
    store.db
      .query('UPDATE outbox SET pending=1,partial=1,nextAttempt=0 WHERE key=? AND message=? AND blocked=0')
      .run(key, copy.message);
    return;
  }
  if (copy.state !== 'delivered' || !copy.message)
    throw new Error('Settle the original Discord copy before publishing another revision.');
  const row = store.db
    .query<
      { payload: string },
      [string, string, string]
    >('SELECT payload FROM outbox WHERE key=? AND channel=? AND message=?')
    .get(key, copy.post, copy.message)!;
  const delivery: Delivery = JSON.parse(row.payload);
  if (
    !isDeepStrictEqual(
      delivery.artifacts ?? [],
      files.map(({ data, ...a }) => a)
    )
  )
    throw new Error('The native correction changed its original evidence.');
  const before: CopySnapshot = {
    delivery,
    files: JSON.parse(store.getMeta('attachments:' + copy.post + ':' + copy.message) ?? '[]')
  };
  const updated = added.at(-1)!;
  const next = revisedCopy(delivery, updated, updated.text, copy.entry);
  retain();
  for (const [i, step] of added.entries())
    recordCopyEdit(store, board, copy, step, delivery, step === updated, i === 0 ? before : undefined);
  store.revise(key, next);
}
