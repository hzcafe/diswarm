import { z } from 'zod';

const MiB = 1024 * 1024;
export const historyCapacity = 512 * MiB;
export const historyLimits = { messages: 10000, files: 1000, attachmentBytes: 50 * MiB, manifestBytes: 32 * MiB };
export const digestPattern = /^[a-f0-9]{64}$/;
const shaSchema = z.string().regex(digestPattern);
const positiveId = z.int().positive();
const timestamp = z.number().nonnegative();
const text = (limit: number) => z.string().refine((s) => Buffer.byteLength(s) <= limit);
const handle = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,127}$/);
const fileId = z.string().regex(/^att_[A-Za-z0-9_-]{1,120}$/);
const codePoints = (s: string) => Array.from(s).length;
const storagePath = z
  .string()
  .transform((s) => s.replace(/^\/+|\/+$/g, ''))
  .refine(
    (s) =>
      codePoints(s) <= 512 &&
      s.split('/').length <= 24 &&
      s.split('/').every((segment) => !['.', '..'].includes(segment) && /^[^/\\\x00-\x1f]{1,128}$/u.test(segment))
  );
const fileFields = { sha256: shaSchema, content_type: text(128).nullable().default(null), size: z.int().min(0).max(historyCapacity) };
const manifest = z.object({
  format: z.literal('msgboard-channel'),
  version: z.literal(1),
  source: z.object({
    board_id: z.string().regex(/^[a-f0-9]{32}$/),
    channel_id: positiveId,
    channel_name: text(1024),
    board_url: text(2048).refine((value) => {
      if (!URL.canParse(value)) return false;
      const u = new URL(value);
      return ['http:', 'https:'].includes(u.protocol) && !u.search && !u.hash && !u.username && !u.password;
    })
  }),
  principals: z.array(z.object({
    id: positiveId,
    external_id: handle,
    display_name: text(1024).nullable().default(null),
    identity_type: z.enum(['user', 'agent', 'system'])
  })).max(11000),
  messages: z.array(z.object({
    id: positiveId,
    seq: positiveId,
    sender_id: positiveId,
    body: text(65536),
    reply_to: positiveId.nullable().default(null),
    thread_id: positiveId.nullable().optional(),
    created_at: timestamp,
    edited_at: timestamp.nullable().default(null),
    attachments: z.array(fileId).max(16)
  })).max(historyLimits.messages),
  attachments: z.array(z.object({
    ...fileFields,
    size: z.int().min(0).max(historyLimits.attachmentBytes),
    id: fileId,
    uploader_id: positiveId,
    filename: text(1024).nullable().default(null),
    created_at: timestamp
  })).max(historyLimits.files),
  storage_files: z
    .array(z.object({ ...fileFields, owner_id: positiveId, path: storagePath, handles: z.array(handle).min(1), updated_at: timestamp }))
    .max(historyLimits.files)
    .default([]),
  reactions: z.array(z.object({
    message_id: positiveId,
    principal_id: positiveId,
    created_at: timestamp,
    emoji: z.string().refine((s) => !!s && codePoints(s) <= 16 && !/[\sA-Za-z0-9]/u.test(s))
  })).max(1000000),
  doc: z
    .object({ author_id: positiveId, body: text(200000), created_at: timestamp })
    .nullable()
    .default(null)
});
export type ChannelManifest = z.infer<typeof manifest>;

export function requireValid(ok: unknown, problem: string): asserts ok {
  if (!ok) throw new Error('Invalid msgboard bundle. ' + problem);
}
function uniqueKeys<T, K>(rows: readonly T[], key: (row: T) => K, label: string) {
  const keys = new Set<K>();
  for (const row of rows) keys.add(key(row));
  requireValid(keys.size === rows.length, 'Duplicate ' + label + '.');
  return keys;
}
export const storageFileId = (index: number) => 's' + (index + 1);
const storageKey = (owner: string | number, path: string) => JSON.stringify([owner, path]);

type Portable = (offset: number, length: number, relative: string) => void;
interface LinkSource { files: Set<string>; aliases: Map<string, string>; source: URL }
interface Collector { ids: Set<string>; portable?: Portable }

/** Where a link ends: a closing parenthesis it did not open belongs to the surrounding Markdown. */
function linkEnd(raw: string): number {
  let depth = 0;
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === '(') depth++;
    if (raw[i] === ')' && --depth < 0) return i;
  }
  return raw.length;
}

function sourcePath(links: LinkSource, href: string, absolute: boolean): { local: string; u: URL } | undefined {
  if (!URL.canParse(href, links.source)) return undefined;
  const u = new URL(href, links.source);
  if (u.origin !== links.source.origin) return undefined;
  const prefix = (absolute ? links.source.pathname.replace(/\/$/, '') : '') + '/v1/';
  if (!u.pathname.startsWith(prefix)) return undefined;
  return { local: u.pathname.slice(prefix.length), u };
}

function linkedId(links: LinkSource, local: string): string | undefined {
  if (local.startsWith('attachments/')) {
    const ref = local.slice(12);
    return links.files.has(ref) ? ref : undefined;
  }
  if (!local.startsWith('storage/')) return undefined;
  const [owner, ...rest] = local.slice(8).split('/');
  if (owner === undefined || !rest.length || !rest.at(-1)) return undefined;
  const ref = links.aliases.get(storageKey(decodeURIComponent(owner), decodeURIComponent(rest.join('/'))));
  requireValid(ref, 'Missing linked storage file.');
  return ref;
}

function collectLink(links: LinkSource, raw: string, index: number, found: Collector) {
  if (raw.startsWith('#file/')) {
    if (links.files.has(raw.slice(6))) found.ids.add(raw.slice(6));
    return;
  }
  const end = linkEnd(raw);
  const absolute = !raw.startsWith('/');
  const path = sourcePath(links, raw.slice(0, end), absolute);
  const ref = path && linkedId(links, path.local);
  if (!path || !ref) return;
  found.ids.add(ref);
  if (absolute) found.portable?.(index, end, '/v1/' + path.local + path.u.search + path.u.hash);
}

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
  const links: LinkSource = { files, aliases, source: new URL(m.source.board_url) };
  return (body: string, attached: string[] = [], portable?: Portable) => {
    const found: Collector = { ids: new Set(attached), portable };
    const visible = body.replace(/(`+)([\s\S]*?)\1|^ {0,3}(~{3,})[^\n]*\n[\s\S]*?^ {0,3}\3[ \t]*$/gm, (span) =>
      ' '.repeat(span.length)
    );
    for (const match of visible.matchAll(/(?:https?:\/\/[^\s<>"'[\]]+)?\/v1\/(?:storage|attachments)\/[^\s<>"'[\]]+|#file\/att_[\w-]+/g)) {
      collectLink(links, match[0], match.index, found);
    }
    return [...found.ids];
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
      {requireValid(!occupied.has(storageKey(f.owner_id, parts.join('/'))), 'Storage file/folder collision.');}
  }
  const links = linkedFiles(m);
  for (const msg of m.messages) {
    requireValid(
      people.has(msg.sender_id) && msg.attachments.every((attachment) => atts.has(attachment)),
      'Unknown author or attachment.'
    );
    links(msg.body);
    threads.root(msg.id);
  }
  for (const f of m.attachments) requireValid(people.has(f.uploader_id), 'Unknown attachment author.');
  uniqueKeys(m.reactions, r => JSON.stringify([r.message_id, r.principal_id, r.emoji]), 'reaction');
  for (const r of m.reactions)
    {requireValid(threads.byId.has(r.message_id) && people.has(r.principal_id), 'Unknown reaction target.');}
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
