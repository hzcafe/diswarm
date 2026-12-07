import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { boardPrincipal } from './board-authority.js';
import { taskLog } from './board-task-stage.js';
import type { Store } from './store.js';

export type ReadCapture = { kind: 'channelReads'; paths: string[]; head: number; path?: string; root?: number };
type Change = {
  id: number;
  deleted: number;
  path: string | null;
  root: number | null;
  principal: string | null;
  target: number | null;
};
const nativeHead = (db: Database) =>
  db.query<{ id: number }, [string]>('SELECT coalesce(max(idx),-1) id FROM a2_events WHERE session_id=?').get(taskLog)!
    .id;

// Read positions use only the native message log. Imported archives have a separate ID space.
export class ChannelReads {
  constructor(private store: Store) {
    store.db
      .exec(`CREATE TABLE IF NOT EXISTS board_read_messages(space TEXT NOT NULL,path TEXT NOT NULL,id INTEGER NOT NULL,root INTEGER,principal TEXT NOT NULL,PRIMARY KEY(space,id));
      CREATE INDEX IF NOT EXISTS board_read_channel ON board_read_messages(space,path,id);
      CREATE INDEX IF NOT EXISTS board_read_thread_people ON board_read_messages(space,path,coalesce(root,id),principal);
      CREATE INDEX IF NOT EXISTS board_read_participation ON board_read_messages(space,principal,root,id);
      CREATE TABLE IF NOT EXISTS board_read_projection(space TEXT PRIMARY KEY,head INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS board_read_enrollment(space TEXT,actor TEXT,head INTEGER NOT NULL,PRIMARY KEY(space,actor));
      CREATE INDEX IF NOT EXISTS board_read_enrollment_head ON board_read_enrollment(space,head);
      CREATE TABLE IF NOT EXISTS board_read_channels(space TEXT,actor TEXT,path TEXT,roots INTEGER NOT NULL,floor INTEGER NOT NULL,PRIMARY KEY(space,actor,path));
      CREATE TABLE IF NOT EXISTS board_read_threads(space TEXT,actor TEXT,root INTEGER,seen INTEGER NOT NULL DEFAULT -1,follow INTEGER,start INTEGER NOT NULL DEFAULT -1,PRIMARY KEY(space,actor,root));`);
  }
  enroll(space: string, actor: string, dir: string) {
    if (this.store.db.query('SELECT 1 FROM board_read_enrollment WHERE space=? AND actor=?').get(space, actor)) return;
    const db = new Database(join(dir, 'local.db'), { readonly: true });
    try {
      this.store.db
        .query('INSERT OR IGNORE INTO board_read_enrollment VALUES(?,?,?)')
        .run(space, actor, nativeHead(db));
    } finally {
      db.close();
    }
  }
  async sync(space: string, dir: string) {
    const db = new Database(join(dir, 'local.db'), { readonly: true });
    try {
      const head = nativeHead(db);
      let pos =
        this.store.db
          .query<{ head: number }, [string]>('SELECT head FROM board_read_projection WHERE space=?')
          .get(space)?.head ?? -1;
      const newerEnrollment = this.store.db
        .query('SELECT 1 FROM board_read_enrollment WHERE space=? AND head>? LIMIT 1')
        .get(space, head);
      if (pos > head || newerEnrollment)
        throw Error('The named Board event log is older than its read positions. Restore its matching backup.');
      const changes = db.query<Change, [string, number, number]>(`SELECT idx id, event_type='message.deleted' deleted,
        json_extract(payload,'$.channel') path,json_extract(payload,'$.re') root,json_extract(payload,'$.by.principal') principal,json_extract(payload,'$.id') target
        FROM a2_events WHERE session_id=? AND idx>? AND idx<=? AND event_type IN ('message.posted','message.deleted') ORDER BY idx LIMIT 512`);
      while (pos < head) {
        const rows = changes.all(taskLog, pos, head);
        const next = rows.length === 512 ? rows.at(-1)!.id : head;
        this.store.db
          .transaction(() => {
            const add = this.store.db.query(
              'INSERT INTO board_read_messages VALUES(?,?,?,?,?) ON CONFLICT(space,id) DO NOTHING'
            );
            const del = this.store.db.query('DELETE FROM board_read_messages WHERE space=? AND id=?');
            for (const r of rows) {
              if (r.deleted) del.run(space, r.target!);
              else add.run(space, r.path!, r.id, r.root, r.principal!);
            }
            this.store.db
              .query(
                'INSERT INTO board_read_projection VALUES(?,?) ON CONFLICT(space) DO UPDATE SET head=max(head,excluded.head)'
              )
              .run(space, next);
          })
          .immediate();
        pos = next;
        if (pos < head) await Bun.sleep(0);
      }
      return head;
    } finally {
      db.close();
    }
  }
  threadCounts(space: string, path: string, root: string) {
    return this.store.db
      .query<
        { replies: number; participants: number },
        [string, string, number]
      >('SELECT count(root) replies,count(DISTINCT principal) participants FROM board_read_messages WHERE space=? AND path=? AND coalesce(root,id)=?')
      .get(space, path, Number(root))!;
  }
  subscription(space: string, actor: string, root: number) {
    const row = this.store.db
      .query<{ follow: number | null; automatic: number }, [string, string, number, string, string, number]>(
        `SELECT (SELECT follow FROM board_read_threads WHERE space=? AND actor=? AND root=?) follow,
        EXISTS(SELECT 1 FROM board_read_messages WHERE space=? AND principal=? AND coalesce(root,id)=?) automatic`
      )
      .get(space, actor, root, space, boardPrincipal(actor), root)!;
    return {
      following: !!(row.follow ?? row.automatic),
      mode: row.follow === null ? 'auto' : row.follow ? 'follow' : 'mute'
    };
  }
  follow(space: string, actor: string, root: number, follow: boolean, head: number) {
    const current = this.subscription(space, actor, root);
    if (current.mode !== (follow ? 'follow' : 'mute'))
      this.store.db
        .query(
          `INSERT INTO board_read_threads(space,actor,root,follow,start) VALUES(?,?,?,?,?)
        ON CONFLICT(space,actor,root) DO UPDATE SET follow=excluded.follow,start=excluded.start`
        )
        .run(space, actor, root, Number(follow), follow && current.following ? -1 : head);
    return this.subscription(space, actor, root);
  }
  counts(space: string, actor: string, capture: ReadCapture) {
    // A direct mention still reaches a muted thread. Group by root to count a reply once even
    // when both a mention and participation match. Authoring a reply implicitly follows its root.
    return this.store.db
      .query<
        { path: string; root: number | null; unread: number; forMe: number; threads: number; first: number },
        [string, string, string, string, number | null]
      >(
        `WITH selected(path) AS (SELECT value FROM json_each(?1)),
      participated(root) AS MATERIALIZED (SELECT DISTINCT coalesce(root,id) FROM board_read_messages WHERE space=?2 AND principal=?4),
      eligible AS (
        SELECT m.path,m.root,m.id, m.root IS NULL AS unread,
          (n.message IS NOT NULL OR (m.root IS NOT NULL AND CASE WHEN t.follow IS NULL THEN m.root IN (SELECT root FROM participated) ELSE t.follow=1 AND m.id>t.start END)) AS forMe
        FROM selected s CROSS JOIN board_read_messages m ON m.space=?2 AND m.path=s.path
        JOIN board_read_enrollment e ON e.space=m.space AND e.actor=?3
        LEFT JOIN board_read_channels c ON c.space=m.space AND c.actor=?3 AND c.path=m.path
        LEFT JOIN board_read_threads t ON t.space=m.space AND t.actor=?3 AND t.root=m.root
        LEFT JOIN board_channel_mentions n ON n.space=m.space AND n.recipient=?3 AND n.message=m.id
        WHERE m.principal<>?4 AND m.id>e.head AND (?5 IS NULL OR m.root=?5)
          AND ((m.root IS NULL AND m.id>coalesce(c.roots,-1)) OR
               (m.root IS NOT NULL AND m.id>max(coalesce(c.floor,-1),coalesce(t.seen,-1))
               AND EXISTS(SELECT 1 FROM board_read_messages r WHERE r.space=m.space AND r.id=m.root AND r.path=m.path AND r.root IS NULL))))
      SELECT path,${capture.path ? 'root' : 'NULL'} root,sum(unread) unread,sum(forMe) forMe,count(DISTINCT root) threads,min(id) first
      FROM eligible WHERE unread OR forMe GROUP BY path${capture.path ? ',root' : ''} ORDER BY path,root`
      )
      .all(JSON.stringify(capture.paths), space, actor, boardPrincipal(actor), capture.root ?? null);
  }
  mark(space: string, actor: string, capture: ReadCapture, visible: Set<string>) {
    if (capture.path && !visible.has(capture.path)) throw Error('This Board or channel is unavailable.');
    const paths = capture.paths.filter((path) => visible.has(path));
    this.store.db
      .transaction(() => {
        if (capture.root !== undefined) {
          this.store.db
            .query(
              `INSERT INTO board_read_threads(space,actor,root,seen) VALUES(?,?,?,?)
          ON CONFLICT(space,actor,root) DO UPDATE SET seen=max(seen,excluded.seen)`
            )
            .run(space, actor, capture.root, capture.head);
        } else {
          const upsert = this.store.db
            .query(`INSERT INTO board_read_channels VALUES(?,?,?,?,?) ON CONFLICT(space,actor,path)
          DO UPDATE SET roots=max(roots,excluded.roots),floor=max(floor,excluded.floor)`);
          for (const path of paths) upsert.run(space, actor, path, capture.head, capture.path ? -1 : capture.head);
        }
      })
      .immediate();
    return { channels: paths.length };
  }
}
