import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import type { Store } from './store.js';
import { principalPrefix } from './board-authority.js';
import { taskLog } from './board-task-stage.js';

type Origin = { principal: string; created: number };
export type ChannelMember = { actor: string; joined: number; addedBy: string; addedAt: number; version: number };
type NativeEvent = { idx: number; path: string | null; principal: string | null; created: number };

export class ChannelMembers {
  constructor(private store: Store) {
    store.db.exec(`CREATE TABLE IF NOT EXISTS board_channel_origins(space TEXT NOT NULL,path TEXT NOT NULL,
        principal TEXT NOT NULL,created INTEGER NOT NULL,PRIMARY KEY(space,path));
      CREATE TABLE IF NOT EXISTS board_channel_members(space TEXT NOT NULL,path TEXT NOT NULL,actor TEXT NOT NULL,
        joined INTEGER NOT NULL, addedBy TEXT NOT NULL,addedAt INTEGER NOT NULL,version INTEGER NOT NULL,PRIMARY KEY(space,path,actor));
      CREATE INDEX IF NOT EXISTS board_channel_joined ON board_channel_members(space,path,actor) WHERE joined=1;
      CREATE TABLE IF NOT EXISTS board_channel_member_cursors(space TEXT PRIMARY KEY,position INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS board_channel_member_requests(space TEXT NOT NULL,actor TEXT NOT NULL,request TEXT NOT NULL,
        operation TEXT NOT NULL,PRIMARY KEY(space,actor,request));`);
  }
  origin(space: string, path: string) {
    return this.store.db
      .query<Origin, [string, string]>('SELECT principal,created FROM board_channel_origins WHERE space=? AND path=?')
      .get(space, path);
  }
  // Checkpoint original creations and accepted posts together. A retry of a post adds no native event.
  // Stop at the captured head so a busy Board cannot indefinitely delay an interaction.
  async sync(space: string, dir: string, throughOrigin?: string) {
    if (throughOrigin && this.origin(space, throughOrigin)) return;
    const db = new Database(join(dir, 'local.db'), { readonly: true });
    try {
      const head =
        db
          .query<{ idx: number | null }, [string]>('SELECT max(idx) AS idx FROM a2_events WHERE session_id=?')
          .get(taskLog)?.idx ?? -1;
      let position =
        this.store.db
          .query<{ position: number }, [string]>('SELECT position FROM board_channel_member_cursors WHERE space=?')
          .get(space)?.position ?? -1;
      const page = db.query<NativeEvent, [string, number, number]>(`SELECT idx,
        CASE WHEN event_type IN ('channel.created','message.posted') THEN json_extract(payload,'$.channel') END AS path,
        CASE WHEN event_type IN ('channel.created','message.posted') THEN json_extract(payload,'$.by.principal') END AS principal,created_at AS created
        FROM a2_events WHERE session_id=? AND idx>? AND idx<=? ORDER BY idx LIMIT 512`);
      const origin = this.store.db.query(
        'INSERT OR IGNORE INTO board_channel_origins(space,path,principal,created) VALUES(?,?,?,?)'
      );
      const enroll = this.store.db
        .query(`INSERT INTO board_channel_members(space,path,actor,joined,addedBy,addedAt,version) VALUES(?,?,?,1,?,?,1)
        ON CONFLICT(space,path,actor) DO UPDATE SET joined=1,addedBy=excluded.addedBy,addedAt=excluded.addedAt,version=version+1 WHERE joined=0`);
      const advance = this.store.db.query(
        'INSERT INTO board_channel_member_cursors(space,position) VALUES(?,?) ON CONFLICT(space) DO UPDATE SET position=excluded.position'
      );
      while (position < head) {
        const rows = page.all(taskLog, position, head);
        if (!rows.length) throw Error('The Board log changed during channel membership recovery.');
        this.store.db
          .transaction(() => {
            // A second reader can catch up while this reader yields between pages.
            const committed =
              this.store.db
                .query<
                  { position: number },
                  [string]
                >('SELECT position FROM board_channel_member_cursors WHERE space=?')
                .get(space)?.position ?? -1;
            for (const row of rows) {
              if (row.idx <= committed || !row.path) continue;
              origin.run(space, row.path, row.principal ?? '', row.created);
              if (!row.principal?.startsWith(principalPrefix)) continue;
              const actor = Buffer.from(row.principal.slice(principalPrefix.length), 'base64url').toString();
              if (/^(discord:\d{15,20}|agent:[a-f\d-]{36})$/.test(actor))
                enroll.run(space, row.path, actor, actor, row.created);
            }
            position = Math.max(committed, rows.at(-1)!.idx);
            advance.run(space, position);
          })
          .immediate();
        if (throughOrigin && this.origin(space, throughOrigin)) return;
        if (position < head) await Bun.sleep(0);
      }
    } finally {
      db.close();
    }
  }
  get(space: string, path: string, actor: string) {
    return this.store.db
      .query<
        ChannelMember,
        string[]
      >('SELECT actor,joined,addedBy,addedAt,version FROM board_channel_members WHERE space=? AND path=? AND actor=?')
      .get(space, path, actor);
  }
  page(space: string, path: string, after: string) {
    return this.store.db
      .query<
        ChannelMember,
        string[]
      >('SELECT actor,joined,addedBy,addedAt,version FROM board_channel_members WHERE space=? AND path=? AND joined=1 AND actor>? ORDER BY actor LIMIT 16')
      .all(space, path, after);
  }
  change(
    space: string,
    path: string,
    by: string,
    target: string,
    join: boolean,
    expected: number,
    request: string,
    checkNew: () => void
  ) {
    if (!Number.isSafeInteger(expected) || expected < 0) throw Error('Use the current membership revision.');
    const operation = JSON.stringify([path, target, join, expected]);
    return this.store.db
      .transaction(() => {
        const receipt = this.store.db
          .query<
            { operation: string },
            string[]
          >('SELECT operation FROM board_channel_member_requests WHERE space=? AND actor=? AND request=?')
          .get(space, by, request);
        const current = this.get(space, path, target);
        if (receipt) {
          if (receipt.operation !== operation) throw Error('This request was used for a different membership change.');
          return current!;
        }
        checkNew();
        if ((current?.version ?? 0) !== expected || !!current?.joined === join)
          throw Error('Membership changed. Open Members again.');
        const now = Date.now();
        if (join)
          this.store.db
            .query(
              `INSERT INTO board_channel_members(space,path,actor,joined,addedBy,addedAt,version) VALUES(?,?,?,1,?,?,?)
        ON CONFLICT(space,path,actor) DO UPDATE SET joined=1,addedBy=excluded.addedBy,addedAt=excluded.addedAt,version=excluded.version`
            )
            .run(space, path, target, by, now, expected + 1);
        else
          this.store.db
            .query('UPDATE board_channel_members SET joined=0,version=version+1 WHERE space=? AND path=? AND actor=?')
            .run(space, path, target);
        this.store.db
          .query('INSERT INTO board_channel_member_requests(space,actor,request,operation) VALUES(?,?,?,?)')
          .run(space, by, request, operation);
        return this.get(space, path, target)!;
      })
      .immediate();
  }
}
