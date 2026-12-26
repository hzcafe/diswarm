import { journalCheckpoints, openBoardLog, taskJournal } from './board-journal.js';
import { hasTable } from './sqlite-columns.js';
import { sha256Json } from './digest.js';
import { auxiliaryVerifier } from './board-lease-clock.js';
import type { Database } from 'bun:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type { EventsPage } from '@vercel/board';
import { openBoardAuthority, type BoardAuthority } from './board-authority.js';
import { stagedAttachment, recoverUploads, uploadIds } from './board-recovered-files.js';
import type { Discussion } from './board-task-discussion.js';
import { readPublicationExport } from './board-publication.js';
import { readTaskListing, sourceState, type Source, type StageReport } from './board-task-stage.js';
import type { Store } from './store.js';
import { incompatible, managedHistory, readNative, type ManagedHistory } from './board-task-recovery-common.js';
import { ReverseProjection } from './board-task-recovery-projection.js';

function inspectLog(baseline: Database, changed: Database, verifyClock?: (db:Database)=>void) {
  // The public tail intentionally omits grants, queue records and events in other channels. The
  // pinned local backend journal lets recovery detect such writes before publishing a candidate.
  for (const db of [baseline, changed]) {
    if (db.query<{ quick_check: string }, []>('PRAGMA quick_check').get()?.quick_check !== 'ok')
      {throw incompatible('native database integrity check failed');}
  }
  const parked = journalCheckpoints(baseline)();
  const advance = journalCheckpoints(changed, verifyClock);
  if (!isDeepStrictEqual(advance(parked.cursor), parked))
    {throw incompatible('native history diverges from the parked stage');}
  const head = advance();
  return { boundary: parked.cursor, nativeOrigin: parked.sha256, head: head.cursor, digest: head.sha256 };
}
type Range = ReturnType<typeof inspectLog>;

function firstOwner(source: Source) {
  for (const task of source.tasks.values()) return task.owner;
  throw incompatible('the source has no tasks');
}

function restoreParkedCopies(store: Store, { discussion, projection, nativeOrigin }: {
  discussion: Discussion; projection: ReverseProjection; nativeOrigin: string;
}) {
  store.db
    .exec(`CREATE TABLE IF NOT EXISTS board_native_discussion_copies(forum TEXT NOT NULL,authority TEXT NOT NULL,
    native TEXT NOT NULL,task TEXT NOT NULL,entry INTEGER NOT NULL,revision INTEGER NOT NULL,channel TEXT NOT NULL,message TEXT NOT NULL,
    boundary TEXT NOT NULL,direction TEXT NOT NULL,PRIMARY KEY(forum,authority,native),UNIQUE(forum,authority,channel,message))`);
  const intact = store.db.query(
    'SELECT 1 FROM board_native_files WHERE forum=? AND authority=? AND id=? AND owner=? AND name=? AND size=? AND type=? AND sha256=?'
  );
  for (const c of discussion.copies) {
    if (c.files.some(f => !intact.get(projection.source.forum, nativeOrigin, f.native, c.actor, f.name, f.size, f.type, f.hash)))
      {throw incompatible('a parked discussion file or its uploader changed');}
    projection.copies.record(c);
    projection.copies.linkFiles(
      { task: c.task, message: c.native, entry: c.revision },
      c.files.map(stagedAttachment),
      c.files.map((f) => f.discordId)
    );
  }
}

type ForkReader = { store: Store; native: BoardAuthority; owner: string; raw: Database; range: Range; projection: ReverseProjection };

async function replayEvents({ store, native, owner, raw, range, projection }: ForkReader) {
  const channel = 'tasks/' + projection.source.forum;
  let after = range.boundary;
  store.db.transaction(()=>projection.restoreGrantsAt(after)).immediate();
  while (after < range.head) {
    const page = await readNative<EventsPage>(
      native,
      owner,
      '/events?' + new URLSearchParams({ channel, after: String(after), all: '1', limit: '100' })
    );
    const end = Number(page.cursor);
    if (!Number.isSafeInteger(end) || end <= after || end > range.head)
      {throw incompatible('native event cursor moved during recovery');}
    const events = new Map(page.events.map((e) => [Number(e.cursor), e]));
    const from = after;
    store.db
      .transaction(() => {
        for (const row of taskJournal(raw, from, end)) {
          projection.apply(row, events.get(row.idx));
          projection.restoreGrantsAt(row.idx);
          events.delete(row.idx);
        }
        if (events.size) throw incompatible('a public event is missing from the native journal');
      })
      .immediate();
    after = end;
  }
}

async function verifyListing({ native, owner, projection }: ForkReader) {
  const remaining = new Set(projection.mappings.keys());
  await readTaskListing('tasks/' + projection.source.forum, path => readNative(native, owner, path), message => {
    if (!remaining.delete(message.id)) throw incompatible('native task listing differs from recorded roots');
    projection.verify(message);
  }, () => incompatible('native task listing did not advance'));
  if (remaining.size) throw incompatible('a recorded root is missing from the native task listing');
}

type Replay = { store: Store; source: Source; stage: StageReport; fork: string; receiptFile?: string };
type Opened = { raw: Database; range: Range; history: ManagedHistory | undefined };

async function readFork({ store, source, stage, fork, receiptFile }: Replay, { raw, range, history }: Opened) {
  await using native = await openBoardAuthority(fork);
  const owner = firstOwner(source);
  const publications = await readPublicationExport(receiptFile, store, source.forum, range.nativeOrigin);
  const confirmedPublications = publications.size;
  const confirmedEdits = Array.from(publications.values()).reduce((n, c) => n + (c.edits?.length ?? 0), 0);
  const publicationDigest = confirmedEdits ? sha256Json([...publications.values()]) : null;
  const { mappings, discussion } = stage;
  const projection = new ReverseProjection({ store, source, nativeOrigin: range.nativeOrigin, journal: raw, mappings, discussion, publications, history });
  const uploads = await recoverUploads(fork, native, { db: store.db, forum: source.forum, origin: range.nativeOrigin }, projection.actor);
  if (discussion) restoreParkedCopies(store, { discussion, projection, nativeOrigin: range.nativeOrigin });
  const reader = { store, native, owner, raw, range, projection };
  await replayEvents(reader);
  await verifyListing(reader);
  return { projection, uploads, confirmedPublications, confirmedEdits, publicationDigest };
}

function settleLinkedCards(store: Store, projection: ReverseProjection, history: ManagedHistory | undefined) {
  const { forum } = projection.source;
  projection.finish();
  if (history && hasTable(store.db, 'board_managed_views')) {
    for (const row of store.db.query<{id:string},[string,string]>("SELECT id FROM board_managed_views WHERE forum=? AND ticket=? AND json_extract(view,'$.channel') IS NOT NULL").iterate(forum, history.ticket))
      {projection.changedCards.add(row.id);}
  }
  const linked = [...projection.changedCards];
  const settled = store.db.query(
    'SELECT 1 FROM outbox WHERE key=? AND channel=? AND message IS NOT NULL AND pending=0 AND blocked=0 AND partial=0'
  );
  for (const id of linked) {
    const channel = projection.board.get(id).channel;
    if (!settled.get('board:' + forum + ':' + id + ':' + channel, channel))
      {throw incompatible('settle the original task card before recovering linked changes');}
  }
  if (linked.length) store.setMeta('board-recovered-cards:' + forum, JSON.stringify(linked));
}

export type ReplayFiles = { anchor: string; fork: string; receiptFile?: string };

export async function replay(store: Store, source: Source, stage: StageReport, { anchor, fork, receiptFile }: ReplayFiles) {
  using parked = openBoardLog(anchor);
  if (!stage.discussion && (await uploadIds(anchor)).length)
    {throw incompatible('the parked format-2 stage contained unexpected uploads');}
  using raw = openBoardLog(fork);
  const history = managedHistory(store.db, source.forum);
  const verifyClock = history && auxiliaryVerifier(store.db, source.forum, history.ticket);
  const range = inspectLog(parked, raw, verifyClock);
  const { projection, uploads, confirmedPublications, confirmedEdits, publicationDigest } =
    await readFork({ store, source, stage, fork, receiptFile }, { raw, range, history });
  if (!isDeepStrictEqual(inspectLog(parked, raw,verifyClock), range))
    {throw incompatible('native state changed while the recovery copy was open');}
  store.db.transaction(() => settleLinkedCards(store, projection, history)).immediate();
  // Re-fold the entire legacy history independently of the imported materialized views.
  const rebuilt = sourceState(store.db, source.forum);
  return {
    ...range,
    ...uploads,
    tasks: rebuilt.tasks.size,
    changedTasks: projection.changedRoots.size,
    originalDiscussionCopies: stage.discussion?.copies.length ?? 0,
    ...(confirmedPublications ? { confirmedPublications } : {}),
    ...(confirmedEdits ? { confirmedEdits, publicationDigest } : {}),
    events: rebuilt.events - source.events,
    cursor: rebuilt.cursor,
    originalReceipts: rebuilt.receipts,
    deliveryCheckpoints: rebuilt.deliveries.length
  };
}
