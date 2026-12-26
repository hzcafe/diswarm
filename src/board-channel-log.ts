import type { Database } from 'bun:sqlite';
import { openBoardLog, taskLog } from './board-journal.js';
export const openChannelLog = (dir: string) => openBoardLog(dir, false);
export const channelLogHead = (db: Database) =>
  db.query<{ head: number }, [string]>('SELECT coalesce(max(idx),-1) head FROM a2_events WHERE session_id=?').get(taskLog)?.head ?? -1;

const cursors = {
  members: ['board_channel_member_cursors', 'position'],
  mentions: ['board_channel_mention_progress', 'position'],
  reads: ['board_read_projection', 'head']
} as const;
const pageSize = 512;

export interface ChannelReplay<Row> {
  space: string;
  dir: string;
  index: keyof typeof cursors;
  columns: string;
  apply: (row: Row) => void;
  reached?: () => boolean;
}

function checkFresh(registry: Database, { index, space }: { index: keyof typeof cursors; space: string }, after: number, head: number) {
  if (index === 'mentions' && after > head)
    {throw new Error('The named Board event log is older than its mention registry. Restore the matching backup.');}
  if (index === 'reads' && (after > head || registry.query('SELECT 1 FROM board_read_enrollment WHERE space=? AND head>? LIMIT 1').get(space, head)))
    {throw new Error('The named Board event log is older than its read positions. Restore its matching backup.');}
}

const missingRows = (index: keyof typeof cursors) => new Error(index === 'members'
  ? 'The Board log changed during channel membership recovery.' : 'The named Board event log changed while reading mentions.');

function pageEnd(rows: Array<{ idx: number }>, { filter, head, index }: { filter: string; head: number; index: keyof typeof cursors }) {
  const last = rows.at(-1);
  if (!last) {
    if (!filter) throw missingRows(index);
    return head;
  }
  return filter && rows.length < pageSize ? head : last.idx;
}

/** Apply each native event once, up to the head observed at entry. Each registry commit includes its cursor. */
export async function replayChannelLog<Row extends { idx: number }>(registry: Database, replay: ChannelReplay<Row>) {
  const { space, dir, index, columns, apply, reached } = replay;
  using log = openChannelLog(dir);
  const head = channelLogHead(log);
  const [table, column] = cursors[index];
  const checkpoint = registry.query<{ position: number }, [string]>(`SELECT ${column} AS position FROM ${table} WHERE space=?`);
  const position = () => checkpoint.get(space)?.position ?? -1;
  let after = position();
  checkFresh(registry, replay, after, head);
  const filter = index === 'reads' ? " AND event_type IN ('message.posted','message.deleted')" : '';
  const page = log.query<Row, [string, number, number]>(`SELECT idx, ${columns} FROM a2_events
    WHERE session_id=? AND idx>? AND idx<=?${filter} ORDER BY idx LIMIT ${pageSize}`);
  const advance = registry.query(`INSERT INTO ${table}(space,${column}) VALUES(?,?)
    ON CONFLICT(space) DO UPDATE SET ${column}=excluded.${column}`);
  const commit = registry.transaction((rows: Row[], next: number) => {
    // Another reader may have committed these events (and later edits or deletes) while this one yielded.
    const committed = position();
    if (committed >= next) return committed;
    for (const row of rows) if (row.idx > committed) apply(row);
    advance.run(space, next);
    return next;
  });
  while (after < head) {
    const rows = page.all(taskLog, after, head);
    after = commit.immediate(rows, pageEnd(rows, { filter, head, index }));
    if (reached?.() || after >= head) break;
    await Bun.sleep(0);
  }
  return head;
}
