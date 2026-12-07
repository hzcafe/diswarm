import { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { Store } from './store.js';
import { taskLog } from './board-task-stage.js';

const digest = (s: string) => createHash('sha256').update(s).digest('hex');
type Change = { idx: number; kind: string; message: number | null; ref: string | null; text: string | null };
type Notice = {
  message: number;
  path: string;
  arrival: number;
  version: number;
  reason: string;
  seen: number;
  excerpt: string;
};

export class ChannelMentions {
  constructor(private store: Store) {
    store.db
      .exec(`CREATE TABLE IF NOT EXISTS board_channel_mention_sets(space TEXT NOT NULL,ref TEXT NOT NULL,path TEXT NOT NULL,digest TEXT NOT NULL,targets TEXT NOT NULL,
      PRIMARY KEY(space,ref), UNIQUE(space,path,digest));
    CREATE TABLE IF NOT EXISTS board_channel_mention_messages(space TEXT NOT NULL,message INTEGER NOT NULL,path TEXT NOT NULL,version INTEGER NOT NULL,bodyHash TEXT NOT NULL,excerpt TEXT NOT NULL,
      PRIMARY KEY(space,message));
    CREATE TABLE IF NOT EXISTS board_channel_mentions(space TEXT NOT NULL,message INTEGER NOT NULL,recipient TEXT NOT NULL,arrival INTEGER NOT NULL,reason TEXT NOT NULL,seen INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(space,message,recipient));
    CREATE INDEX IF NOT EXISTS board_channel_mentions_recipient ON board_channel_mentions(space,recipient,arrival DESC);
    CREATE TABLE IF NOT EXISTS board_channel_mention_progress(space TEXT PRIMARY KEY,position INTEGER NOT NULL);`);
  }

  // A native post or edit carries only the opaque reference. Failed writes cannot publish this private set.
  capture(space: string, path: string, targets: Map<string, string>) {
    if (!targets.size) return undefined;
    const contents = JSON.stringify([...targets].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    const hash = digest(contents);
    return this.store.db
      .query<{ ref: string }, string[]>(
        `INSERT INTO board_channel_mention_sets(space,ref,path,digest,targets) VALUES(?,?,?,?,?)
      ON CONFLICT(space,path,digest) DO UPDATE SET digest=excluded.digest RETURNING ref`
      )
      .get(space, randomUUID(), path, hash, contents)!.ref;
  }
  private apply(space: string, row: Change) {
    if (row.kind !== 'message.posted' && row.kind !== 'message.edited' && row.kind !== 'message.deleted') return;
    const message = row.kind === 'message.posted' ? row.idx : row.message!;
    if (row.kind === 'message.posted' && !row.ref) return;
    const previous = this.store.db
      .query<
        { bodyHash: string },
        [string, number]
      >('SELECT bodyHash FROM board_channel_mention_messages WHERE space=? AND message=?')
      .get(space, message);
    if (!previous && !row.ref) return;
    const bodyHash = row.text === null ? null : digest(row.text);
    if (row.kind === 'message.edited' && previous?.bodyHash === bodyHash) return;
    if (!row.ref) {
      this.store.db.query('DELETE FROM board_channel_mentions WHERE space=? AND message=?').run(space, message);
      this.store.db.query('DELETE FROM board_channel_mention_messages WHERE space=? AND message=?').run(space, message);
      return;
    }
    const snapshot = this.store.db
      .query<
        { path: string; targets: string },
        string[]
      >('SELECT path,targets FROM board_channel_mention_sets WHERE space=? AND ref=?')
      .get(space, row.ref);
    if (!snapshot) throw Error('The named Board mention snapshot is missing. Restore its matching registry.');
    this.store.db
      .query(
        `INSERT INTO board_channel_mention_messages(space,message,path,version,bodyHash,excerpt) VALUES(?,?,?,?,?,?)
      ON CONFLICT(space,message) DO UPDATE SET version=excluded.version,bodyHash=excluded.bodyHash,excerpt=excluded.excerpt`
      )
      .run(space, message, snapshot.path, row.idx, bodyHash!, Array.from(row.text!).slice(0, 160).join(''));
    this.store.db
      .query(
        `DELETE FROM board_channel_mentions WHERE space=? AND message=? AND recipient NOT IN
      (SELECT json_extract(value,'$[0]') FROM json_each(?))`
      )
      .run(space, message, snapshot.targets);
    this.store.db
      .query(
        `INSERT INTO board_channel_mentions(space,message,recipient,arrival,reason)
      SELECT ?,?,json_extract(value,'$[0]'),?,json_extract(value,'$[1]') FROM json_each(?) WHERE true
      ON CONFLICT(space,message,recipient) DO UPDATE SET reason=excluded.reason`
      )
      .run(space, message, row.idx, snapshot.targets);
  }
  // Commit receipts and the cursor together. Unchanged recipients keep their original arrival and read state.
  async sync(space: string, dir: string) {
    const db = new Database(join(dir, 'local.db'), { readonly: true });
    try {
      const cursor = this.store.db.query<{ position: number }, [string]>(
        'SELECT position FROM board_channel_mention_progress WHERE space=?'
      );
      let position = cursor.get(space)?.position ?? -1;
      const head =
        db
          .query<{ idx: number | null }, [string]>('SELECT max(idx) AS idx FROM a2_events WHERE session_id=?')
          .get(taskLog)?.idx ?? -1;
      if (position > head)
        throw Error('The named Board event log is older than its mention registry. Restore the matching backup.');
      const page = db.query<Change, [string, number, number]>(`SELECT idx,event_type AS kind,
        CASE WHEN event_type IN ('message.edited','message.deleted') THEN json_extract(payload,'$.id') END AS message,
        CASE WHEN event_type IN ('message.posted','message.edited') THEN json_extract(payload,'$.mentionAudience') END AS ref,
        CASE WHEN event_type='message.edited' OR (event_type='message.posted' AND json_type(payload,'$.mentionAudience')='text') THEN json_extract(payload,'$.text') END AS text
        FROM a2_events WHERE session_id=? AND idx>? AND idx<=? ORDER BY idx LIMIT 512`);
      while (position < head) {
        const rows = page.all(taskLog, position, head);
        if (!rows.length) throw Error('The named Board event log changed while reading mentions.');
        this.store.db
          .transaction(() => {
            const committed = cursor.get(space)?.position ?? -1;
            for (const row of rows) if (row.idx > committed) this.apply(space, row);
            position = Math.max(rows.at(-1)!.idx, committed);
            this.store.db
              .query(
                'INSERT INTO board_channel_mention_progress(space,position) VALUES(?,?) ON CONFLICT(space) DO UPDATE SET position=excluded.position'
              )
              .run(space, position);
          })
          .immediate();
        if (position < head) await Bun.sleep(0);
      }
    } finally {
      db.close();
    }
  }
  page(space: string, who: string, channel: string | undefined, before: number) {
    return this.store.db
      .query<Notice, [string, string, number, ...string[]]>(
        `SELECT n.message,n.reason,n.seen,n.arrival,m.path,m.version,m.excerpt
      FROM board_channel_mentions n JOIN board_channel_mention_messages m ON m.space=n.space AND m.message=n.message
      WHERE n.space=? AND n.recipient=? AND n.arrival<? ${channel ? 'AND m.path=?' : ''} ORDER BY n.arrival DESC LIMIT 16`
      )
      .all(space, who, before, ...(channel ? [channel] : []));
  }
  read(space: string, who: string, path: string, message: number, version: number) {
    return (
      this.store.db
        .query(
          `UPDATE board_channel_mentions SET seen=1 WHERE space=? AND recipient=? AND message=?
      AND EXISTS(SELECT 1 FROM board_channel_mention_messages WHERE space=? AND message=? AND path=? AND version=?)`
        )
        .run(space, who, message, space, message, path, version).changes === 1
    );
  }
}
