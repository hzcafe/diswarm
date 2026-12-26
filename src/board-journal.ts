import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

export const openBoardLog = (dir: string, strict = true) => new Database(join(dir, 'local.db'), { readonly: true, strict });

// A2 stores its canonical local sessions separately from derived views and consumer cursors.
export type NativeRow = {
  idx: number;
  event_type: string;
  payload: string;
  event_id: string;
  created_at: number;
  cause: string | null;
};
export const taskLog = 'board\x1fboard';
export const logColumns = 'idx,event_type,payload,event_id,created_at,cause';
export function journalPost(db: Database, position: number | string) {
  return db.query<Pick<NativeRow, 'event_id' | 'payload'>, [string, number | string]>(
    "SELECT event_id,payload FROM a2_events WHERE session_id=? AND idx=? AND event_type='message.posted'"
  ).get(taskLog, position);
}
export function* taskJournal(db: Database, after = -Infinity, through = Infinity) {
  using rows = db.prepare<NativeRow, [string, number, number]>(
    `SELECT ${logColumns} FROM a2_events WHERE session_id=? AND idx>? AND idx<=? ORDER BY idx`
  );
  yield* rows.iterate(taskLog, after, through);
}
export function journalCheckpoints(db: Database, verifyClock?: (db: Database) => void) {
  if (verifyClock) verifyClock(db);
  else if (db.query('SELECT 1 FROM a2_events WHERE session_id<>? LIMIT 1').get(taskLog))
    {throw new Error('Unexpected native session in the task stage.');}
  const digest = createHash('sha256');
  let cursor = 0;
  return (through = Infinity) => {
    for (const row of taskJournal(db, cursor || -Infinity, through)) {
      if (row.idx !== cursor + 1) throw new Error('The parked task history has a gap.');
      cursor = row.idx;
      digest.update(JSON.stringify(row) + '\n');
    }
    return { cursor, sha256: digest.copy().digest('hex') };
  };
}
export function nativeCheckpoint(dir: string, through = Number.MAX_SAFE_INTEGER, verifyClock?: (db: Database) => void) {
  using db = openBoardLog(dir);
  return journalCheckpoints(db, verifyClock)(through);
}
