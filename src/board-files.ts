import { posix } from 'node:path';
import { sha256Hex, sha256Json } from './digest.js';
import { collectVisible, cursorPage, scanRows } from './pagination.js';
import type { BoardService } from './board-service.js';
import type { Store } from './store.js';

type Reader = { member: string } | { credential: string };
type Identity = { actor: string; member: string; stamp: string };
export type FileScope = { channel: string; audience: Array<{ task: string; channel: string; boundary: string; start: number }> };
type Stored = { version: number; path: string; size: number; hash: string };
type Shared = Stored & { share: number; actor: string; stamp: string };
type Receipt = { signature: string; result: number };
const unavailable = () => new Error('File or task unavailable. Reopen Files.');
const conflict = () => new Error('The file changed. Check its latest version in Files.');
const columns = 'f.version,f.path,f.size,f.hash';
const shares = `SELECT ${columns},s.share,s.stamp,f.actor FROM board_file_shares s
  JOIN board_files f ON f.version=s.version AND f.forum=s.forum WHERE s.forum=? AND s.scope=?`;

function safePath(raw: string) {
  const path = raw.normalize('NFC');
  if (path.length > 140 || path.split('/').some(p => !p || p !== p.trim() || p === '.' || p === '..' ||
    /[\\:*?"<>|\p{Cc}\p{Cf}]/u.test(p) || Buffer.byteLength(p) > 180)) throw new Error('Use a relative file path with simple names.');
  return path;
}

export class BoardFiles {
  private get forum() { return this.board.tasks.forum; }
  readonly quota: number;
  readonly fileLimit: number;
  constructor(private readonly store: Store, private readonly board: BoardService, private readonly members: readonly string[],
    limits: { quota: number; max: number }) {
    this.quota = limits.quota;
    this.fileLimit = Math.min(limits.quota, limits.max);
    store.db.exec(`CREATE TABLE IF NOT EXISTS board_files (
      version INTEGER PRIMARY KEY AUTOINCREMENT, forum TEXT NOT NULL, actor TEXT NOT NULL,
      path TEXT NOT NULL, size INTEGER NOT NULL, hash TEXT NOT NULL, data BLOB NOT NULL, UNIQUE(forum,actor,path));
      CREATE TABLE IF NOT EXISTS board_file_shares (
      share INTEGER PRIMARY KEY AUTOINCREMENT, forum TEXT NOT NULL, scope TEXT NOT NULL,
      version INTEGER NOT NULL, stamp TEXT NOT NULL, UNIQUE(forum,version,scope));
      CREATE INDEX IF NOT EXISTS board_share_list ON board_file_shares(forum,scope,share);
      CREATE TABLE IF NOT EXISTS board_file_receipts (
      forum TEXT NOT NULL, actor TEXT NOT NULL, request TEXT NOT NULL, signature TEXT NOT NULL,
      result INTEGER NOT NULL, PRIMARY KEY(forum,actor,request));`);
  }

  scope(channel: string): FileScope | undefined {
    const task = this.board.inThread(channel);
    if (!task?.recordAfter || task.channel !== channel) return undefined;
    const bindings = this.board.browser.scope(task);
    if (!bindings) return undefined;
    const audience = [];
    for (const binding of bindings) {
      const current = this.board.inThread(binding.channel);
      if (!current || current.recordAfter !== binding.recordAfter) return undefined;
      audience.push({ task:current.id, channel:binding.channel, boundary:binding.recordAfter, start:this.board.snapshotDiscussion(current).after });
    }
    return { channel, audience };
  }

  private current(scope: FileScope) {
    if (sha256Json(this.scope(scope.channel) ?? null) !== sha256Json(scope)) throw unavailable();
  }

  private agent(actor: string, scope?: FileScope) {
    const agent = actor.slice(6); const worker = this.board.agentAccess.enabledWorker(agent);
    if (!worker) return undefined;
    const grants = [];
    for (const post of scope?.audience ?? []) {
      const grant = this.board.decisions.activeGrant(agent,post.task);
      if (!grant || grant.channel !== post.channel || grant.boundary !== post.boundary) return undefined;
      grants.push(grant.grantId);
    }
    return { member:worker.owner, version:worker.accessVersion, grants };
  }

  private identity(actor: string, scope?: FileScope): Identity | undefined {
    const owner = actor.startsWith('discord:') ? { member:actor.slice(8) } : this.agent(actor,scope);
    if (!owner || !this.members.includes(owner.member)) return undefined;
    const status = this.board.memberAccess.status(owner.member);
    if (status.suspended) return undefined;
    return { actor, member:owner.member, stamp:sha256Json([actor,owner,status.version]) };
  }

  private async allowed(member: string, scope?: FileScope, write = false) {
    if (!scope) return !!await this.board.postAccess(member,this.forum,'read');
    for (const { channel } of scope.audience) {
      const mode = write && channel === scope.channel ? 'write' : 'read';
      if (!await this.board.postAccess(member,channel,mode,channel)) return false;
    }
    return true;
  }

  private reader(who: Reader, scope?: FileScope) {
    this.board.checkOpen();
    if (!this.board.writerAvailable()) throw unavailable();
    if (scope) this.current(scope);
    const actor = 'member' in who ? 'discord:' + who.member : 'agent:' + this.board.decisions.agentIdentity(who.credential);
    const identity = this.identity(actor, scope);
    if (!identity) throw unavailable();
    return identity;
  }

  private async permission(who: Reader, scope?: FileScope, write = false) {
    const { member, stamp, actor } = this.reader(who, scope);
    if (!await this.allowed(member,scope,write)) throw unavailable();
    const check = () => {
      if (this.reader(who, scope).stamp !== stamp) throw unavailable();
    };
    return { actor, stamp, check };
  }

  private commit(actor: string, request: string, input: unknown, work: () => number) {
    if (!request.trim() || request.length > 128) throw new Error('Supply a valid file request ID.');
    const signature = sha256Json(input);
    const db = this.store.db;
    return db.transaction(() => {
      const prior = db.query<Receipt, [string, string, string]>(
        'SELECT signature,result FROM board_file_receipts WHERE forum=? AND actor=? AND request=?').get(this.forum, actor, request);
      if (prior) {
        if (prior.signature !== signature) throw new Error('This request ID belongs to another file action.');
        return prior.result;
      }
      const result = work();
      db.query('INSERT INTO board_file_receipts VALUES (?,?,?,?,?)').run(this.forum, actor, request, signature, result);
      return result;
    }).immediate();
  }

  private used(actor: string) {
    return this.store.db.query<{ bytes: number }, [string,string]>(
      'SELECT COALESCE(SUM(size),0) bytes FROM board_files WHERE forum=? AND actor=?').get(this.forum, actor)?.bytes ?? 0;
  }

  private folder(actor: string, path: string) {
    const row = this.store.db.query<{ count: number; last: number; bytes: number },[string,string,string]>(
      `SELECT count(*) count,max(version) last,sum(size) bytes FROM board_files
       WHERE forum=? AND actor=? AND instr(path,? || '/')=1`).get(this.forum,actor,path);
    if (!row?.count) return null;
    // A new or replaced file raises the highest version. A deletion alone reduces the count.
    return { path, count:row.count, bytes:row.bytes, revision:sha256Json([this.forum,actor,path,row]) };
  }

  async removeFolder(who: Reader, raw: string, revision: string, request: string) {
    const path = safePath(raw.replace(/\/$/, ''));
    const { actor, check } = await this.permission(who);
    check();
    return this.commit(actor, request, ['remove-folder',path,revision], () => {
      if (this.folder(actor,path)?.revision !== revision) throw new Error('The folder changed. Reopen Files.');
      const db = this.store.db;
      const filter = "forum=? AND actor=? AND instr(path,? || '/')=1";
      db.query('DELETE FROM board_file_shares WHERE version IN (SELECT version FROM board_files WHERE ' + filter + ')')
        .run(this.forum,actor,path);
      return db.query('DELETE FROM board_files WHERE ' + filter).run(this.forum,actor,path).changes;
    });
  }

  async list(who: Reader, prefix = '', after = '') {
    const { actor, check } = await this.permission(who);
    check();
    const base = prefix ? safePath(prefix.replace(/\/$/, '')) : '';
    const rows = this.store.db.query<Stored, [string,string,string,string,string,string]>(
      `SELECT ${columns} FROM board_files f WHERE forum=? AND actor=? AND path>?
       AND (?='' OR path=? OR instr(path,? || '/')=1) ORDER BY path LIMIT 6`).all(this.forum,actor,after,base,base,base);
    const folder = base ? this.folder(actor,base) : null;
    return { ...cursorPage(rows, 5, f => f.path), folder, used: this.used(actor), quota: this.quota, fileLimit: this.fileLimit };
  }

  private metadata(actor: string, version: number) {
    const row = this.store.db.query<Stored,[string,string,number]>(
      'SELECT ' + columns + ' FROM board_files f WHERE forum=? AND actor=? AND version=?').get(this.forum, actor, version);
    if (!row) throw unavailable();
    return row;
  }

  async info(who: Reader, version: number) {
    const access = await this.permission(who);
    access.check();
    return this.metadata(access.actor, version);
  }

  private erase(actor: string, version: number) {
    const db = this.store.db;
    if (!db.query('DELETE FROM board_files WHERE forum=? AND actor=? AND version=?').run(this.forum, actor, version).changes)
      {throw unavailable();}
    db.query('DELETE FROM board_file_shares WHERE forum=? AND version=?').run(this.forum, version);
    return version;
  }

  async remove(who: Reader, version: number, request: string) {
    const access = await this.permission(who);
    access.check();
    return this.commit(access.actor, request, ['remove', version], () => this.erase(access.actor, version));
  }

  private save(actor: string, item: Omit<Stored,'version'>, bytes: Buffer, expected: number) {
    const db = this.store.db;
    const clash = db.query<{ path: string; version: number }, [string,string,string,string,string]>(
      `SELECT path,version FROM board_files WHERE forum=? AND actor=?
       AND (path=? OR instr(path,? || '/')=1 OR instr(?,path || '/')=1) LIMIT 1`).get(this.forum,actor,item.path,item.path,item.path);
    if (clash && clash.path !== item.path) throw new Error('File and folder paths overlap.');
    if ((clash?.version ?? 0) !== expected) throw conflict();
    if (expected) this.erase(actor, expected);
    if (this.used(actor) + item.size > this.quota) throw new Error('Personal file quota exceeded.');
    return Number(db.query('INSERT INTO board_files(forum,actor,path,size,hash,data) VALUES (?,?,?,?,?,?)')
      .run(this.forum,actor,item.path,item.size,item.hash,bytes).lastInsertRowid);
  }

  async put(who: Reader, input: { path: string; expected?: number; request: string }, load: (limit: number) => Promise<Buffer>) {
    const path = safePath(input.path); const { expected = 0, request } = input;
    const initial = this.reader(who);
    const bytes = await load(this.fileLimit);
    if ('credential' in who && (bytes.includes(who.credential) || path.includes(who.credential)))
      {throw new Error('Refusing to store the worker credential.');}
    if (!bytes.length || bytes.length > this.fileLimit) throw new Error('Empty or oversized file.');
    const { actor, stamp, check } = await this.permission(who);
    check();
    if (initial.stamp !== stamp) throw unavailable();
    const item = { path, size: bytes.length, hash: sha256Hex(bytes) };
    const version = this.commit(actor, request, ['put', item, expected], () => this.save(actor, item, bytes, expected));
    return this.metadata(actor, version);
  }

  async share(who: Reader, version: number, scope: FileScope, request: string) {
    const { actor, stamp, check } = await this.permission(who, scope, true);
    check();
    const file = this.metadata(actor, version);
    const key = sha256Json(scope);
    const share = this.commit(actor, request, ['share', version, key, stamp], () => {
      const db = this.store.db;
      const row = db.query<{ share: number; stamp: string },[string,number,string]>(
        'SELECT share,stamp FROM board_file_shares WHERE forum=? AND version=? AND scope=?').get(this.forum,version,key);
      if (row?.stamp === stamp) return row.share;
      return Number(db.query('INSERT OR REPLACE INTO board_file_shares(forum,scope,version,stamp) VALUES (?,?,?,?)')
        .run(this.forum,key,version,stamp).lastInsertRowid);
    });
    if (!this.sharedRow(key, share)) throw unavailable();
    return { share, name: posix.basename(file.path), version };
  }

  async withdraw(who: Reader, version: number, request: string) {
    const access = await this.permission(who);
    access.check();
    this.metadata(access.actor, version);
    return this.commit(access.actor, request, ['withdraw', version], () =>
      this.store.db.query('DELETE FROM board_file_shares WHERE forum=? AND version=?').run(this.forum,version).changes);
  }

  private sharedRow(key: string, share: number) {
    return this.store.db.query<Shared, [string,string,number]>(shares + ' AND s.share=?').get(this.forum,key,share);
  }
  private async readable(scope: FileScope, file: Shared) {
    const author = this.identity(file.actor, scope);
    if (!author || author.stamp !== file.stamp) return false;
    return this.allowed(author.member,scope);
  }
  private stillShared(scope: FileScope, file: Shared) {
    return this.identity(file.actor, scope)?.stamp === file.stamp && !!this.sharedRow(sha256Json(scope),file.share);
  }
  async shared(who: Reader, scope: FileScope, after = 0) {
    const access = await this.permission(who, scope);
    const key = sha256Json(scope); const permissions = new Map<string, boolean>();
    const query = this.store.db.query<Shared, [string, string, number, number]>(shares + ' AND s.share>? ORDER BY s.share LIMIT ?');
    const rows = scanRows(after, 6, (cursor, limit) => query.all(this.forum, key, cursor, limit), f => f.share);
    const found = await collectVisible(rows, 6, async file => {
      if (!permissions.has(file.stamp)) permissions.set(file.stamp, await this.readable(scope, file));
      return permissions.get(file.stamp) ? file : undefined;
    });
    access.check();
    const visible = found.filter(row => this.stillShared(scope,row)).map(({ share, actor, version, path, size, hash }) =>
      ({ share, actor, version, name: posix.basename(path), size, hash }));
    return cursorPage(visible,5,f => f.share);
  }
  private verified(actor: string, version: number) {
    const item = this.metadata(actor, version);
    const file = this.store.db.query<{ data: Uint8Array }, [string,string,number]>(
      'SELECT data FROM board_files WHERE forum=? AND actor=? AND version=?').get(this.forum,actor,version);
    if (!file || file.data.length !== item.size || item.size > this.fileLimit || sha256Hex(file.data) !== item.hash)
      {throw new Error('File failed size or checksum verification.');}
    return { name: posix.basename(item.path), bytes: Buffer.from(file.data), hash: item.hash };
  }

  async download(who: Reader, id: number, scope?: FileScope) {
    const access = await this.permission(who, scope);
    access.check();
    if (!scope) return this.verified(access.actor,id);
    const file = this.sharedRow(sha256Json(scope),id);
    if (!file || !await this.readable(scope,file)) throw unavailable();
    access.check();
    if (!this.stillShared(scope,file)) throw unavailable();
    return this.verified(file.actor, file.version);
  }
}
