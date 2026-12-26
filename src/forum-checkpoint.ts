import { Database } from 'bun:sqlite';
import { closeSync, constants, fstatSync, openSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import type { ForumAgent } from './forum-agent.js';

const item = z.object({ post: z.string(), slot: z.string(), id: z.string(), version: z.string().nullable() });
const batch = z.object({ receipt: z.string(), items: z.array(item) });
type Mark = z.infer<typeof item>;
type Row = { owner: string; filter: string | null; generation: number; pending: string | null; lastAck: string | null };
export type Watch = { mode: 'follow' | 'mute' | 'auto'; after: string };
const schema = `
  CREATE TABLE position (
    id INTEGER PRIMARY KEY CHECK(id = 1), owner TEXT NOT NULL, filter TEXT,
    generation INTEGER NOT NULL DEFAULT 0, pending TEXT, lastAck TEXT
  );
  CREATE TABLE handled (post TEXT, slot TEXT, id TEXT NOT NULL, version TEXT NOT NULL, PRIMARY KEY(post, slot));
  CREATE TABLE watches (post TEXT PRIMARY KEY, mode TEXT NOT NULL, boundary TEXT NOT NULL);`;

function privateFile(path: string, create: boolean) {
  const flags = constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const fd = openSync(path, create ? flags | constants.O_CREAT : flags, 0o600);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) || stat.nlink !== 1)
      {throw new Error('Use a private activity file owned by your user (mode 0600).');}
    return stat.size === 0;
  } finally { closeSync(fd); }
}

function readPosition(db: Database) {
  const row = db.query<Row, []>('SELECT * FROM position WHERE id=1').get();
  if (!row) throw new Error('Invalid worker checkpoint.');
  return row;
}

export class ForumCheckpoint {
  private constructor(private readonly db: Database) {}

  static open(path: string, agent: ForumAgent, mode: { scope?: string } | 'ack' = {}) {
    const file = resolve(path);
    const fresh = privateFile(file, mode !== 'ack');
    const db = new Database(file, { readwrite: true, strict: true });
    try {
      const account = JSON.stringify(['diswarm-activity-v1', agent.guild, agent.forum, agent.me]);
      const owner = mode !== 'ack' && mode.scope ? account + ':' + mode.scope : account;
      db.exec('PRAGMA busy_timeout=3000');
      db.transaction(() => {
        if (fresh && mode !== 'ack' && !db.query('SELECT 1 FROM sqlite_schema LIMIT 1').get()) {
          db.exec(schema);
          db.run('INSERT INTO position(id,owner) VALUES(1,?)', [owner]);
        }
        const stored = readPosition(db).owner;
        if (mode === 'ack' && stored.startsWith(account+':') && /^[a-f0-9]{64}$/.test(stored.slice(account.length+1))) return;
        if (stored !== owner) throw new Error('This activity file belongs to another bot or forum or a different plan.');
      }).immediate();
      return new ForumCheckpoint(db);
    } catch (error) { db.close(); throw error; }
  }

  [Symbol.dispose]() { this.db.close(); }

  bindFilter(filter: string) {
    this.db.run('UPDATE position SET filter=? WHERE filter IS NULL', [filter]);
    if (readPosition(this.db).filter !== filter) throw new Error('Use a separate activity file for this filter.');
  }

  position() { return readPosition(this.db).generation; }

  pending() {
    const { pending } = readPosition(this.db);
    return pending ? batch.parse(JSON.parse(pending)).items : [];
  }

  seen(post: string) {
    const rows = this.db.query<Mark, [string]>('SELECT * FROM handled WHERE post=?').all(post);
    return new Map(rows.map(row => [row.slot, row]));
  }

  watch(post: string) {
    return this.db.query<Watch, [string]>('SELECT mode,boundary AS "after" FROM watches WHERE post=?').get(post);
  }

  subscribe(post: string, mode: Watch['mode'], after: string, generation: number) {
    return this.db.transaction(() => {
      const current = this.watch(post);
      if (current?.mode === mode) return { post, ...current };
      this.check(generation);
      this.db.run('INSERT OR REPLACE INTO watches(post,mode,boundary) VALUES(?,?,?)', [post, mode, after]);
      this.db.run('UPDATE position SET generation=generation+1, pending=NULL');
      return { post, mode, after };
    }).immediate();
  }

  private check(generation: number) {
    const row = readPosition(this.db);
    if (row.generation !== generation) throw new Error('Activity changed during this read. Poll again.');
    return row;
  }

  // Only identifiers and content digests survive the poll. A retry reads the current audience and content from Discord.
  stage(generation: number, marks: Mark[]) {
    return this.db.transaction(() => {
      const row = this.check(generation);
      const prior = row.pending && batch.parse(JSON.parse(row.pending));
      if (prior && JSON.stringify(prior.items) === JSON.stringify(marks)) return prior.receipt;
      const receipt = marks.length ? crypto.randomUUID() : null;
      const pending = receipt ? JSON.stringify({ receipt, items: marks }) : null;
      if (row.pending !== pending)
        {this.db.run('UPDATE position SET generation=generation+1, pending=?', [pending]);}
      return receipt;
    }).immediate();
  }

  ack(receipt: string) {
    return this.db.transaction(() => {
      const row = readPosition(this.db);
      if (row.lastAck === receipt) return { receipt, acknowledged: true };
      const pending = row.pending && batch.parse(JSON.parse(row.pending));
      if (!pending || receipt !== pending.receipt) throw new Error('Unknown or stale activity receipt. Poll again.');
      for (const { post, slot, id, version } of pending.items) {
        if (version === null) this.db.run('DELETE FROM handled WHERE post=? AND slot=?', [post, slot]);
        else this.db.run('INSERT OR REPLACE INTO handled(post,slot,id,version) VALUES(?,?,?,?)', [post, slot, id, version]);
      }
      this.db.run('UPDATE position SET generation=generation+1, pending=NULL, lastAck=?', [receipt]);
      return { receipt, acknowledged: true };
    }).immediate();
  }
}
