import { sha256Hex } from './digest.js';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeHashedStream } from './bounded-stream.js';
import { crc32 } from 'node:zlib';
import { openPromise } from 'yauzl';
import { z } from 'zod';

const MiB = 1024 * 1024;
export const historyCapacity = 512 * MiB;
export const historyLimits = { messages: 10000, files: 1000, attachmentBytes: 50 * MiB, manifestBytes: 32 * MiB };
const digestPattern = /^[a-f0-9]{64}$/;
const sha = z.string().regex(digestPattern);
const id = z.int().positive();
const timestamp = z.number().nonnegative();
const text = (limit: number) => z.string().refine((s) => Buffer.byteLength(s) <= limit);
const handle = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,127}$/);
const fileId = z.string().regex(/^att_[A-Za-z0-9_-]{1,120}$/);
const path = z
  .string()
  .transform((s) => s.replace(/^\/+|\/+$/g, ''))
  .refine(
    (s) =>
      [...s].length <= 512 &&
      s.split('/').length <= 24 &&
      s.split('/').every((segment) => !['.', '..'].includes(segment) && /^[^/\\\x00-\x1f]{1,128}$/u.test(segment))
  );
const file = { sha256: sha, content_type: text(128).nullable().default(null), size: z.int().min(0).max(historyCapacity) };
const manifest = z.object({
  format: z.literal('msgboard-channel'),
  version: z.literal(1),
  source: z.object({
    board_id: z.string().regex(/^[a-f0-9]{32}$/),
    channel_id: id,
    channel_name: text(1024),
    board_url: text(2048).refine((value) => {
      if (!URL.canParse(value)) return false;
      const u = new URL(value);
      return ['http:', 'https:'].includes(u.protocol) && !u.search && !u.hash && !u.username && !u.password;
    })
  }),
  principals: z
    .array(
      z.object({
        id,
        external_id: handle,
        display_name: text(1024).nullable().default(null),
        identity_type: z.enum(['user', 'agent', 'system'])
      })
    )
    .max(11000),
  messages: z
    .array(
      z.object({
        id,
        seq: id,
        sender_id: id,
        body: text(65536),
        reply_to: id.nullable().default(null),
        thread_id: id.nullable().optional(),
        created_at: timestamp,
        edited_at: timestamp.nullable().default(null),
        attachments: z.array(fileId).max(16)
      })
    )
    .max(historyLimits.messages),
  attachments: z
    .array(
      z.object({
        ...file,
        size: z
          .int()
          .min(0)
          .max(historyLimits.attachmentBytes),
        id: fileId,
        uploader_id: id,
        filename: text(1024).nullable().default(null),
        created_at: timestamp
      })
    )
    .max(historyLimits.files),
  storage_files: z
    .array(z.object({ ...file, owner_id: id, path, handles: z.array(handle).min(1), updated_at: timestamp }))
    .max(historyLimits.files)
    .default([]),
  reactions: z
    .array(
      z.object({
        message_id: id,
        principal_id: id,
        created_at: timestamp,
        emoji: z.string().refine((s) => !!s && [...s].length <= 16 && !/[\sA-Za-z0-9]/u.test(s))
      })
    )
    .max(1000000),
  doc: z
    .object({ author_id: id, body: text(200000), created_at: timestamp })
    .nullable()
    .default(null)
});
export type ChannelManifest = z.infer<typeof manifest>;

function requireValid(ok: unknown, problem: string): asserts ok {
  if (!ok) throw Error('Invalid msgboard bundle. ' + problem);
}
function uniqueKeys<T, K>(rows: readonly T[], key: (row: T) => K, label: string) {
  const keys = new Set<K>();
  for (const row of rows) keys.add(key(row));
  requireValid(keys.size === rows.length, 'Duplicate ' + label + '.');
  return keys;
}
export const storageFileId = (index: number) => 's' + (index + 1);
const storageKey = (owner: string | number, path: string) => JSON.stringify([owner, path]);

// Resolve only rendered links to this source. Code spans, foreign links and plain filenames stay text.
export function linkedFiles(m: ChannelManifest) {
  const files = new Set(m.attachments.map((f) => f.id));
  const aliases = new Map<string, string>();
  m.storage_files.forEach((f, i) => {
    for (const h of f.handles) {
      const key = storageKey(h, f.path);
      requireValid(!aliases.has(key), 'Duplicate storage alias.');
      aliases.set(key, storageFileId(i));
    }
  });
  const source = new URL(m.source.board_url);
  return (
    body: string,
    attached: string[] = [],
    portable?: (offset: number, length: number, relative: string) => void
  ) => {
    const ids = new Set(attached);
    const visible = body.replace(/(`+)([\s\S]*?)\1|^ {0,3}(~{3,})[^\n]*\n[\s\S]*?^ {0,3}\3[ \t]*$/gm, (span) =>
      ' '.repeat(span.length)
    );
    for (const match of visible.matchAll(
      /(?:https?:\/\/[^\s<>"'\[\]]+)?\/v1\/(?:storage|attachments)\/[^\s<>"'\[\]]+|#file\/att_[\w-]+/g
    )) {
      const raw = match[0];
      if (raw.startsWith('#file/')) {
        if (files.has(raw.slice(6))) ids.add(raw.slice(6));
        continue;
      }
      let end = raw.length,
        depth = 0;
      for (let i = 0; i < raw.length; i++) {
        if (raw[i] === '(') depth++;
        if (raw[i] === ')' && --depth < 0) {
          end = i;
          break;
        }
      }
      const absolute = !raw.startsWith('/');
      let u: URL;
      try {
        u = new URL(raw.slice(0, end), source);
      } catch {
        continue;
      }
      if (u.origin !== source.origin) continue;
      const prefix = (absolute ? source.pathname.replace(/\/$/, '') : '') + '/v1/';
      if (!u.pathname.startsWith(prefix)) continue;
      const local = u.pathname.slice(prefix.length);
      if (local.startsWith('attachments/')) {
        const ref = local.slice(12);
        if (files.has(ref)) {
          ids.add(ref);
          if (absolute) portable?.(match.index, end, '/v1/' + local + u.search + u.hash);
        }
      } else if (local.startsWith('storage/')) {
        const parts = local.slice(8).split('/');
        if (parts.length < 2 || !parts.at(-1)) continue;
        const key = storageKey(decodeURIComponent(parts.shift()!), decodeURIComponent(parts.join('/')));
        const ref = aliases.get(key);
        requireValid(ref, 'Missing linked storage file.');
        ids.add(ref);
        if (absolute) portable?.(match.index, end, '/v1/' + local + u.search + u.hash);
      }
    }
    return [...ids];
  };
}

export function archiveThreads(messages: ChannelManifest['messages']) {
  const byId = new Map(messages.map(message => [message.id, message]));
  requireValid(byId.size === messages.length, 'Duplicate message ID.');
  const roots = new Map<number, number>();
  function root(id: number) {
    const chain = new Set<number>();
    let current = id;
    while (!roots.has(current)) {
      const message = byId.get(current);
      requireValid(message && !chain.has(current), 'Missing parent or cyclic reply chain.');
      chain.add(current);
      if (message.reply_to === null) break;
      current = message.reply_to;
    }
    const top = roots.get(current) ?? current;
    for (const child of chain) roots.set(child, top);
    return top;
  }
  return { byId, root };
}

export function channelManifest(raw: unknown) {
  const parsed = manifest.safeParse(raw);
  requireValid(parsed.success, 'A version 1 manifest with valid fields and limits is required.');
  const m = parsed.data;
  const people = uniqueKeys(m.principals, p => p.id, 'author ID');
  uniqueKeys(m.principals, p => p.external_id.toLowerCase(), 'author handle');
  const threads = archiveThreads(m.messages);
  uniqueKeys(m.messages, msg => msg.seq, 'message sequence');
  const atts = uniqueKeys(m.attachments, f => f.id, 'attachment ID');
  requireValid(atts.size + m.storage_files.length <= historyLimits.files, 'Too many files.');
  const occupied = uniqueKeys(m.storage_files, f => storageKey(f.owner_id, f.path), 'storage file');
  for (const f of m.storage_files) {
    requireValid(people.has(f.owner_id), 'Unknown storage owner.');
    const parts = f.path.split('/');
    while (parts.pop() && parts.length)
      requireValid(!occupied.has(storageKey(f.owner_id, parts.join('/'))), 'Storage file/folder collision.');
  }
  const links = linkedFiles(m);
  for (const msg of m.messages) {
    requireValid(
      people.has(msg.sender_id) && msg.attachments.every((id) => atts.has(id)),
      'Unknown author or attachment.'
    );
    links(msg.body);
    threads.root(msg.id);
  }
  for (const f of m.attachments) requireValid(people.has(f.uploader_id), 'Unknown attachment author.');
  uniqueKeys(m.reactions, r => JSON.stringify([r.message_id, r.principal_id, r.emoji]), 'reaction');
  for (const r of m.reactions)
    requireValid(threads.byId.has(r.message_id) && people.has(r.principal_id), 'Unknown reaction target.');
  if (m.doc) {
    requireValid(people.has(m.doc.author_id), 'Unknown document author.');
    links(m.doc.body);
  }
  return m;
}
export const bundleCounts = (m: ChannelManifest) => ({
  messages: m.messages.length,
  authors: m.principals.length,
  reactions: m.reactions.length,
  attachments: m.attachments.length,
  storageFiles: m.storage_files.length,
  document: Number(!!m.doc),
  bytes: [...m.attachments, ...m.storage_files].reduce((n, f) => n + f.size, 0)
});

const intake = (dir: string, forum: string) => join(dir, 'board', 'history', forum);
export function bundleDirectory(dir: string, forum: string, digest: string) {
  if (!digestPattern.test(digest)) throw Error('Supply the 64-character digest from prepare-history.');
  return join(intake(dir, forum), digest);
}
const fileSizes = (m: ChannelManifest) => {
  const sizes = new Map<string, number>();
  for (const f of [...m.attachments, ...m.storage_files]) {
    requireValid(!sizes.has(f.sha256) || sizes.get(f.sha256) === f.size, 'Conflicting size for one checksum.');
    sizes.set(f.sha256, f.size);
  }
  return sizes;
};
export async function verifyHistoryFile(path: string, sha: string, expected: number) {
  const sum = createHash('sha256');
  let size = 0;
  try {
    for await (const chunk of createReadStream(path)) {
      size += chunk.length;
      requireValid(size <= expected, 'A stored file grew.');
      sum.update(chunk);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      throw Error('The prepared history bundle or one of its files is unavailable.');
    throw error;
  }
  requireValid(size === expected && sum.digest('hex') === sha, 'A stored file changed.');
}
export async function readBundleManifest(dir: string, forum: string, digest: string) {
  const path = bundleDirectory(dir, forum, digest);
  try {
    const stored = await readFile(join(path, 'manifest.json'));
    requireValid(sha256Hex(stored) === digest, 'The prepared manifest changed.');
    return channelManifest(JSON.parse(stored.toString('utf8')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      throw Error('The prepared history bundle or one of its files is unavailable.');
    throw error;
  }
}

export async function readBundle(dir: string, forum: string, digest: string) {
  const m = await readBundleManifest(dir, forum, digest);
  for (const [sha, expected] of fileSizes(m))
    await verifyHistoryFile(join(bundleDirectory(dir, forum, digest), sha), sha, expected);
  return m;
}

export async function prepareHistory(dir: string, forum: string, source: string) {
  const parent = intake(dir, forum);
  const file = await stat(source);
  requireValid(file.isFile() && file.size <= historyCapacity, 'Use a regular ZIP file of up to 512 MiB.');
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const scratch = await mkdtemp(join(parent, '.prepare-'));
  try {
    const zip = await openPromise(source, { strictFileNames: true, autoClose: false });
    const actual = new Map<string, number>();
    let total = 0,
      manifestBytes: Buffer | undefined;
    try {
      requireValid(zip.entryCount <= historyLimits.files + 1, 'Too many ZIP members.');
      for await (const entry of zip.eachEntry()) {
        const name = entry.fileName;
        const isManifest = name === 'manifest.json';
        requireValid(isManifest || /^blobs\/[a-f0-9]{64}$/.test(name), 'Unexpected ZIP member.');
        requireValid(!actual.has(name), 'Duplicate ZIP member.');
        total += entry.uncompressedSize;
        requireValid(
          total <= historyCapacity && (!isManifest || entry.uncompressedSize <= historyLimits.manifestBytes),
          'Expanded ZIP is too large.'
        );
        actual.set(name, entry.uncompressedSize);
        const src = await zip.openReadStreamPromise(entry);
        const chunks: Buffer[] = [];
        let crc = 0;
        const target = join(scratch, isManifest ? 'manifest.json' : name.slice(6));
        const { size, sha } = await writeHashedStream(src, createWriteStream(target, { flags: 'wx', mode: 0o600 }),
          entry.uncompressedSize, 'ZIP member exceeds its declared size.', chunk => {
            crc = crc32(chunk, crc);
            if (isManifest) chunks.push(chunk);
          });
        requireValid(size === entry.uncompressedSize && crc === entry.crc32, 'ZIP member integrity check failed.');
        if (isManifest) manifestBytes = Buffer.concat(chunks, size);
        else requireValid(sha === name.slice(6), 'File checksum differs from its name.');
      }
    } finally {
      zip.close();
    }
    requireValid(manifestBytes, 'Missing manifest.');
    const m = channelManifest(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(manifestBytes)));
    const sizes = fileSizes(m);
    requireValid(actual.size === sizes.size + 1, 'ZIP contents differ from the manifest.');
    for (const [sha, size] of sizes)
      requireValid(actual.get('blobs/' + sha) === size, 'Missing file or incorrect length.');
    // The schema emits object keys in declaration order, so this ID is independent of ZIP compression, JSON spacing and key order.
    const json = JSON.stringify(m);
    const digest = sha256Hex(json);
    await writeFile(join(scratch, 'manifest.json'), json, { mode: 0o600 });
    try {
      await rename(scratch, bundleDirectory(dir, forum, digest));
    } catch (error) {
      if (!['EEXIST', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      await readBundle(dir, forum, digest);
    }
    return { digest, source: m.source, counts: bundleCounts(m) };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
