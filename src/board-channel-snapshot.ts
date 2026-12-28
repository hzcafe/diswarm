import { sha256Hex } from './digest.js';
import type { MessageView } from '@vercel/board';
import { writeHashedStream } from './bounded-stream.js';
import { createReadStream, createWriteStream } from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { ImportedArchive } from './board-channel-history.js';
import { reactionDisplay, reactionName } from './board-emoji.js';
import {
  bundleCounts,
  channelManifest,
  historyCapacity,
  historyLimits,
  linkedFiles,
  storageFileId,
  type ChannelManifest
} from './msgboard-bundle.js';

type Source = ChannelManifest['source'];
export type Archive = ImportedArchive & { directory: string };
export type Scope = {
  source: Source;
  live: MessageView[];
  times: Map<string, number>;
  actorName: (principal: string) => string;
  upload: (id: string) => { actor: string; created: number } | null;
  file: (message: string, id: string) => Promise<Response>;
};
type Attachment = MessageView['attachments'][number];
export const seconds = (iso: string) => Date.parse(iso) / 1000;

export function visibleArchive(source: Source, archive?: ImportedArchive): ChannelManifest {
  if (!archive)
    {return {
      format: 'msgboard-channel',
      version: 1,
      source,
      messages: [],
      principals: [],
      attachments: [],
      storage_files: [],
      doc: null,
      reactions: []
    };}
  const m = archive.manifest;
  const linked = linkedFiles(m);
  const used = new Set<string>();
  function body(text: string, attachments?: string[]) {
    let start = 0;
    const parts: string[] = [];
    const refs = linked(text, attachments, (at, length, relative) => {
      parts.push(text.slice(start, at), relative);
      start = at + length;
    });
    for (const ref of refs) used.add(ref);
    return parts.join('') + text.slice(start);
  }
  const messages = m.messages.map((msg) => ({ ...msg, body: body(msg.body, msg.attachments) }));
  const doc = !archive.keepDoc && m.doc ? { ...m.doc, body: body(m.doc.body) } : null;
  const attachments = m.attachments.filter((f) => used.has(f.id));
  const storage_files = m.storage_files.filter((_, i) => used.has(storageFileId(i)));
  const people = new Set([
    ...messages.map((msg) => msg.sender_id),
    ...attachments.map((f) => f.uploader_id),
    ...storage_files.map((f) => f.owner_id),
    ...m.reactions.map((r) => r.principal_id),
    ...(doc ? [doc.author_id] : [])
  ]);
  return {
    ...m,
    source,
    messages,
    doc,
    attachments,
    storage_files,
    principals: m.principals.filter((p) => people.has(p.id))
  };
}

// Imported IDs and sequence numbers can already reach Number.MAX_SAFE_INTEGER.
// Prefer the space after them, then the first gap large enough for the native IDs.
function availableRange(existing: number[], length: number) {
  const highest = Math.max(0, ...existing);
  if (highest <= Number.MAX_SAFE_INTEGER - length) return highest;
  let before = 0;
  for (const id of existing.toSorted((a, b) => a - b)) {
    if (id - before > length) return before;
    before = id;
  }
  throw new Error('The message IDs exceed the portable numeric range.');
}

const identityType = (actor: string) =>
  actor.startsWith('discord:') ? 'user' : actor.startsWith('agent:') ? 'agent' : 'system';

/** Assigns each Board actor one principal that does not collide with an imported one. */
class People {
  private readonly handles: Set<string>;
  private readonly actors = new Map<string, number>();
  private readonly ids: Set<number>;
  private next: number;
  constructor(private readonly m: ChannelManifest) {
    this.handles = new Set(m.principals.map((p) => p.external_id.toLowerCase()));
    this.ids = new Set(m.principals.map((p) => p.id));
    this.next = Math.max(0, ...this.ids);
  }
  id(actor: string) {
    const existing = this.actors.get(actor);
    if (existing !== undefined) return existing;
    const base = /^[a-z0-9][a-z0-9_.:@/-]{0,100}$/i.test(actor) ? 'diswarm.' + actor : 'diswarm.' + sha256Hex(actor);
    let handle = base;
    for (let i = 1; this.handles.has(handle.toLowerCase()); i++) handle = base + '-' + i;
    do {
      this.next = this.next === Number.MAX_SAFE_INTEGER ? 1 : this.next + 1;
    } while (this.ids.has(this.next));
    const id = this.next;
    this.ids.add(id);
    this.actors.set(actor, id);
    this.handles.add(handle.toLowerCase());
    this.m.principals.push({ id, external_id: handle, display_name: actor, identity_type: identityType(actor) });
    return id;
  }
}

/** Writes each distinct file once into the scratch directory, named by its digest. */
class Blobs {
  readonly staged = new Set<string>();
  total = 0;
  constructor(private readonly scratch: string) {}
  async stage(input: Readable, size: number, expected?: string) {
    const dest = join(this.scratch, 'incoming');
    const { size: length, sha } = await writeHashedStream(input, createWriteStream(dest, { flags: 'wx', mode: 0o600 }),
      { limit: Math.min(size, historyCapacity), tooLarge: 'Channel files exceed transfer limits.' });
    if (size !== length || (expected && sha !== expected)) throw new Error('A channel file changed during export.');
    if (this.staged.has(sha)) {
      await rm(dest);
      return sha;
    }
    if (this.total + size > historyCapacity) throw new Error('Channel files exceed transfer limits.');
    await rename(dest, join(this.scratch, sha));
    this.staged.add(sha);
    this.total += size;
    return sha;
  }
}

interface Snapshot { scope: Scope; m: ChannelManifest; people: People; blobs: Blobs; ids: Map<string, number>; offset: number }

/** Copies each published Board attachment into the archive once, under a reference unused by imported files. */
class NativeFiles {
  private readonly refs = new Map<string, string>();
  private readonly used: Set<string>;
  unavailableUploadDates = 0;
  constructor(private readonly s: Snapshot) {
    this.used = new Set(s.m.attachments.map((f) => f.id));
  }
  private freeRef(base: string) {
    let ref = base;
    for (let i = 1; this.used.has(ref); i++) ref = base + '_' + i;
    return ref;
  }
  private checkRoom(f: Attachment) {
    if (this.used.size + this.s.m.storage_files.length >= historyLimits.files || f.size > historyLimits.attachmentBytes)
      {throw new Error('Channel files exceed msgboard limits.');}
  }
  async ref(message: string, f: Attachment, createdAt: number) {
    const known = this.refs.get(f.id);
    if (known) return known;
    const { m, scope, blobs, people } = this.s;
    this.checkRoom(f);
    const ref = this.freeRef('att_diswarm_' + f.id);
    const response = await scope.file(message, f.id);
    if (!response.ok || !response.body) throw new Error('A published Board attachment is unavailable.');
    const sha256 = await blobs.stage(Readable.from(response.body), f.size);
    const upload = scope.upload(f.id);
    if (!upload) this.unavailableUploadDates++;
    m.attachments.push({
      id: ref,
      size: f.size,
      sha256,
      filename: f.name,
      content_type: f.type,
      uploader_id: people.id(upload?.actor ?? 'system:unknown-uploader'),
      created_at: upload?.created ?? createdAt
    });
    this.used.add(ref);
    this.refs.set(f.id, ref);
    return ref;
  }
}

async function stageArchived({ m, blobs }: Snapshot, archive: Archive | undefined) {
  const files = [...m.attachments, ...m.storage_files];
  if (!files.length) return;
  if (!archive) throw new Error('The imported channel archive is unavailable.');
  for (const f of files) {
    if (!blobs.staged.has(f.sha256)) await blobs.stage(createReadStream(join(archive.directory, f.sha256)), f.size, f.sha256);
  }
}

function addReactions({ scope, m, people }: Snapshot, msg: MessageView, id: number) {
  for (const [name, reactors] of Object.entries(msg.reactions)) {
    const emoji = reactionDisplay(reactionName(name));
    if (/[\sA-Za-z0-9]/u.test(emoji)) throw new Error('msgboard cannot represent the Board reaction ' + name + '.');
    for (const actor of Array.from(reactors).toSorted()) {
      const when = scope.times.get(JSON.stringify([msg.id, actor, reactionName(name)]));
      if (when === undefined) throw new Error('The original Board reaction date is unavailable.');
      m.reactions.push({ message_id: id, principal_id: people.id(scope.actorName(actor)), emoji, created_at: when });
    }
  }
}

async function addMessage(s: Snapshot, files: NativeFiles, msg: MessageView) {
  const { scope, m, people, ids, offset } = s;
  const id = Number(msg.id) + offset;
  const parent = msg.replyTo ?? msg.re;
  const replyTo = parent ? ids.get(parent) : null;
  if (replyTo === undefined)
    {throw new Error('A visible reply has an unavailable parent. msgboard requires its reply chain.');}
  const created_at = seconds(msg.createdAt);
  const sender_id = people.id(scope.actorName(msg.by.actor));
  const attachments: string[] = [];
  for (const f of msg.attachments) attachments.push(await files.ref(msg.id, f, created_at));
  m.messages.push({
    id,
    seq: id,
    sender_id,
    body: msg.text,
    attachments,
    created_at,
    edited_at: msg.editedAt ? seconds(msg.editedAt) : null,
    reply_to: replyTo,
    thread_id: msg.re ? ids.get(msg.re) : null
  });
  addReactions(s, msg, id);
}

export async function snapshot(scope: Scope, archive: Archive | undefined, scratch: string) {
  const m = visibleArchive(scope.source, archive);
  const { live } = scope;
  if (m.messages.length + live.length > historyLimits.messages)
    {throw new Error('msgboard supports up to 10,000 messages in a channel transfer.');}
  const people = new People(m);
  const offset = availableRange(
    m.messages.flatMap((msg) => [msg.seq, msg.id]),
    Math.max(0, ...live.map((msg) => Number(msg.id)))
  );
  const ids = new Map(live.map((v) => [v.id, Number(v.id) + offset]));
  const s: Snapshot = { scope, m, people, blobs: new Blobs(scratch), ids, offset };
  await stageArchived(s, archive);
  const files = new NativeFiles(s);
  for (const msg of live) await addMessage(s, files, msg);
  const manifest = channelManifest(m);
  const bytes = Buffer.from(JSON.stringify(manifest));
  if (bytes.length > historyLimits.manifestBytes || bytes.length + s.blobs.total > historyCapacity)
    {throw new Error('Channel history exceeds msgboard limits.');}
  return { bytes, blobs: s.blobs.staged, digest: sha256Hex(bytes), counts: bundleCounts(manifest), unavailableUploadDates: files.unavailableUploadDates };
}
