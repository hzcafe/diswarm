import type { Database } from 'bun:sqlite';
import { z } from 'zod';
import type { EventsPage, MessageView } from '@vercel/board';
import type { BoardAuthority } from './board-authority.js';
import { isDeepStrictEqual } from 'node:util';
import type { BoardEventRow, BoardFact, Task } from './board.js';
import { taskLog, type NativeRow } from './board-journal.js';
import { sourceLeaseEpoch, type Mapping } from './board-task-stage.js';

// Discord forum IDs are decimal. This private partition uses the existing global rowid allocator,
// including when a different forum still has an older bridge connected to the same database.
export const historyPartition = (forum: string, ticket: string) => 'native-history:' + forum + ':' + ticket;
const replyReceipt = z.object({ seq: z.number() });
export type ReplyReceipt = z.output<typeof replyReceipt>;
export const acceptedReplyEntry = (response: string | null) => replyReceipt.safeParse(JSON.parse(response ?? 'null')).data?.seq;
const position = "json_extract(fact,'$.nativePosition')";
export const historyIndex = `CREATE UNIQUE INDEX IF NOT EXISTS board_managed_history_position
  ON board_events(forum,${position}) WHERE ${position} IS NOT NULL;
  CREATE UNIQUE INDEX IF NOT EXISTS board_managed_history_parts
  ON board_events(forum,json_extract(fact,'$.nativePartOf'),json_extract(fact,'$.ordinal'))
  WHERE json_extract(fact,'$.nativePartOf') IS NOT NULL;
  CREATE INDEX IF NOT EXISTS board_managed_roots ON board_events(forum,root,${position})
  WHERE json_extract(fact,'$.type')='message.posted' AND ${position} IS NOT NULL`;
export function latestAdmission(db: Database, forum: string, ticket: string) {
  return db.query<{ response: string }, [string, string]>(
    "SELECT response FROM board_managed_requests WHERE forum=? AND ticket=? AND json_extract(command,'$.action')='admission' ORDER BY json_extract(response,'$.revision') DESC LIMIT 1"
  ).get(forum, ticket);
}

export function indexedThrough(db: Database, partition: string) {
  return db
    .query<
      { last: number | null },
      [string]
    >(`SELECT MAX(${position}) AS last FROM board_events WHERE forum=? AND ${position} IS NOT NULL`)
    .get(partition)?.last ?? null;
}

export type JournalChange = Omit<NativeRow, 'cause'>;
const journalObject = z.looseObject({});
export const journalPayload = (row: JournalChange) => journalObject.parse(JSON.parse(row.payload));

const claimAuthor = z.object({ actor: z.string() });
const journalAuthor = z.object({ actor: z.string(), principal: z.string(), profile: z.string().nullable() });
export function matchesJournalAuthor(value: unknown, expected: MessageView['by']) {
  return isDeepStrictEqual(journalAuthor.safeParse(value).data, expected);
}

export function isLocalPost(post: { noSync?: unknown; origin?: unknown; from?: unknown; schedule?: unknown }) {
  return !!post.noSync && !post.origin && !post.from && !post.schedule;
}

// Imported claims share the lease timeline. Their proof is no token digest, unlike a live lease's.
export const retiredClaimProof = 'retired-native-claim';
export const claimReceipt = z.object({ epoch: z.number(), until: z.string(), token: z.unknown().optional() });

export async function readTaskEvent(native: BoardAuthority, actor: string, forum: string, cursor: number) {
  const query = new URLSearchParams({ channel: 'tasks/' + forum, after: String(cursor - 1), all: '1', limit: '1' });
  const response = await native.request(actor, '/events?' + query);
  if (!response.ok) return undefined;
  const page: EventsPage = await response.json();
  const event = page.events[0];
  return event && Number(event.cursor) === cursor ? event : undefined;
}

export function journalChanges(db: Database, after: number, through = Infinity) {
  return db.query<JournalChange, [string, number, number]>(
    "SELECT idx,created_at,event_type,event_id,payload FROM a2_events WHERE session_id=? AND idx>? AND idx<=? AND event_type<>'actor.seen' ORDER BY idx"
  ).all(taskLog, after, through);
}

// The task root and author a native journal row is projected under.
export interface NativeEntry { root: string; actor: string; row: JournalChange }

export function nativeFactWriter(db: Database, partition: string) {
  const insert = db.query('INSERT INTO board_events(forum,root,actor,at,fact) VALUES(?,?,?,?,?)');
  return ({ root, actor, row }: NativeEntry, fact: BoardFact, ordinal = 0) => {
    const place = ordinal ? { nativePartOf: row.idx, ordinal } : { nativePosition: row.idx };
    const data = JSON.stringify({ ...fact, ...place, nativeEvent: row.event_id });
    return Number(insert.run(partition, root, actor, row.created_at, data).lastInsertRowid);
  };
}

export function nativeTransition(type: string, payload: Record<string, unknown>, mapping: Mapping) {
  switch (type) {
    case 'task.claimed': {
      const { epoch, until } = claimReceipt.parse(payload);
      return { type, proof: retiredClaimProof, epoch: sourceLeaseEpoch(mapping, epoch), until: Date.parse(until) } as const;
    }
    case 'task.renewed': return { type, until: Date.parse(z.string().parse(payload.until)) } as const;
    case 'task.failed':
    case 'task.canceled': return { type, reason: z.string().parse(payload.reason) } as const;
    case 'task.released':
    case 'task.expired':
    case 'task.ready': return { type } as const;
    default: return undefined;
  }
}
export type NativeTransition = NonNullable<ReturnType<typeof nativeTransition>>;

function outcomeFact(type: string, p: Record<string, unknown>, task: Task): BoardFact | undefined {
  switch (type) {
    case 'task.completed': return { type, result: z.string().nullish().parse(p.result) ?? '', reviewedPatch: task.reviewedPatch };
    case 'task.blocked': return { type, question: z.string().parse(p.reason), review: task.review };
    case 'task.unblocked': return { type, state: task.needs.length ? 'waiting' : 'ready' };
    case 'task.reopened':
      return task.state === 'ready' || task.state === 'waiting' ? { type, state: task.state } : undefined;
    default: return undefined;
  }
}

function checkLifecycleAuthor(row: JournalChange, p: Record<string, unknown>, nativeAuthor: () => string) {
  const system = row.event_type === 'task.ready' || row.event_type === 'task.expired';
  if (system ? p.by !== undefined : claimAuthor.safeParse(p.by).data?.actor !== nativeAuthor())
    {throw new Error('Native history author differs from its accepted receipt.');}
  return system;
}

export interface LifecycleEvent { actor: string; task: Task; row: JournalChange }

export function appendLifecycle(
  ctx: { appendFact: ReturnType<typeof nativeFactWriter>; byNative: ReadonlyMap<string, Mapping> },
  { actor, task, row }: LifecycleEvent, nativeAuthor: () => string
) {
  const p = journalPayload(row); const mapping = ctx.byNative.get(String(p.id));
  if (!mapping || (row.event_type !== 'task.ready' && task.id !== mapping.source))
    {throw new Error('Unbound native history event.');}
  const system = checkLifecycleAuthor(row, p, nativeAuthor);
  const fact = nativeTransition(row.event_type, p, mapping) ?? outcomeFact(row.event_type, p, task);
  if (!fact) throw new Error('Unsupported native history event ' + row.event_type);
  return ctx.appendFact({ root: mapping.source, actor: system ? 'board' : actor, row }, fact);
}

// Older transfers can have accepted receipts without a projected history.
export function backfillHistory(db: Database, journal: Database, { forum, ticket, after }: { forum: string; ticket: string; after: number },
  record: (actor: string, task: Task, row: JournalChange) => number) {
  const receipts = db.query<{ actor: string; boundary: number; native_cursor: number; event: string; response: string }, [string, string, number]>(
    'SELECT actor,boundary,native_cursor,event,response FROM board_managed_requests WHERE forum=? AND ticket=? AND native_cursor>? ORDER BY native_cursor'
  ).iterate(forum, ticket, after);
  for (const receipt of receipts) {
    const task: Task = JSON.parse(receipt.response);
    const rows = journalChanges(journal, receipt.boundary, receipt.native_cursor);
    if (rows[0]?.event_id !== receipt.event) throw new Error('Native history differs from its accepted receipt.');
    for (const row of rows) if (row.idx > after) record(receipt.actor, task, row);
  }
}

// Reverse migration folds the independently decoded native facts. Keep the cursor readers already
// received only after the two representations agree. The caller operates on a detached recovery copy.
export interface PromotedFact extends NativeEntry { fact: BoardFact; ordinal?: number }

function matchesProjection(row: BoardEventRow, { root, actor, row: journal, fact, ordinal = 0 }: PromotedFact) {
  const { nativePosition, nativePartOf, ordinal: part = 0, nativeEvent, ...recorded } = JSON.parse(row.fact);
  if (row.root !== root || row.actor !== actor || row.at !== journal.created_at) return false;
  if ((nativePosition ?? nativePartOf) !== journal.idx || part !== ordinal || nativeEvent !== journal.event_id) return false;
  return isDeepStrictEqual(recorded, JSON.parse(JSON.stringify(fact)));
}

export function promoteHistory(db: Database, { partition, forum }: { partition: string; forum: string }, promoted: PromotedFact) {
  const { root, actor, row: journal, fact, ordinal = 0 } = promoted;
  const row = db
    .query<BoardEventRow, Array<string | number>>('SELECT seq,root,actor,at,fact FROM board_events WHERE forum=? AND ' + (ordinal ? "json_extract(fact,'$.nativePartOf')=? AND json_extract(fact,'$.ordinal')=?" : position + '=?'))
    .get(partition, journal.idx, ...(ordinal ? [ordinal] : []));
  if (!row) throw new Error('Missing projected native history position during rollback.');
  if (!matchesProjection(row, promoted))
    {throw new Error('Native history does not match the previously delivered cursor.');}
  const data = JSON.stringify(fact);
  db.query('UPDATE board_events SET forum=?,fact=? WHERE forum=? AND seq=?').run(forum, data, partition, row.seq);
  return { seq: row.seq, root, actor, fact: data };
}
