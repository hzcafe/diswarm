import type { Database } from 'bun:sqlite';
import { hasTable } from './sqlite-columns.js';

const recoveryRecords = {
  task: { table: 'board_native_task_ids', key: 'native', fields: 'native,local AS task,source_epoch AS sourceEpoch,native_epoch AS nativeEpoch' },
  message: { table: 'board_native_discussion_copies', key: 'native', fields: 'native,task,entry,revision,channel,message,boundary,direction' },
  receipt: { table: 'board_native_task_receipts', key: 'event_id', fields: 'cursor,event_id AS event,kind,root AS task,first_seq AS firstSequence,last_seq AS lastSequence' }
};
export type RecoveredRecord = { kind: keyof typeof recoveryRecords; origin: string; id: string };

function receiptUploads(db: Database, forum: string, { origin, id }: RecoveredRecord) {
  if (!hasTable(db, 'board_native_file_links')) return [];
  return db
    .query(
      `SELECT f.id,f.name,f.type,f.size,f.sha256,l.live FROM board_native_task_receipts r
      JOIN json_each(r.payload,'$.attachments') a
      JOIN board_native_files f ON f.forum=r.forum AND f.authority=r.authority AND f.id=json_extract(a.value,'$.id')
      JOIN board_native_file_links l ON l.forum=f.forum AND l.authority=f.authority AND l.id=f.id
       AND l.message=CAST(COALESCE(json_extract(r.payload,'$.id'),r.cursor) AS TEXT)
      WHERE r.forum=? AND r.authority=? AND r.event_id=? ORDER BY f.id`
    )
    .all(forum, origin, id);
}

/** One row of what an offline recovery recorded about a native task, message or event. */
export function recoveredRecord(db: Database, forum: string, record: RecoveredRecord) {
  const { kind, origin, id } = record;
  if (!/^[a-f0-9]{64}$/.test(origin) || !id || id.length > 512)
    {throw new Error('Supply the recovered native origin and native ID.');}
  const { table, fields, key } = recoveryRecords[kind];
  if (!hasTable(db, table)) throw new Error('No recovered task history for this forum.');
  const row = db
    .query<
      Record<string, unknown>,
      [string, string, string]
    >('SELECT ' + fields + ' FROM ' + table + ' WHERE forum=? AND authority=? AND ' + key + '=?')
    .get(forum, origin, id);
  if (!row) throw new Error('No matching recovery record.');
  if (kind !== 'receipt' || (row.kind !== 'message.posted' && row.kind !== 'message.edited')) return row;
  const uploads = receiptUploads(db, forum, record);
  return uploads.length ? { ...row, uploads } : row;
}
