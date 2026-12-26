import { mediaMimeTypes } from './media-format.js';
import { limitConcurrency } from './keyed-queue.js';
import { sha256Hex } from './digest.js';
import { randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, mkdir, open, opendir, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { defaultInbound, type InboundConfig } from './config.js';
import type { Store } from './store.js';

export interface OriginalMedia { extension: string; mimeType: string }
export interface SavedMedia extends OriginalMedia { path: string; bytes: number; hash: string; retainedUntil: number }
interface CachedRow { hash: string; extension: string; bytes: number; retainedAt: number }
export class MediaCacheFull extends Error {
  constructor() { super('The original-media cache is full; the original was not saved'); }
}

const originalName = new RegExp('^[a-f0-9]{64}\\.(?:' + [...mediaMimeTypes.keys()].join('|') + ')$');
const temporaryName = /^[a-f0-9]{64}\.[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.tmp$/;
const errorCode = (error: unknown) => error instanceof Error && 'code' in error ? error.code : undefined;
const missing = (error: unknown) => errorCode(error) === 'ENOENT';
function serviceUid(): number {
  if (!process.getuid) throw new Error('Original-media cache needs a platform with user IDs');
  return process.getuid();
}

async function openOriginal(path: string) {
  try {
    return await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (missing(error) || errorCode(error) === 'ELOOP') return undefined;
    throw error;
  }
}

function privateOriginal(stat: Stats, bytes: number): boolean {
  return stat.isFile() && stat.size === bytes && stat.nlink === 1 && stat.uid === serviceUid() && (stat.mode & 0o777) === 0o400;
}

/** Immutable files usable by Codex tools; retention outlives queue consumption. */
export class InboundMediaCache {
  readonly directory: string;
  private operations: Promise<unknown> = Promise.resolve();
  private initialized = false;
  private pressureDirectoryMtime?: bigint;
  private directoryInode?: number;
  private directoryDevice?: number;
  private readonly sizes = new Map<string, number>();
  private usedBytes = 0;
  readonly run = limitConcurrency(() => this.limits.concurrency);
  constructor(private readonly store: Store, stateDir: string, readonly limits: InboundConfig = defaultInbound) {
    this.directory = join(stateDir, 'inbound-media');
  }
  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const work = this.operations.then(async () => {
      if (!this.initialized) await this.initialize();
      else await this.checkDirectory();
      return operation();
    });
    this.operations = work.catch(() => {});
    return work;
  }

  // A rename precedes the SQLite commit. Reconcile that crash window once per
  // startup. Only the exact names produced by this cache belong to its cleanup.
  private async initialize(): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await this.checkDirectory();
    const registered = new Set(this.store.db.query<CachedRow, []>('SELECT * FROM inbound_media').all()
      .map(row => `${row.hash}.${row.extension}`));
    this.sizes.clear();
    this.usedBytes = 0;
    for await (const entry of await opendir(this.directory)) {
      if (!entry.isFile()) continue;
      const name = entry.name;
      if (!temporaryName.test(name) && !originalName.test(name)) continue;
      const path = join(this.directory, name);
      if (!registered.has(name)) { await unlink(path); continue; }
      const stat = await lstat(path);
      this.sizes.set(name, stat.size);
      this.usedBytes += stat.size;
    }
    this.initialized = true;
  }

  private async checkDirectory(): Promise<void> {
    const dir = await lstat(this.directory);
    if (!dir.isDirectory() || dir.uid !== serviceUid() || (dir.mode & 0o077) !== 0 ||
      (this.directoryInode !== undefined && (dir.ino !== this.directoryInode || dir.dev !== this.directoryDevice))) {
      throw new Error('Original-media cache must be a private directory owned by the service user');
    }
    this.directoryInode = dir.ino;
    this.directoryDevice = dir.dev;
  }

  private hasRoom(bytes: number): boolean {
    return this.usedBytes + bytes <= this.limits.cacheBytes && this.sizes.size < this.limits.maxCachedFiles;
  }

  // Directory timestamps can repeat across an unlink. A name comparison avoids
  // reloading SQLite and statting every original when the cache is still full.
  private async namesChanged(): Promise<boolean> {
    const files = await readdir(this.directory, { withFileTypes: true });
    let count = 0;
    for (const file of files) {
      if (!file.isFile() || !(originalName.test(file.name) || temporaryName.test(file.name))) continue;
      if (!this.sizes.has(file.name)) return true;
      count++;
    }
    return count !== this.sizes.size;
  }

  private async removeFile(name: string): Promise<void> {
    if (!originalName.test(name)) throw new Error('Invalid original-media cache entry');
    await unlink(join(this.directory, name)).catch(error => { if (!missing(error)) throw error; });
    this.usedBytes -= this.sizes.get(name) ?? 0;
    this.sizes.delete(name);
  }

  private async prune(now: number): Promise<void> {
    const cutoff = now - this.limits.retentionDays * 86_400_000;
    const unpinned = `NOT EXISTS (SELECT 1 FROM inbound_media_refs r JOIN inputs i ON i.id = r.inputId
      LEFT JOIN turn_cards t ON t.threadId = i.threadId AND t.turnId = r.turnId
      WHERE r.hash = inbound_media.hash AND (i.state != 'delivered' OR json_extract(t.json, '$.turn.status') = 'inProgress'))`;
    const expired = this.store.db.query<CachedRow, [number]>(
      `SELECT * FROM inbound_media WHERE retainedAt < ? AND ${unpinned}`).all(cutoff);
    for (const row of expired) {
      // Consumption can renew or pin any later row while a prior unlink is pending.
      const removed = this.store.db.transaction(() => {
        const result = this.store.db.query(`DELETE FROM inbound_media WHERE hash = ? AND retainedAt < ? AND ${unpinned}`).run(row.hash, cutoff);
        if (result.changes) this.store.db.query('DELETE FROM inbound_media_refs WHERE hash = ?').run(row.hash);
        return result.changes;
      })();
      if (removed) {
        try { await this.removeFile(`${row.hash}.${row.extension}`); }
        catch (error) { this.initialized = false; throw error; }
      }
    }
  }

  private async verifiedBytes(row: CachedRow): Promise<Buffer | undefined> {
    const name = `${row.hash}.${row.extension}`;
    if (!originalName.test(name) || row.bytes > this.limits.maxFileBytes) return undefined;
    const file = await openOriginal(join(this.directory, name));
    if (!file) return undefined;
    try {
      if (!privateOriginal(await file.stat(), row.bytes)) return undefined;
      const bytes = await file.readFile();
      return bytes.length === row.bytes && sha256Hex(bytes) === row.hash ? bytes : undefined;
    } finally { await file.close(); }
  }

  private saved(row: CachedRow): SavedMedia {
    return { extension: row.extension, mimeType: mediaMimeTypes.get(row.extension) ?? 'application/octet-stream', hash: row.hash, bytes: row.bytes,
      path: join(this.directory, `${row.hash}.${row.extension}`), retainedUntil: row.retainedAt + this.limits.retentionDays * 86_400_000 };
  }

  lookup(inputId: string, sourceKey: string, legacyKey?: string): Promise<{ saved: SavedMedia; bytes: Buffer } | undefined> {
    return this.serial(async () => {
      const find = this.store.db.query<CachedRow, [string, string]>(`SELECT m.* FROM inbound_media_refs r
        JOIN inbound_media m ON m.hash = r.hash WHERE r.inputId = ? AND r.sourceKey = ?`);
      let row = find.get(inputId, sourceKey);
      if (!row && legacyKey) {
        row = find.get(inputId, legacyKey);
        if (row) {this.store.db.query('UPDATE inbound_media_refs SET sourceKey = ? WHERE inputId = ? AND sourceKey = ?')
          .run(sourceKey, inputId, legacyKey);}
      }
      if (!row) return undefined;
      const bytes = await this.verifiedBytes(row);
      if (!bytes) return undefined;
      row.retainedAt = Date.now();
      this.store.db.query('UPDATE inbound_media SET retainedAt = ? WHERE hash = ?').run(row.retainedAt, row.hash);
      return { saved: this.saved(row), bytes };
    });
  }

  save(inputId: string, sourceKey: string, bytes: Buffer, format: OriginalMedia): Promise<SavedMedia> {
    return this.serial(async () => {
      if (mediaMimeTypes.get(format.extension) !== format.mimeType || bytes.length > this.limits.maxFileBytes) {
        throw new Error('Unsupported original-media format or size');
      }
      const hash = sha256Hex(bytes);
      const attached = this.store.db.query<{ hash: string }, [string, string]>(
        'SELECT hash FROM inbound_media_refs WHERE inputId = ? AND sourceKey = ?').get(inputId, sourceKey);
      if (attached && attached.hash !== hash) throw new Error('Original media changed during retry');
      const known = this.store.db.query<CachedRow, [string]>('SELECT * FROM inbound_media WHERE hash = ?').get(hash);
      if (known && known.extension !== format.extension) throw new Error('Original media has a conflicting file format');
      const row: CachedRow = { hash, extension: format.extension, bytes: bytes.length, retainedAt: Date.now() };
      // An expired but correctly matched original can be renewed without rewriting it.
      const existing = this.sizes.has(`${hash}.${format.extension}`) && await this.verifiedBytes(row);
      if (!existing) await this.writeOriginal(row, bytes);
      this.record(inputId, sourceKey, row);
      return this.saved(row);
    });
  }

  private async writeOriginal(row: CachedRow, bytes: Buffer): Promise<void> {
    const name = `${row.hash}.${row.extension}`;
    await this.prune(row.retainedAt);
    if (this.sizes.has(name)) await this.removeFile(name);
    await this.makeRoom(bytes.length);
    const temporary = join(this.directory, `${row.hash}.${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, bytes, { flag: 'wx', mode: 0o400 });
      await rename(temporary, join(this.directory, name));
      this.sizes.set(name, bytes.length);
      this.usedBytes += bytes.length;
    } finally { await unlink(temporary).catch(error => { if (!missing(error)) throw error; }); }
  }

  private async makeRoom(bytes: number): Promise<void> {
    if (this.hasRoom(bytes)) return;
    const mtime = (await lstat(this.directory, { bigint: true })).mtimeNs;
    if (mtime !== this.pressureDirectoryMtime || await this.namesChanged()) {
      await this.initialize();
      this.pressureDirectoryMtime = mtime;
    }
    if (!this.hasRoom(bytes)) throw new MediaCacheFull();
  }

  private record(inputId: string, sourceKey: string, row: CachedRow): void {
    try {
      this.store.db.transaction(() => {
        this.store.db.query(`INSERT INTO inbound_media(hash,extension,bytes,retainedAt) VALUES (?,?,?,?)
          ON CONFLICT(hash) DO UPDATE SET retainedAt = excluded.retainedAt`).run(row.hash, row.extension, row.bytes, row.retainedAt);
        this.store.db.query('INSERT OR IGNORE INTO inbound_media_refs(inputId,sourceKey,hash) VALUES (?,?,?)').run(inputId, sourceKey, row.hash);
      })();
    } catch (error) { this.initialized = false; throw error; }
  }
}
