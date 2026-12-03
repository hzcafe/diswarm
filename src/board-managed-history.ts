import type { Database } from 'bun:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type { BoardFact, Task } from './board.js';
import { taskLog, type Mapping } from './board-task-stage.js';

// Discord forum IDs are decimal. This private partition uses the existing global rowid allocator,
// including when a different forum still has an older bridge connected to the same database.
export const historyPartition = (forum: string, ticket: string) => 'native-history:' + forum + ':' + ticket;
const position = "json_extract(fact,'$.nativePosition')";
export const historyIndex = `CREATE UNIQUE INDEX IF NOT EXISTS board_managed_history_position
  ON board_events(forum,${position}) WHERE ${position} IS NOT NULL;
  CREATE UNIQUE INDEX IF NOT EXISTS board_managed_history_parts
  ON board_events(forum,json_extract(fact,'$.nativePartOf'),json_extract(fact,'$.ordinal'))
  WHERE json_extract(fact,'$.nativePartOf') IS NOT NULL;
  CREATE INDEX IF NOT EXISTS board_managed_roots ON board_events(forum,root,${position})
  WHERE json_extract(fact,'$.type')='message.posted' AND ${position} IS NOT NULL`;
export function indexedThrough(db: Database, partition: string) {
  return db
    .query<
      { last: number | null },
      [string]
    >(`SELECT MAX(${position}) AS last FROM board_events WHERE forum=? AND ${position} IS NOT NULL`)
    .get(partition)!.last;
}

type NativeRow = { idx: number; event_id: string; created_at: number; event_type: string; payload: string };
function lifecycleFact(row: NativeRow, task: Task, mapping: Mapping): BoardFact {
  const p = JSON.parse(row.payload);
  switch (row.event_type) {
    case 'task.claimed':
      return {
        type: row.event_type,
        epoch: mapping.sourceEpoch + p.epoch - mapping.upstreamEpoch,
        until: Date.parse(p.until),
        proof: 'retired-native-claim'
      };
    case 'task.renewed':
      return { type: row.event_type, until: Date.parse(p.until) };
    case 'task.released':
    case 'task.expired':
    case 'task.ready':
      return { type: row.event_type };
    case 'task.failed':
    case 'task.canceled':
      return { type: row.event_type, reason: p.reason };
    case 'task.completed':
      return { type: row.event_type, result: p.result ?? '',reviewedPatch:task.reviewedPatch };
    case 'task.blocked':
      return {type:row.event_type,question:p.reason,review:task.review};
    case 'task.unblocked':
      return {type:row.event_type,state:task.needs.length?'waiting':'ready'};
    case 'task.reopened':
      if (task.state === 'ready' || task.state === 'waiting') return { type: row.event_type, state: task.state };
  }
  throw new Error('Unsupported native history event ' + row.event_type);
}

// Only project receipt-confirmed appends. This also fills history on first opening an existing transfer.
export function indexManagedHistory(
  db: Database,
  journal: Database,
  forum: string,
  ticket: string,
  baseline: number,
  mappings: ReadonlyMap<string, Mapping>,
  author: (actor: string, task: Task, type: string, index: number) => string
) {
  const partition = historyPartition(forum, ticket),
    after = indexedThrough(db, partition) ?? baseline;
  const requests = db
    .query<
      { actor: string; boundary: number; native_cursor: number; event: string; response: string },
      [string, string, number]
    >('SELECT actor,boundary,native_cursor,event,response FROM board_managed_requests WHERE forum=? AND ticket=? AND native_cursor>? ORDER BY native_cursor')
    .iterate(forum, ticket, after);
  const events = journal.query<NativeRow, [string, number, number]>(
    "SELECT idx,event_id,created_at,event_type,payload FROM a2_events WHERE session_id=? AND idx>? AND idx<=? AND event_type<>'actor.seen' ORDER BY idx"
  );
  const insert = db.query('INSERT INTO board_events(forum,root,actor,at,fact) VALUES(?,?,?,?,?)');
  for (const receipt of requests) {
    const task: Task = JSON.parse(receipt.response);
    const rows = events.all(taskLog, receipt.boundary, receipt.native_cursor);
    if (!rows.length || rows[0]!.event_id !== receipt.event)
      throw new Error('Native history differs from its accepted receipt.');
    for (const row of rows) {
      if (row.idx <= after) continue;
      const payload = JSON.parse(row.payload),
        mapping = mappings.get(String(payload.id));
      if (!mapping || (row.event_type !== 'task.ready' && task.id !== mapping.source))
        throw new Error('Unbound native history event.');
      const system = row.event_type === 'task.ready' || row.event_type === 'task.expired';
      if (
        system ? payload.by !== undefined : payload.by?.actor !== author(receipt.actor, task, row.event_type, row.idx)
      )
        throw new Error('Native history author differs from its accepted receipt.');
      const fact = lifecycleFact(row, task, mapping);
      insert.run(
        partition,
        mapping.source,
        system ? 'board' : receipt.actor,
        row.created_at,
        JSON.stringify({ ...fact, nativePosition: row.idx, nativeEvent: row.event_id })
      );
    }
  }
}

// Reverse migration folds the independently decoded native facts. Keep the cursor readers already
// received only after the two representations agree. The caller operates on a detached recovery copy.
export function promoteHistory(
  db: Database,
  partition: string,
  forum: string,
  native: number,
  event: string,
  root: string,
  actor: string,
  at: number,
  fact: BoardFact,
  ordinal = 0
) {
  const row = db
    .query<
      { seq: number; root: string; actor: string; at: number; fact: string },
      (string | number)[]
    >('SELECT seq,root,actor,at,fact FROM board_events WHERE forum=? AND ' + (ordinal ? "json_extract(fact,'$.nativePartOf')=? AND json_extract(fact,'$.ordinal')=?" : position + '=?'))
    .get(partition, native, ...(ordinal ? [ordinal] : []));
  if (!row) throw new Error('Missing projected native history position during rollback.');
  const { nativePosition, nativePartOf, ordinal: part = 0, nativeEvent, ...recorded } = JSON.parse(row.fact);
  const data = JSON.stringify(fact);
  if (
    row.root !== root ||
    row.actor !== actor ||
    row.at !== at ||
    (nativePosition ?? nativePartOf) !== native ||
    part !== ordinal ||
    nativeEvent !== event ||
    !isDeepStrictEqual(recorded, JSON.parse(data))
  )
    throw new Error('Native history does not match the previously delivered cursor.');
  db.query('UPDATE board_events SET forum=?,fact=? WHERE forum=? AND seq=?').run(forum, data, partition, row.seq);
  return { seq: row.seq, root, actor, fact: data };
}
