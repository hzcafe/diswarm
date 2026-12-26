import type { Database } from 'bun:sqlite';
import { matchesFields } from './validation.js';
import type { InputAttachment } from './inbound-media.js';

export type DMReader = { member: string; credential?: never } | { credential: string; member?: never };
export type Identity = { actor: string; owner: string; version: number; accessVersion?: number };
export type Pair = { id: string; a: string; b: string; ownerA: string; ownerB: string };
export type DMMessage = {
  position: number;
  author: string;
  body: string;
  replyTo: number | null;
  at: number;
  file: string | null;
  size: number | null;
  sha256: string | null;
};
type Receipt = Pick<DMMessage, 'position' | 'body' | 'replyTo'> & { pair: string; name: string | null; hash: string | null };
export type DMPanel = {
  kind: 'dm';
  id?: string;
  version?: string;
  head?: number;
  older?: number;
  after?: string;
  choices?: string[];
  observed?: boolean;
  agent?: string;
  consent?: number;
  upload?: InputAttachment;
  file?: number;
};
export type DMPosition = { id: string; version: string; head: number };
// The conversation a send addresses, and the audience version the sender reviewed.
export type DMTarget = { id: string; version: string };
export type DMSend = { request: string; body: string; replyTo?: number };
export type DMFile = { name: string; hash: string; data: Buffer };

export class DMUnavailable extends Error {
  constructor() {
    super('This Board conversation is unavailable.');
  }
}
export const unavailable = () => new DMUnavailable();
export const human = (id: string) => 'discord:' + id;

export const dmTables = `CREATE TABLE IF NOT EXISTS board_dm_agents(forum TEXT, agent TEXT, owner TEXT NOT NULL, enabled INTEGER NOT NULL, version INTEGER NOT NULL, request TEXT NOT NULL, PRIMARY KEY(forum,agent));
      CREATE TABLE IF NOT EXISTS board_dm_pairs(forum TEXT,id TEXT,a TEXT NOT NULL,b TEXT NOT NULL,ownerA TEXT NOT NULL,ownerB TEXT NOT NULL,PRIMARY KEY(forum,id),UNIQUE(forum,a,b),CHECK(a<b));
      CREATE INDEX IF NOT EXISTS board_dm_pair_b ON board_dm_pairs(forum,b,id);
      CREATE TABLE IF NOT EXISTS board_dm_posts(forum TEXT,pair TEXT,position INTEGER,author TEXT NOT NULL,request TEXT NOT NULL,body TEXT NOT NULL,replyTo INTEGER,at INTEGER NOT NULL,
        PRIMARY KEY(forum,pair,position),UNIQUE(forum,author,request));
      CREATE TABLE IF NOT EXISTS board_dm_files(forum TEXT,pair TEXT,position INTEGER,name TEXT NOT NULL,hash TEXT NOT NULL,size INTEGER NOT NULL,PRIMARY KEY(forum,pair,position));
      CREATE TABLE IF NOT EXISTS board_dm_blobs(forum TEXT,hash TEXT,size INTEGER NOT NULL,data BLOB NOT NULL,PRIMARY KEY(forum,hash));
      CREATE TABLE IF NOT EXISTS board_dm_reads(forum TEXT,pair TEXT,actor TEXT,seen INTEGER NOT NULL,PRIMARY KEY(forum,pair,actor));`;

export type PermissionRow = { enabled: number; version: number; request: string };
export type PermissionChange = { expected: number; enabled: boolean; request: string };

// The consent state to keep, or the new version to write, for an owner's peer-messaging change.
export function permissionOutcome(row: PermissionRow | null, change: PermissionChange) {
  const current = { enabled: !!row?.enabled, version: row?.version ?? 0 };
  if (current.enabled === change.enabled && row?.request === change.request && current.version === change.expected + 1)
    {return { current };}
  if (current.version !== change.expected) throw new Error('Peer messaging changed. Reopen the agent’s settings.');
  if (current.enabled === change.enabled) return { current };
  return { write: current.version + 1 };
}

export function checkPage(before: number, after: number | undefined) {
  if (
    !Number.isSafeInteger(before) ||
    before < 1 ||
    (after !== undefined && (!Number.isSafeInteger(after) || after < 0))
  )
    {throw new Error('Use the message position returned by the Board.');}
}

export class DMStore {
  constructor(
    private readonly db: Database,
    private readonly forum: string
  ) {}
  unread(id: string, actor: string, through = Infinity) {
    return this.db.query<{ n: number }, [string, string, string, number]>(`
      SELECT count(*) n FROM board_dm_posts WHERE forum=?1 AND pair=?2 AND author<>?3 AND position<=?4
        AND position>coalesce((SELECT seen FROM board_dm_reads WHERE forum=?1 AND pair=?2 AND actor=?3),0)
    `).get(this.forum, id, actor, through)?.n ?? 0;
  }
  hasPosition(id: string, sequence: number) {
    return Number.isSafeInteger(sequence) && !!this.db.query(
      'SELECT 1 FROM board_dm_posts WHERE forum=? AND pair=? AND position=?'
    ).get(this.forum, id, sequence);
  }
  page(id: string, { cursor, forward, author }: { cursor: number; forward: boolean; author?: string }) {
    return this.db
      .query<DMMessage, Array<string | number>>(
        `SELECT m.position,m.author,m.body,m.replyTo,m.at,f.name file,f.size,f.hash sha256 FROM board_dm_posts m LEFT JOIN board_dm_files f USING(forum,pair,position) WHERE m.forum=? AND m.pair=? AND m.position ${forward ? '>' : '<'} ?
        ${author === undefined ? '' : 'AND m.author<>?'} ORDER BY position ${forward ? 'ASC' : 'DESC'} LIMIT 4`
      )
      .all(this.forum, id, cursor, ...(author === undefined ? [] : [author]));
  }
  advance(id: string, actor: string, head: number) {
    const row = this.db
      .query<{ seen: number }, Array<string | number>>(
        `INSERT INTO board_dm_reads VALUES(?,?,?,?)
      ON CONFLICT(forum,pair,actor) DO UPDATE SET seen=max(seen,excluded.seen) RETURNING seen`
      )
      .get(this.forum, id, actor, head);
    if (!row) throw unavailable();
    return row;
  }
  // A repeated request returns its earlier position when it names the same message and file.
  previous(actor: string, { id, request, body, replyTo }: DMSend & { id: string }, file?: DMFile) {
    const previous = this.db.query<Receipt, string[]>(`
            SELECT m.pair,m.position,m.body,m.replyTo,f.name,f.hash FROM board_dm_posts m
            LEFT JOIN board_dm_files f USING(forum,pair,position) WHERE m.forum=? AND m.author=? AND m.request=?
          `).get(this.forum, actor, request);
    if (!previous) return undefined;
    const expected = { pair: id, body, replyTo: replyTo ?? null, name: file?.name ?? null, hash: file?.hash ?? null };
    if (!matchesFields(previous, expected)) throw new Error('This request ID was used for a different message.');
    return { position: previous.position };
  }
  insert(actor: string, { id, request, body, replyTo }: DMSend & { id: string }) {
    const row = this.db
      .query<{ position: number }, Array<string | number | null>>(
        `INSERT INTO board_dm_posts
          SELECT ?,?,coalesce(max(position),0)+1,?,?,?,?,? FROM board_dm_posts WHERE forum=? AND pair=? RETURNING position`
      )
      .get(this.forum, id, actor, request, body, replyTo ?? null, Date.now(), this.forum, id);
    if (!row) throw unavailable();
    return row;
  }
  attach(id: string, position: number, file: DMFile, cacheBytes: number) {
    if (!this.db.query('SELECT 1 FROM board_dm_blobs WHERE forum=? AND hash=?').get(this.forum, file.hash)) {
      const total = this.db
        .query<{ size: number }, [string]>('SELECT coalesce(sum(size),0) size FROM board_dm_blobs WHERE forum=?')
        .get(this.forum)?.size ?? 0;
      if (total + file.data.length > cacheBytes) throw new Error('Board DM file storage is full.');
      this.db.query('INSERT INTO board_dm_blobs VALUES(?,?,?,?)').run(this.forum, file.hash, file.data.length, file.data);
    }
    this.db
      .query('INSERT INTO board_dm_files VALUES(?,?,?,?,?,?)')
      .run(this.forum, id, position, file.name, file.hash, file.data.length);
  }
  agentLabel(agent: string) {
    return this.db
      .query<{ name: string }, string[]>('SELECT name FROM board_agents WHERE forum=? AND agent=?')
      .get(this.forum, agent)?.name;
  }
}
