import { sha256Hex } from './digest.js';
import { replayChannelLog } from './board-channel-log.js';
import { randomUUID } from 'node:crypto';
import type { Store } from './store.js';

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

function changedMessage(row: Change): number | undefined {
  if (row.kind === 'message.posted') return row.ref ? row.idx : undefined;
  if (row.kind === 'message.edited' || row.kind === 'message.deleted') return row.message ?? undefined;
  return undefined;
}

export class ChannelMentions {
  constructor(private readonly store: Store) {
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

  // A native post or edit carries only the opaque reference. The set stays in this registry until a committed event names it.
  capture(space: string, path: string, targets: Map<string, string>) {
    if (!targets.size) return undefined;
    const contents = JSON.stringify(Array.from(targets).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    const hash = sha256Hex(contents);
    const saved = this.store.db
      .query<{ ref: string }, string[]>(
        `INSERT INTO board_channel_mention_sets(space,ref,path,digest,targets) VALUES(?,?,?,?,?)
      ON CONFLICT(space,path,digest) DO UPDATE SET digest=excluded.digest RETURNING ref`
      )
      .get(space, randomUUID(), path, hash, contents);
    if (!saved) throw new Error('The named Board mention set was not saved.');
    return saved.ref;
  }
  private apply(space: string, row: Change) {
    const message = changedMessage(row);
    if (message === undefined) return;
    const previous = this.store.db
      .query<
        { bodyHash: string },
        [string, number]
      >('SELECT bodyHash FROM board_channel_mention_messages WHERE space=? AND message=?')
      .get(space, message);
    if (!previous && !row.ref) return;
    const bodyHash = row.text === null ? null : sha256Hex(row.text);
    if (row.kind === 'message.edited' && previous?.bodyHash === bodyHash) return;
    if (!row.ref) {
      this.store.db.query('DELETE FROM board_channel_mentions WHERE space=? AND message=?').run(space, message);
      this.store.db.query('DELETE FROM board_channel_mention_messages WHERE space=? AND message=?').run(space, message);
      return;
    }
    this.record(space, message, row, row.ref);
  }
  private record(space: string, message: number, { idx, text }: Change, ref: string) {
    const snapshot = this.store.db
      .query<
        { path: string; targets: string },
        string[]
      >('SELECT path,targets FROM board_channel_mention_sets WHERE space=? AND ref=?')
      .get(space, ref);
    if (!snapshot) throw new Error('The named Board mention snapshot is missing. Restore its matching registry.');
    if (text === null) throw new Error('The named Board mention event has no message text.');
    this.store.db
      .query(
        `INSERT INTO board_channel_mention_messages(space,message,path,version,bodyHash,excerpt) VALUES(?,?,?,?,?,?)
      ON CONFLICT(space,message) DO UPDATE SET version=excluded.version,bodyHash=excluded.bodyHash,excerpt=excluded.excerpt`
      )
      .run(space, message, snapshot.path, idx, sha256Hex(text), Array.from(text).slice(0, 160).join(''));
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
      .run(space, message, idx, snapshot.targets);
  }
  // Commit receipts and the cursor together. Unchanged recipients keep their original arrival and read state.
  async sync(space: string, dir: string) {
    await replayChannelLog<Change>(this.store.db, { space, dir, index: 'mentions', columns: `
      event_type AS kind,
      CASE WHEN event_type IN ('message.edited','message.deleted') THEN json_extract(payload,'$.id') END AS message,
      CASE WHEN event_type IN ('message.posted','message.edited') THEN json_extract(payload,'$.mentionAudience') END AS ref,
      CASE WHEN event_type='message.edited' OR (event_type='message.posted' AND json_type(payload,'$.mentionAudience')='text') THEN json_extract(payload,'$.text') END AS text`,
      apply: row => this.apply(space, row) });
  }
  page(space: string, who: string, { channel, before, limit = 16 }: { channel?: string; before: number; limit?: number }) {
    return this.store.db
      .query<Notice, Array<string | number>>(
        `SELECT n.message,n.reason,n.seen,n.arrival,m.path,m.version,m.excerpt
      FROM board_channel_mentions n JOIN board_channel_mention_messages m ON m.space=n.space AND m.message=n.message
      WHERE n.space=? AND n.recipient=? AND n.arrival<? ${channel ? 'AND m.path=?' : ''} ORDER BY n.arrival DESC LIMIT ?`
      )
      .all(space, who, before, ...(channel ? [channel] : []), limit);
  }
  read(space: string, who: string, { path, message, version }: { path: string; message: number; version: number }) {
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
