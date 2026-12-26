import { hasTable } from './sqlite-columns.js';
import type { DiscussionCopy } from './board-task-discussion.js';
import { matchesFields, wireValue } from './validation.js';
import { sha256Hex } from './digest.js';
import { discordFileId, type BoardEntry } from './board.js';
import { artifactMetadata, type Artifact } from './types.js';
import { z } from 'zod';
import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Attachment } from '@vercel/board';
import { boardPrincipal, type BoardAuthority } from './board-authority.js';

const fileId = /^[A-Za-z0-9_][A-Za-z0-9_-]{21}$/;
const unavailable = () => new Error('Recovered file unavailable.');
const invalid = (why: string) =>
  new Error('Cannot recover native files: ' + why + '. Keep the stopped native snapshot.');
type FileRow = Attachment & { owner: string; sha256: string; bytes: Uint8Array };

const managedFile = z.object({ native: z.string(), artifact: artifactMetadata, type: z.string() });
export type ManagedFile = z.output<typeof managedFile>;
export const storedManagedFiles = z.array(wireValue(managedFile));
export function nativeAttachment({ native, artifact, type }: ManagedFile): Attachment {
  return { id: native, name: artifact.name, type, size: artifact.size };
}

export function stagedAttachment({ native: id, name, type, size }: DiscussionCopy['files'][number]): Attachment {
  return { id, name, type, size };
}

function ensureDiscordFileIds(db: Database) {
  if (db.query("SELECT 1 FROM pragma_table_info('board_native_file_links') WHERE name='discord_id'").get()) return;
  db.exec('ALTER TABLE board_native_file_links ADD COLUMN discord_id TEXT');
  // Recover the original Discord ID where an older snapshot recorded one matching file.
  const rows = db
    .query<
      { forum: string; authority: string; message: string; id: string; fact: string; name: string; sha256: string },
      []
    >(
      `SELECT l.forum,l.authority,l.message,l.id,e.fact,f.name,f.sha256 FROM board_native_file_links l
     JOIN board_native_files f USING(forum,authority,id) JOIN board_events e ON e.seq=l.entry AND e.forum=l.forum AND e.root=l.task`
    )
    .iterate();
  const set = db.query(
    'UPDATE board_native_file_links SET discord_id=? WHERE forum=? AND authority=? AND message=? AND id=?'
  );
  for (const r of rows) {
    const e: BoardEntry = JSON.parse(r.fact);
    const matches = (e.files ?? []).flatMap((f, i, files) =>
      f.name === r.name && f.hash === r.sha256 ? [discordFileId(f, i, files, e.source?.attachmentIds)] : []
    );
    if (matches.length === 1 && matches[0]) set.run(matches[0], r.forum, r.authority, r.message, r.id);
  }
}

// The local backend uses fsBlob(local/). Each upload writes the bytes, its JSON
// metadata, and the media type of each. There is no log event for a bare upload.
export async function uploadIds(dir: string) {
  const root = await readdir(dir);
  if (root.some((n) => !['local.db', 'local.db-wal', 'local.db-shm', 'local'].includes(n)))
    {throw invalid('unexpected native storage');}
  if (!root.includes('local')) return [];
  const local = join(dir, 'local');
    const board = join(local, 'board');
  if ((await readdir(local)).join() !== 'board' || (await readdir(board)).join() !== 'attachments')
    {throw invalid('unexpected blob storage');}
  const entries = await readdir(join(board, 'attachments'), { withFileTypes: true });
  const names = new Set(entries.map((entry) => entry.name));
  const ids = entries
    .map((entry) => entry.name)
    .filter((name) => fileId.test(name))
    .toSorted();
  if (
    entries.some((entry) => !entry.isFile()) ||
    ids.length * 4 !== entries.length ||
    ids.some((id) => !['.type', '.json', '.json.type'].every((suffix) => names.has(id + suffix)))
  )
    {throw invalid('incomplete or unexpected blob inventory');}
  return ids;
}

async function bounded(path: string, max: number) {
  const st = await lstat(path);
  if (!st.isFile() || st.size < 1 || st.size > max) throw invalid('invalid local blob size');
  return readFile(path);
}

export const nativeFileLimit = 4 * 1024 * 1024;
export function fitsNativeUpload(name: string, size: number) {
  return nativeFileName(name) && Number.isSafeInteger(size) && size > 0 && size <= nativeFileLimit;
}
export function nativeFileName(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    name.length > 0 &&
    name.length <= 255 &&
    name === name.trim() &&
    !name.startsWith('.') &&
    !/[/\\\u0000-\u001f\u007f\p{Cf}\u2028\u2029]/u.test(name)
  );
}

const mediaType = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/;
type UploadMeta = { id: string; size: number; uploadedBy: string; name: string; type: string };
function isUploadMeta(meta: Record<string, unknown> | null, id: string, size: number): meta is UploadMeta {
  return meta?.id === id && meta.size === size && typeof meta.uploadedBy === 'string' &&
    nativeFileName(meta.name) && typeof meta.type === 'string' && mediaType.test(meta.type);
}

async function localMeta(path: string, id: string, size: number) {
  const meta: Record<string, unknown> | null = JSON.parse((await bounded(path + '.json', 8192)).toString());
  if (
    !isUploadMeta(meta, id, size) ||
    (await bounded(path + '.type', 255)).toString() !== meta.type ||
    (await bounded(path + '.json.type', 255)).toString() !== 'application/json'
  )
    {throw invalid('file metadata differs from the local blob');}
  return meta;
}

async function readBackMatches(response: Response, meta: UploadMeta, digest: string) {
  const disposition = response.headers.get('content-disposition') ?? '';
  return response.ok &&
    response.headers.get('content-length') === String(meta.size) &&
    response.headers.get('content-type') === meta.type &&
    disposition.endsWith("filename*=UTF-8''" + encodeURIComponent(meta.name)) &&
    sha256Hex(new Uint8Array(await response.arrayBuffer())) === digest;
}

export async function verifiedNativeUpload(dir: string, native: BoardAuthority, id: string, actor: (id: string) => string) {
  if (!fileId.test(id)) throw invalid('invalid native upload ID');
  const path = join(dir, 'local', 'board', 'attachments', id);
  const bytes = await bounded(path, nativeFileLimit);
  const meta = await localMeta(path, id, bytes.length);
  const owner = actor(meta.uploadedBy);
  if (boardPrincipal(owner) !== meta.uploadedBy) throw invalid('the original uploader is not a principal');
  const response = await native.request(owner, '/attachments/' + id);
  const digest = sha256Hex(bytes);
  if (!(await readBackMatches(response, meta, digest))) throw invalid('uploader read-back differs from the local blob');
  return { owner, name: meta.name, type: meta.type, bytes, digest };
}
export function matchesNativeUpload(file: Awaited<ReturnType<typeof verifiedNativeUpload>>, expected: Pick<Artifact, 'name' | 'hash' | 'size'>) {
  return file.name === expected.name && file.digest === expected.hash && file.bytes.length === expected.size;
}

export type UploadInventory = { db: Database; forum: string; origin: string };
export async function recoverUploads(
  dir: string,
  native: BoardAuthority,
  { db, forum, origin }: UploadInventory,
  actor: (id: string) => string
) {
  const ids = await uploadIds(dir);
  const sum = createHash('sha256');
  let total = 0;
  const put = db.query(
    'INSERT INTO board_native_files(forum,authority,id,owner,name,type,size,sha256,bytes) VALUES(?,?,?,?,?,?,?,?,?)'
  );
  for (const id of ids) {
    const { owner, name, type, bytes, digest } = await verifiedNativeUpload(dir, native, id, actor);
    put.run(forum, origin, id, owner, name, type, bytes.length, digest, bytes);
    sum.update(JSON.stringify([id, owner, name, type, bytes.length, digest]) + '\n');
    total += bytes.length;
  }
  return { uploads: ids.length, uploadBytes: total, inventorySha256: sum.digest('hex') };
}

export type FileLinkTarget = { task: string; message: string; entry: number };
type CopyBinding = Pick<DiscussionCopy, 'native' | 'task' | 'entry' | 'revision' | 'post' | 'message' | 'boundary' | 'direction'>;

export class RecoveredDiscussion {
  constructor(private readonly db: Database, private readonly forum: string, readonly origin: string) {
    db.exec(`CREATE TABLE IF NOT EXISTS board_native_files (
      forum TEXT NOT NULL, authority TEXT NOT NULL, id TEXT NOT NULL, owner TEXT NOT NULL,
      name TEXT NOT NULL,type TEXT NOT NULL,size INTEGER NOT NULL,sha256 TEXT NOT NULL,bytes BLOB NOT NULL,
      PRIMARY KEY(forum,authority,id));
      CREATE TABLE IF NOT EXISTS board_native_file_links (
      forum TEXT NOT NULL,authority TEXT NOT NULL,id TEXT NOT NULL,message TEXT NOT NULL,task TEXT NOT NULL,
      entry INTEGER NOT NULL,live INTEGER NOT NULL,discord_id TEXT,PRIMARY KEY(forum,authority,id,message));`);
    ensureDiscordFileIds(db);
  }
  restoreUpload(actor: string, at: number, attachment: Attachment) {
    const file = this.db.query<Pick<FileRow, 'name' | 'type' | 'size' | 'sha256' | 'bytes'>, string[]>(
      'SELECT name,type,size,sha256,bytes FROM board_native_files WHERE forum=? AND authority=? AND id=? AND owner=?'
    ).get(this.forum, this.origin, attachment.id, actor);
    if (!file || !matchesFields(file, { name: attachment.name, type: attachment.type, size: attachment.size })) return undefined;
    this.db.query('INSERT OR IGNORE INTO artifact_blobs(hash,content,touchedAt) VALUES(?,?,?)')
      .run(file.sha256, file.bytes, at);
    return { name: file.name, bytes: file.bytes, digest: file.sha256 };
  }
  matchesIncoming(task: string, native: string,
    edit: { source: { channel: string; message: string }; boundary: string; original: number; previous: number }) {
    const copy = this.db.query<{ entry: number; revision: number }, string[]>(
      `SELECT entry,revision FROM board_native_discussion_copies WHERE forum=? AND authority=? AND task=? AND channel=?
       AND boundary=? AND message=? AND native=? AND direction='incoming'`
    ).get(this.forum, this.origin, task, edit.source.channel, edit.boundary, edit.source.message, native);
    return copy !== null && matchesFields(copy, { entry: edit.original, revision: edit.previous });
  }
  record(copy: CopyBinding) {
    this.db.query(`INSERT INTO board_native_discussion_copies(forum,authority,native,task,entry,revision,channel,message,boundary,direction)
      VALUES(?,?,?,?,?,?,?,?,?,?)`).run(this.forum, this.origin, copy.native, copy.task, copy.entry, copy.revision,
        copy.post, copy.message, copy.boundary, copy.direction);
  }
  revise(native: string, revision: number) {
    this.db.query('UPDATE board_native_discussion_copies SET revision=? WHERE forum=? AND authority=? AND native=?')
      .run(revision, this.forum, this.origin, native);
  }
  unlinkFiles(native: string) {
    this.db.query('UPDATE board_native_file_links SET live=0 WHERE forum=? AND authority=? AND message=?').run(this.forum, this.origin, native);
  }
  linkFiles(
    { task, message, entry }: FileLinkTarget,
    attachments: readonly Attachment[],
    discordIds?: ReadonlyArray<string | undefined>
  ) {
    if (!attachments.length) return;
    const fact = this.journalEntry(task, entry);
    for (const [index, a] of attachments.entries()) {
      const discordId = discordIds?.[index] ?? journalDiscordId(fact, index);
      const linked = this.db.query(
        `INSERT INTO board_native_file_links(forum,authority,id,message,task,entry,live,discord_id)
         SELECT forum,authority,id,?,?,?,1,? FROM board_native_files
         WHERE forum=? AND authority=? AND id=? AND name=? AND type=? AND size=?
         ON CONFLICT(forum,authority,id,message) DO UPDATE SET live=1,entry=excluded.entry,discord_id=excluded.discord_id`
      ).run(message, task, entry, discordId ?? null, this.forum, this.origin, a.id, a.name, a.type, a.size);
      if (!linked.changes) throw invalid('journal attachment differs from the upload inventory');
    }
  }
  private journalEntry(task: string, entry: number): BoardEntry | undefined {
    const row = this.db
      .query<{ fact: string }, [string, string, number]>('SELECT fact FROM board_events WHERE forum=? AND root=? AND seq=?')
      .get(this.forum, task, entry);
    return row ? JSON.parse(row.fact) : undefined;
  }
}

function journalDiscordId(fact: BoardEntry | undefined, index: number) {
  const files = fact?.files;
  const file = files?.[index];
  return files && file ? discordFileId(file, index, files, fact.source?.attachmentIds) : undefined;
}

// Retain the archival owner record. Withdraw a peer's reference when the
// original Discord message disappears or an accepted edit drops its attachment.
export type RecoveredCopy = { channel: string; message: string; remaining: Artifact[]; sourceIds?: string[] };
export function refreshRecoveredCopy(db: Database, forum: string, { channel, message, remaining, sourceIds }: RecoveredCopy) {
  if (!hasTable(db, 'board_native_discussion_copies'))
    {return;}
  ensureDiscordFileIds(db);
  const files = remaining.map((f, i) => ({
    name: f.name,
    hash: f.hash,
    discordId: discordFileId(f, i, remaining, sourceIds)
  }));
  db.query(
    `UPDATE board_native_file_links AS l SET live=0 WHERE forum=? AND live=1 AND EXISTS (
    SELECT 1 FROM board_native_discussion_copies c WHERE c.forum=l.forum AND c.authority=l.authority AND c.native=l.message
      AND c.channel=? AND c.message=?) AND NOT EXISTS (
    SELECT 1 FROM board_native_files f JOIN json_each(?) a ON f.name=json_extract(a.value,'$.name') AND f.sha256=json_extract(a.value,'$.hash')
      WHERE f.forum=l.forum AND f.authority=l.authority AND f.id=l.id AND l.discord_id IS json_extract(a.value,'$.discordId'))`
  ).run(forum, channel, message, JSON.stringify(files));
}

export function hasRecoveredMemberFiles(db: Database, forum: string) {
  return Boolean(
    hasTable(db, 'board_native_files') &&
      db.query("SELECT 1 FROM board_native_files WHERE forum=? AND owner LIKE 'discord:%' LIMIT 1").get(forum)
  );
}

// An upload ID is scoped to its authority. Equal bytes from two different
// uploaders, and references in deleted messages, confer no rights on each other.
export type RecoveredFileRead = { origin: string; id: string; actor: string; host: boolean };
export function readRecoveredFile(db: Database, forum: string, { origin, id, actor, host }: RecoveredFileRead) {
  if (!/^[0-9a-f]{64}$/.test(origin) || !fileId.test(id) || !hasTable(db, 'board_native_files'))
    {throw unavailable();}
  const file = db
    .query<FileRow, [string, string, string, string, number]>(
      `SELECT f.id,f.owner,f.name,f.type,f.size,f.sha256,f.bytes FROM board_native_files f
    WHERE f.forum=? AND f.authority=? AND f.id=? AND (f.owner=? OR (?=1 AND EXISTS (
      SELECT 1 FROM board_native_file_links l WHERE l.forum=f.forum AND l.authority=f.authority AND l.id=f.id AND l.live=1)))`
    )
    .get(forum, origin, id, actor, Number(host));
  if (!file) throw unavailable();
  if (file.bytes.length !== file.size || sha256Hex(file.bytes) !== file.sha256)
    {throw invalid('restored file checksum differs');}
  return { name: file.name, bytes: Buffer.from(file.bytes), sha256: file.sha256 };
}
