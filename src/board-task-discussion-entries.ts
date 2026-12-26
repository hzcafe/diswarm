import { authorDelivery, correctionFooter } from './board-author-delivery.js';
import { outboxDelivery } from './store.js';
import { sha256Hex } from './digest.js';
import type { Database } from 'bun:sqlite';
import { matchesFields } from './validation.js';
import { isDeepStrictEqual } from 'node:util';
import { withdrawnReplyText, type BoardFact, type BoardEntry } from './board.js';
import { sameNamedFile, type Delivery, type UploadedFile } from './types.js';
import {
  discordActor, fileSource, invalid, recordedMessage, snowflake,
  type Binding, type Deferred, type Entry, type FileSource
} from './board-task-discussion-model.js';

export type RowFact = Extract<BoardFact, { type: 'message.replied' | 'message.edited' | 'message.deleted' }>;
type SourceRef = NonNullable<RowFact['source']>;
type Start = { at: number; actor: string; replyTo?: string; revision: number };
export type FactRow = { seq: number; at: number; actor: string; fact: string };

export type TaskScan = {
  db: Database;
  forum: string;
  task: string;
  recorded: Binding | undefined;
  authorTombstones: boolean;
  current: Map<string, { entry: Entry; notices: boolean }>;
  messages: Set<string>;
  revisions: Map<number, number>;
  starts: Map<number, Start>;
  deferred: Deferred[];
};

type Step = {
  scan: TaskScan;
  row: FactRow;
  fact: RowFact;
  recorded: Binding;
  body: BoardEntry;
  files: FileSource[];
  content: { labels: Record<string, string>; reactions: Record<string, string[]>; replyTo: string | null; text: string; files: FileSource[] };
  originalEntry: number;
  previousRevision: number | undefined;
  withdrawn: boolean;
};

type Sent = NonNullable<ReturnType<typeof outboxDelivery>>;
type DeliveredTask = NonNullable<Delivery['boardTask']>;

function dropDeleted(scan: TaskScan, post: string, src: SourceRef | undefined) {
  if (src?.channel !== post || !src.message) return;
  const previous = scan.current.get(src.message)?.entry;
  if (previous) scan.deferred.push({ task: scan.task, entry: previous.revision, reason: 'deleted' });
  scan.current.delete(src.message);
}

function trackRevision(scan: TaskScan, row: FactRow, fact: RowFact, body: BoardEntry) {
  const originalEntry = fact.revises ?? row.seq;
  if (!scan.revisions.has(originalEntry)) return { superseded: false, previousRevision: undefined };
  if (originalEntry === row.seq && fact.type === 'message.replied' && !fact.source)
    {scan.starts.set(row.seq, { at: row.at, actor: row.actor, replyTo: body.replyTo, revision: row.seq });}
  const first = scan.starts.get(originalEntry);
  if (!first || fact.source || first.actor !== row.actor || first.replyTo !== body.replyTo)
    {throw invalid('outgoing revision lost its original author or target');}
  const previousRevision = first.revision;
  first.revision = row.seq;
  return { superseded: scan.revisions.get(originalEntry) !== row.seq, previousRevision };
}

function incomingSkip(step: Step, id: string, previous: Entry | undefined) {
  const { scan, row, fact } = step;
  if (!discordActor(row.actor) || (previous && previous.actor !== row.actor)) return 'unverified Discord author';
  if (fact.type === 'message.edited' && !previous) return 'missing original revision';
  if (fact.type === 'message.replied' && scan.messages.has(id)) throw invalid('duplicate Discord source');
  return undefined;
}

function adoptAttachmentIds(files: FileSource[], ids: string[] | undefined) {
  if (ids?.length !== files.length || !ids.every(snowflake)) return;
  for (const [i, file] of files.entries()) file.discordId ??= ids[i];
}

function supersedeEdited(scan: TaskScan, fact: RowFact, id: string) {
  const previous = scan.current.get(id)?.entry;
  if (fact.type === 'message.edited' && previous) {
    scan.deferred.push({ task: scan.task, entry: previous.revision, reason: 'superseded by edit' });
    scan.current.delete(id);
  }
  return previous;
}

const firstSeen = (previous: Entry | undefined, row: FactRow) =>
  previous ? { entry: previous.entry, recordedAt: previous.recordedAt } : { entry: row.seq, recordedAt: row.at };

function incomingEntry(step: Step, src: SourceRef): Entry | string {
  const { scan, row, fact, recorded } = step;
  const id = src.message;
  if (src.channel !== recorded.post || !recordedMessage(id, recorded.boundary)) return 'outside current recorded post';
  const previous = supersedeEdited(scan, fact, id);
  const skip = incomingSkip(step, id, previous);
  if (skip) return skip;
  scan.messages.add(id);
  adoptAttachmentIds(step.files, src.attachmentIds);
  return {
    ...recorded,
    ...firstSeen(previous, row),
    ...(src.editedAt ? { editedAt: src.editedAt } : {}),
    revision: row.seq,
    actor: row.actor,
    message: id,
    direction: 'incoming',
    ...step.content
  };
}

const deliveredText = (delivery: Delivery) => delivery.file?.content ?? delivery.content;
const expectedText = ({ withdrawn, body }: Step) => (withdrawn ? withdrawnReplyText : body.text || 'Attached evidence');

function deliveredTask(step: Step, delivery: Delivery): DeliveredTask {
  const { scan, row, files, originalEntry } = step;
  if (
    deliveredText(delivery) !== expectedText(step) ||
    delivery.card?.subtitle !== row.actor ||
    !isDeepStrictEqual((delivery.artifacts ?? []).map(fileSource), files)
  )
    {throw invalid('recorded entry differs from its delivered text, author or files');}
  const task = delivery.boardTask;
  if (!task || !matchesFields(task, { forum: scan.forum, id: scan.task, entry: originalEntry }))
    {throw invalid('delivery does not identify the source entry');}
  return task;
}

function authorMarker(step: Step, delivery: Delivery, id: string) {
  const { scan, row, recorded, originalEntry, body } = step;
  const selection = { task: scan.task, channel: recorded.post, boundary: recorded.boundary, entry: originalEntry };
  if (!discordActor(row.actor) || !authorDelivery(delivery, scan.forum, selection, row.actor.slice(8))) return undefined;
  const { contributor, replyTo } = delivery.boardTask;
  const matches =
    contributor.correction?.message === id &&
    contributor.correction.previous === step.previousRevision &&
    replyTo === body.replyTo;
  return matches ? { marker: contributor.marker } : undefined;
}

type Uploads = { receipt: unknown; uploaded: UploadedFile[] };
type Marker = Parameters<typeof correctionFooter>[2];

function tombstoneMatches(step: Step, delivery: Delivery, task: DeliveredTask, { receipt, uploaded, marker }: Uploads & { marker: Marker }) {
  return (
    !task.managedReply &&
    delivery.card?.footer === correctionFooter(step.originalEntry, step.row.seq, marker) &&
    !delivery.file &&
    Boolean(receipt) &&
    isDeepStrictEqual(uploaded, [])
  );
}

function bindUpload(file: FileSource, uploaded: UploadedFile[]) {
  const matches = uploaded.filter((a) => sameNamedFile(a, file) && snowflake(a.id));
  const [match] = matches;
  if (!match || matches.length !== 1) return false;
  file.discordId = match.id;
  return true;
}

function receiptSkip(delivery: Delivery, files: FileSource[], uploaded: UploadedFile[]) {
  const fullText = delivery.file;
  if (
    fullText &&
    !uploaded.some((u) => u.hash === sha256Hex(fullText.content) && u.name === fullText.name && snowflake(u.id))
  )
    {return 'missing full-text Discord attachment receipt';}
  if (files.some((file) => !bindUpload(file, uploaded))) return 'missing Discord attachment receipt';
  return undefined;
}

function readUploads(db: Database, post: string, id: string) {
  const receipt = db
    .query<{ value: string }, [string]>('SELECT value FROM meta WHERE key=?')
    .get('attachments:' + post + ':' + id);
  const uploaded: UploadedFile[] = JSON.parse(receipt?.value ?? '[]');
  return { receipt, uploaded };
}

function outgoingEntry(step: Step): Entry | string {
  const { scan, recorded, originalEntry, withdrawn } = step;
  const sent = outboxDelivery(scan.db, 'board-entry:' + scan.forum + ':' + originalEntry, recorded.post);
  if (!sent?.delivered || !recordedMessage(sent.message, recorded.boundary)) return 'missing settled Discord delivery';
  const delivery: Delivery = JSON.parse(sent.payload);
  const task = deliveredTask(step, delivery);
  const id = sent.message;
  if (scan.messages.has(id)) throw invalid('two entries claim the same Discord copy');
  scan.messages.add(id);
  const uploads = readUploads(scan.db, recorded.post, id);
  if (withdrawn) {
    const author = authorMarker(step, delivery, id);
    if (!author || !tombstoneMatches(step, delivery, task, { ...uploads, ...author }))
      {throw invalid('the author withdrawal has no matching settled Discord tombstone');}
  }
  return receiptSkip(delivery, step.files, uploads.uploaded) ?? outgoingRecord(step, sent, id);
}

function outgoingRecord(step: Step, sent: Sent, id: string): Entry {
  const { scan, row, fact, recorded, originalEntry, withdrawn } = step;
  return {
    ...recorded,
    entry: originalEntry,
    ...(withdrawn ? { withdrawn: true } : {}),
    recordedAt: scan.starts.get(originalEntry)?.at ?? row.at,
    ...(fact.revises ? { editedAt: row.at } : {}),
    delivery: { revision: sent.revision, generation: sent.generation },
    revision: row.seq,
    message: id,
    actor: row.actor,
    direction: 'outgoing',
    ...step.content
  };
}

function entryFiles(body: BoardEntry): FileSource[] {
  return (body.files ?? []).map((file) => ({
    ...(file.discordId ? { discordId: file.discordId } : {}),
    ...fileSource(file)
  }));
}

function scanRevision(scan: TaskScan, row: FactRow, fact: RowFact, recorded: Binding) {
  const src = fact.source;
  const originalEntry = fact.revises ?? row.seq;
  const withdrawn = fact.type === 'message.deleted';
  const body: BoardEntry = withdrawn ? { text: '', replyTo: scan.starts.get(originalEntry)?.replyTo } : fact;
  const { superseded, previousRevision } = trackRevision(scan, row, fact, body);
  if (superseded) return 'superseded by edit';
  const files = entryFiles(body);
  const content = {
    labels: {}, reactions: {}, replyTo: (src ? src.replyTo : body.replyTo) ?? null, text: body.text, files
  };
  const step: Step = { scan, row, fact, recorded, body, files, content, originalEntry, previousRevision, withdrawn };
  const entry = src ? incomingEntry(step, src) : outgoingEntry(step);
  if (typeof entry === 'string') return entry;
  scan.current.set(entry.message, { entry, notices: !!body.notices?.length });
  return undefined;
}

/** Returns the reason this row is deferred, or nothing when it became the current copy. */
export function scanRow(scan: TaskScan, row: FactRow) {
  const fact: RowFact = JSON.parse(row.fact);
  const { recorded } = scan;
  if (!recorded || row.seq <= recorded.adoption || fact.hostOnly) return 'outside current recorded post';
  if (fact.type === 'message.deleted' && (fact.source || !scan.authorTombstones)) {
    dropDeleted(scan, recorded.post, fact.source);
    return 'deleted';
  }
  return scanRevision(scan, row, fact, recorded);
}
