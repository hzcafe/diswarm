import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { taskLog } from './board-task-stage.js';

export const openChannelLog = (dir: string) => new Database(join(dir, 'local.db'), { readonly: true });
export const channelLogHead = (db: Database) =>
  db.query<{ head: number }, [string]>('SELECT coalesce(max(idx),-1) head FROM a2_events WHERE session_id=?').get(taskLog)!.head;

const cursors = {
  members: ['board_channel_member_cursors', 'position'],
  mentions: ['board_channel_mention_progress', 'position'],
  reads: ['board_read_projection', 'head']
} as const;
const pageSize = 512;

/** Apply each native event once, up to the head observed at entry. Each registry commit includes its cursor. */
export async function replayChannelLog<Row extends { idx: number }>(
  registry: Database, space: string, dir: string, index: keyof typeof cursors,
  columns: string, apply: (row: Row) => void, reached?: () => boolean
) {
  using log = openChannelLog(dir);
  const head = channelLogHead(log);
  const [table, column] = cursors[index];
  const checkpoint = registry.query<{ position: number }, [string]>(`SELECT ${column} AS position FROM ${table} WHERE space=?`);
  const position = () => checkpoint.get(space)?.position ?? -1;
  let after = position();
  if (index === 'mentions' && after > head)
    throw Error('The named Board event log is older than its mention registry. Restore the matching backup.');
  if (index === 'reads' && (after > head || registry.query('SELECT 1 FROM board_read_enrollment WHERE space=? AND head>? LIMIT 1').get(space, head)))
    throw Error('The named Board event log is older than its read positions. Restore its matching backup.');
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
    if (!filter && !rows.length) throw Error(index === 'members'
      ? 'The Board log changed during channel membership recovery.' : 'The named Board event log changed while reading mentions.');
    after = commit.immediate(rows, filter && rows.length < pageSize ? head : rows.at(-1)!.idx);
    if (reached?.() || after >= head) break;
    await Bun.sleep(0);
  }
  return head;
}
