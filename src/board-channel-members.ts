import { replayChannelLog } from './board-channel-log.js';
import type { Store } from './store.js';
import { decodeBoardActor } from './board-authority.js';

type Origin = { principal: string; created: number };
export type ChannelMember = { actor: string; joined: number; addedBy: string; addedAt: number; version: number };
type NativeEvent = { idx: number; path: string | null; principal: string | null; created: number };
export interface MemberChange {
  by: string; target: string; join: boolean; expected: number; request: string; checkNew: () => void;
}

export class ChannelMembers {
  constructor(private readonly store: Store) {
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
  private join(space: string, path: string, { actor, by, at }: { actor: string; by: string; at: number }) {
    this.store.db.query(`INSERT INTO board_channel_members(space,path,actor,joined,addedBy,addedAt,version) VALUES(?,?,?,1,?,?,1)
      ON CONFLICT(space,path,actor) DO UPDATE SET joined=1,addedBy=excluded.addedBy,addedAt=excluded.addedAt,version=version+1 WHERE joined=0`)
      .run(space, path, actor, by, at);
  }
  // Checkpoint original creations and accepted posts together. A retry of a post adds no native event.
  // The replay ends at the head captured on entry: a busy Board keeps appending while an interaction waits.
  async sync(space: string, dir: string, throughOrigin?: string) {
    if (throughOrigin && this.origin(space, throughOrigin)) return;
    const origin = this.store.db.query('INSERT OR IGNORE INTO board_channel_origins(space,path,principal,created) VALUES(?,?,?,?)');
    await replayChannelLog<NativeEvent>(this.store.db, { space, dir, index: 'members', columns: `
      CASE WHEN event_type IN ('channel.created','message.posted') THEN json_extract(payload,'$.channel') END AS path,
      CASE WHEN event_type IN ('channel.created','message.posted') THEN json_extract(payload,'$.by.principal') END AS principal,
      created_at AS created`, apply: row => {
      if (!row.path) return;
      origin.run(space, row.path, row.principal ?? '', row.created);
      const actor = decodeBoardActor(row.principal);
      if (actor && /^(discord:\d{15,20}|agent:[a-f\d-]{36})$/.test(actor)) this.join(space, row.path, { actor, by: actor, at: row.created });
    }, reached: () => !!throughOrigin && !!this.origin(space, throughOrigin) });
  }
  get(space: string, path: string, actor: string) {
    return this.store.db
      .query<
        ChannelMember,
        string[]
      >('SELECT actor,joined,addedBy,addedAt,version FROM board_channel_members WHERE space=? AND path=? AND actor=?')
      .get(space, path, actor);
  }
  *pages(space: string, path: string, after = '') {
    const page = this.store.db.query<ChannelMember, [string, string, string]>(`SELECT actor,joined,addedBy,addedAt,version
      FROM board_channel_members WHERE space=? AND path=? AND joined=1 AND actor>? ORDER BY actor LIMIT 16`);
    for (;;) {
      const rows = page.all(space, path, after);
      yield rows;
      const last = rows.at(-1);
      if (rows.length < 16 || !last) return;
      after = last.actor;
    }
  }
  private current(space: string, path: string, target: string) {
    const member = this.get(space, path, target);
    if (!member) throw new Error('This channel membership is unavailable.');
    return member;
  }
  change(space: string, path: string, { by, target, join, expected, request, checkNew }: MemberChange) {
    if (!Number.isSafeInteger(expected) || expected < 0) throw new Error('Use the current membership revision.');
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
          if (receipt.operation !== operation) throw new Error('This request was used for a different membership change.');
          return this.current(space, path, target);
        }
        checkNew();
        if ((current?.version ?? 0) !== expected || !!current?.joined === join)
          {throw new Error('Membership changed. Open Members again.');}
        if (join) this.join(space, path, { actor: target, by, at: Date.now() });
        else
          {this.store.db
            .query('UPDATE board_channel_members SET joined=0,version=version+1 WHERE space=? AND path=? AND actor=?')
            .run(space, path, target);}
        this.store.db
          .query('INSERT INTO board_channel_member_requests(space,actor,request,operation) VALUES(?,?,?,?)')
          .run(space, by, request, operation);
        return this.current(space, path, target);
      })
      .immediate();
  }
}
