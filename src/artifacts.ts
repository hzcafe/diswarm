import { artifactKind } from './media-format.js';
export { artifactKind } from './media-format.js';
import { sha256Hex } from './digest.js';
import { constants, type BigIntStats } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import { basename, extname, isAbsolute, relative, resolve } from 'node:path';
import { homedir } from 'node:os';
import { defaultArtifacts, type ArtifactConfig } from './config.js';
import { artifactExtensions } from './file-references.js';
import { Store } from './store.js';
import { sameNamedFile, type Artifact, type Delivery, type UploadedFile, type UploadFile } from './types.js';

interface Snapshot { artifact?: Artifact; path?: string; note?: string }
const inside = (root: string, path: string) => {
  const part = relative(root, path);
  return part === '' || (part !== '..' && !part.startsWith('../') && !isAbsolute(part));
};
const sensitive = (path: string) => path.split('/').some(part =>
  /^(?:\.git|\.ssh|\.aws|\.gnupg|\.azure)$|^\.env(?:$|[.-])|(?:^|[._-])(?:credentials?|secrets?|tokens?|passwords?|private[-_]?keys?|id_rsa)(?:$|[._-])/i.test(part));
export const safeName = (path: string) => basename(path).replace(/[^a-zA-Z0-9_.-]/g, '_').slice(-100).replace(/^SPOILER_/i, '') || 'file';
export class BoardEvidenceFull extends Error {}

export interface RetainedBoardFile {
  id: string; delivery: string; file: Pick<UploadFile, 'name' | 'hash' | 'data'>; limits: ArtifactConfig; at?: number;
}

export function retainBoardFile(store: Store, { id, delivery, file, limits, at = Date.now() }: RetainedBoardFile) {
  const expires = at + limits.retentionDays * 86_400_000;
  if (!store.saveArtifact({ id, deliveryKey: delivery, json: JSON.stringify({ name: file.name }), hash: file.hash, data: file.data, maxBytes: limits.cacheBytes, retainUntil: expires }))
    {throw new BoardEvidenceFull('Board evidence storage is full');}
}

const shareable = (path: string, roots: string[]) => !sensitive(path) && roots.some(root => inside(root, path));
function requireShareable(path: string, roots: string[]) {
  if (!shareable(path, roots)) throw new Error('outside file-sharing permissions');
}

type OpenedFile = Awaited<ReturnType<typeof open>>;
type FileStats = BigIntStats;

async function openedPath(file: OpenedFile, canonical: string, before: FileStats): Promise<string> {
  if (process.platform !== 'darwin') return realpath(`/proc/self/fd/${file.fd}`);
  const opened = await realpath(canonical);
  const target = await stat(opened, { bigint: true });
  if (before.dev !== target.dev || before.ino !== target.ino) throw new Error('changed while being opened');
  return opened;
}

async function readWhole(file: OpenedFile, size: bigint): Promise<Buffer> {
  const data = Buffer.alloc(Number(size) + 1);
  let length = 0;
  while (length < data.length) {
    const { bytesRead } = await file.read(data, length, data.length - length, length);
    if (!bytesRead) break;
    length += bytesRead;
  }
  return data.subarray(0, length);
}

function unchanged(before: FileStats, after: FileStats, length: number): boolean {
  return BigInt(length) === before.size && before.size === after.size
    && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs;
}

export async function readSharedFile(path: string, roots: string[], limit: number, extensions = artifactExtensions): Promise<{ result: { path: string; artifact: Artifact }; bytes: Buffer }> {
  requireShareable(path, roots);
  const canonical = await realpath(path);
  requireShareable(canonical, roots);
  if (!extensions.has(extname(canonical).toLowerCase())) throw new Error('target is not a supported document or media file');
  // Nonblocking keeps a swapped FIFO from hanging the bridge. The opened descriptor is checked as well,
  // which closes the race where a parent directory becomes a symlink.
  const file = await open(canonical, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile()) throw new Error('not a regular file');
    const opened = await openedPath(file, canonical, before);
    requireShareable(opened, roots);
    if (before.size > BigInt(limit)) throw new Error('exceeds the attachment size limit');
    const bytes = await readWhole(file, before.size);
    if (!unchanged(before, await file.stat({ bigint: true }), bytes.length)) throw new Error('changed while being read');
    return { bytes, result: { path: opened, artifact: { hash: sha256Hex(bytes), name: safeName(path), size: bytes.length, kind: artifactKind(path, bytes) } } };
  } finally { await file.close(); }
}

const errorCode = (error: unknown): unknown =>
  error && typeof error === 'object' && 'code' in error ? error.code : undefined;
const codeReasons: Record<string, string> = {
  ENOENT: 'file is unavailable on this host', ENOTDIR: 'file is unavailable on this host',
  EACCES: 'file is not readable', EPERM: 'file is not readable',
};
function readFailure(error: unknown): string {
  const code = errorCode(error);
  if (typeof code === 'string' && Object.hasOwn(codeReasons, code)) return codeReasons[code] ?? 'file could not be read';
  if (code) return 'file could not be read';
  return error instanceof Error ? error.message : 'file could not be read';
}

interface Collection {
  artifacts: Artifact[]; notes: string[]; names: Set<string>; remaining: number;
}

function uniqueName(artifact: Artifact, names: Set<string>): string {
  let name = artifact.name;
  for (let suffix = 1; names.has(name); suffix++) {
    name = `${basename(artifact.name, extname(artifact.name))}-${artifact.hash.slice(0, 8)}-${suffix}${extname(artifact.name)}`;
  }
  return name;
}

interface Reference { reference: string; path: string; label: string }

/** Snapshots live in SQLite, independently of the source file and Discord attachment URLs. */
export class Artifacts {
  constructor(private readonly store: Store, private readonly options: ArtifactConfig = defaultArtifacts) {}

  async prepare(deliveryKey: string, delivery: Delivery): Promise<Delivery> {
    const request = delivery.artifactRequest;
    if (!this.options.enabled || !request) return delivery;
    const roots = await sharingRoots([request.cwd, ...this.options.roots]);
    this.store.pruneArtifacts(Date.now() - this.options.retentionDays * 86_400_000);
    const into = this.collection(delivery);
    for (const reference of request.references.slice(0, 32).filter(r => artifactExtensions.has(extname(r).toLowerCase()))) {
      if (into.artifacts.length >= this.options.maxFiles) { into.notes.push('Additional files omitted: attachment count limit.'); break; }
      const path = resolve(request.cwd, reference.startsWith('~/') ? resolve(homedir(), reference.slice(2)) : reference);
      const id = sha256Hex(`${deliveryKey}\0${request.cwd}\0${path}`);
      const ref = { reference, path, label: safeName(path) };
      this.collect(into, ref, roots, await this.snapshot({ id, deliveryKey, ref, roots, remaining: into.remaining }));
    }
    return { ...delivery, artifacts: into.artifacts, artifactNotes: [...new Set(into.notes)] };
  }

  private collection(delivery: Delivery): Collection {
    const generatedSize = Buffer.byteLength(delivery.file?.content ?? '');
    // Oversized generated files are omitted by the transport, leaving room for valid referenced files.
    return {
      artifacts: [], notes: [], names: new Set([delivery.file?.name ?? 'response.md']),
      remaining: this.options.maxTotalBytes - (generatedSize <= this.options.maxFileBytes ? generatedSize : 0),
    };
  }

  private async snapshot({ id, deliveryKey, ref, roots, remaining }: {
    id: string; deliveryKey: string; ref: Reference; roots: string[]; remaining: number;
  }): Promise<Snapshot> {
    const saved = this.store.artifactResult(id);
    if (saved) return JSON.parse(saved);
    try {
      const { result, bytes } = await readSharedFile(ref.path, roots, Math.min(this.options.maxFileBytes, Math.max(0, remaining)));
      if (!this.store.saveArtifact({ id, deliveryKey, json: JSON.stringify(result), hash: result.artifact.hash, data: bytes, maxBytes: this.options.cacheBytes })) {
        throw new Error('attachment cache is full');
      }
      return result;
    } catch (error) {
      const snapshot = { note: `${ref.label}: ${readFailure(error)}.` };
      this.store.saveArtifactResult(id, deliveryKey, JSON.stringify(snapshot));
      return snapshot;
    }
  }

  private collect(into: Collection, { reference, path, label }: Reference, roots: string[], snapshot: Snapshot) {
    if (snapshot.note) { into.notes.push(snapshot.note); return; }
    const { artifact } = snapshot;
    if (!snapshot.path || !artifact || !shareable(path, roots) || !shareable(snapshot.path, roots)) {
      into.notes.push(`${label}: outside file-sharing permissions.`); return;
    }
    const existing = into.artifacts.find(a => a.hash === artifact.hash);
    if (existing) { (existing.references ??= []).push(reference, path); return; }
    if (artifact.size > this.options.maxFileBytes || artifact.size > into.remaining) {
      into.notes.push(`${label}: exceeds the attachment size limit.`); return;
    }
    const name = uniqueName(artifact, into.names);
    into.names.add(name); into.remaining -= artifact.size;
    into.artifacts.push({ ...artifact, name, references: [reference, path] });
  }
}

async function sharingRoots(roots: string[]): Promise<string[]> {
  const configured = roots.map(root => resolve(root));
  return [...configured, ...await Promise.all(configured.map(async root => {
    try { return await realpath(root); } catch { return resolve(root); }
  }))];
}

export function artifactUploads(store: Store, delivery: Delivery, retained: UploadedFile[] = []): { delivery: Delivery; files: UploadFile[] } {
  const files: UploadFile[] = [];
  const notes = [...delivery.artifactNotes ?? []];
  for (const artifact of delivery.artifacts ?? []) {
    if (retained.some(r => sameNamedFile(r, artifact))) {
      files.push({ ...artifact, data: Buffer.alloc(0) }); continue;
    }
    const data = store.artifactBlob(artifact.hash);
    if (data) files.push({ ...artifact, data });
    else notes.push(`${artifact.name}: saved attachment has expired.`);
  }
  return { delivery: { ...delivery, artifactNotes: notes }, files };
}
