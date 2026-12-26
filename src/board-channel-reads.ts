import { cursorPage } from './pagination.js';
import { channelLogHead, openChannelLog, replayChannelLog } from './board-channel-log.js';
import { boardPrincipal } from './board-authority.js';
import type { Store } from './store.js';

export type ReadScope =
  | { paths: string[]; path?: never; root?: never }
  | { paths: [string]; path: string; root?: number };
export type ReadCapture = ReadScope & { kind: 'channelReads'; head: number };
type Change = { idx: number } & (
  | { kind: 'message.posted'; path: string; root: number | null; principal: string }
  | { kind: 'message.deleted'; target: number }
);

// Read positions use only the native message log. Imported archives have a separate ID space.
export class ChannelReads {
  constructor(private readonly store: Store) {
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
    using log = openChannelLog(dir);
    this.store.db.query('INSERT OR IGNORE INTO board_read_enrollment VALUES(?,?,?)').run(space, actor, channelLogHead(log));
  }
  async sync(space: string, dir: string) {
    const add = this.store.db.query('INSERT INTO board_read_messages VALUES(?,?,?,?,?) ON CONFLICT(space,id) DO NOTHING');
    const del = this.store.db.query('DELETE FROM board_read_messages WHERE space=? AND id=?');
    return replayChannelLog<Change>(this.store.db, { space, dir, index: 'reads', columns: `
      event_type AS kind, json_extract(payload,'$.channel') path, json_extract(payload,'$.re') root,
      json_extract(payload,'$.by.principal') principal, json_extract(payload,'$.id') target`, apply: row => {
      if (row.kind === 'message.deleted') del.run(space, row.target);
      else add.run(space, row.path, row.idx, row.root, row.principal);
    } });
  }
  threadCounts(space: string, path: string, root: string) {
    return this.store.db
      .query<
        { replies: number; participants: number },
        [string, string, number]
      >('SELECT count(root) replies,count(DISTINCT principal) participants FROM board_read_messages WHERE space=? AND path=? AND coalesce(root,id)=?')
      .get(space, path, Number(root)) ?? { replies: 0, participants: 0 };
  }
  subscription(space: string, actor: string, root: number) {
    const row = this.store.db
      .query<{ follow: number | null; automatic: number }, [string, string, number, string, string, number]>(
        `SELECT (SELECT follow FROM board_read_threads WHERE space=? AND actor=? AND root=?) follow,
        EXISTS(SELECT 1 FROM board_read_messages WHERE space=? AND principal=? AND coalesce(root,id)=?) automatic`
      )
      .get(space, actor, root, space, boardPrincipal(actor), root) ?? { follow: null, automatic: 0 };
    return {
      following: !!(row.follow ?? row.automatic),
      mode: row.follow === null ? 'auto' : row.follow ? 'follow' : 'mute'
    };
  }
  follow(space: string, actor: string, { root, follow, head }: { root: number; follow: boolean; head: number }) {
    const current = this.subscription(space, actor, root);
    if (current.mode !== (follow ? 'follow' : 'mute'))
      {this.store.db
        .query(
          `INSERT INTO board_read_threads(space,actor,root,follow,start) VALUES(?,?,?,?,?)
        ON CONFLICT(space,actor,root) DO UPDATE SET follow=excluded.follow,start=excluded.start`
        )
        .run(space, actor, root, Number(follow), follow && current.following ? -1 : head);}
    return this.subscription(space, actor, root);
  }
  private groups(space: string, actor: string, capture: ReadCapture) {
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
      .iterate(JSON.stringify(capture.paths), space, actor, boardPrincipal(actor), capture.root ?? null);
  }
  counts(space: string, actor: string, capture: ReadCapture) {
    return Array.from(this.groups(space, actor, capture));
  }
  unread(space: string, actor: string, capture: ReadCapture, after?: string) {
    const totals = { unread: 0, forMe: 0, threads: 0 };
    const items = [];
    for (const { path, root, unread, forMe, threads, first } of this.groups(space, actor, capture)) {
      totals.unread += unread;
      totals.forMe += forMe;
      totals.threads += threads;
      if (items.length > 12 || (capture.path && root === null)) continue;
      const key = capture.path ? String(root) : path;
      if (after && (capture.path ? Number(key) <= Number(after) : key <= after)) continue;
      items.push({ key, unread, forMe, threads, first: String(first) });
    }
    return { ...totals, ...cursorPage(items, 12, item => item.key) };
  }
  mark(space: string, actor: string, capture: ReadCapture, visible: Set<string>) {
    if (capture.path && !visible.has(capture.path)) throw new Error('This Board or channel is unavailable.');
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
