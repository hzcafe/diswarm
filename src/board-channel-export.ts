import type { BoardEventView, MessageView } from '@vercel/board';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, open, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ZipFile } from 'yazl';
import { reactionDisplay, reactionName } from './board-emoji.js';
import {
  bundleCounts,
  channelManifest,
  historyCapacity,
  linkedFiles,
  type ChannelManifest
} from './msgboard-bundle.js';

type Source = ChannelManifest['source'];
type Archive = { manifest: ChannelManifest; directory: string; keepDoc: boolean };
type API = <T>(path: string) => Promise<T>;
type Scope = {
  source: Source;
  live: MessageView[];
  times: Map<string, number>;
  actorName: (principal: string) => string;
  upload: (id: string) => { actor: string; created: number } | null;
  file: (message: string, id: string) => Promise<Response>;
};
const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const seconds = (iso: string) => Date.parse(iso) / 1000;
type BlobData = { path: string; size: number };

export function visibleArchive(source: Source, archive?: Pick<Archive,'manifest'|'keepDoc'>): ChannelManifest {
  if (!archive)
    return {
      format: 'msgboard-channel',
      version: 1,
      source,
      messages: [],
      principals: [],
      attachments: [],
      storage_files: [],
      doc: null,
      reactions: []
    };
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
  const storage_files = m.storage_files.filter((_, i) => used.has('s' + (i + 1)));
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

export async function* channelMessagePages(api: API, path: string) {
  const query = new URLSearchParams({channel:path,limit:'200',after:'0'});
  for (;;) {
    const page=await api<{messages:MessageView[];cursor:string}>('/messages?'+query);
    if(page.messages.some(msg=>msg.channel!==path)) throw Error('Board returned a message from another channel.');
    yield page.messages.filter(msg=>!msg.deleted);
    if(page.messages.length<200) return;
    if(query.get('after')===page.cursor) throw Error('The Board history cursor stopped advancing.');
    query.set('after',page.cursor);
  }
}

export async function exportMessages(api:API,path:string) {
  const messages:MessageView[]=[];
  for await(const page of channelMessagePages(api,path)){
    messages.push(...page);
    if(messages.length>10000) throw Error('msgboard supports up to 10,000 messages in a channel transfer.');
  }
  return messages;
}

export async function exportReactionTimes(api: API, path: string, live: MessageView[]) {
  const ids = new Set(live.filter((v) => Object.keys(v.reactions).length).map((v) => v.id));
  const result = new Map<string, number>();
  if (!ids.size) return result;
  const query = new URLSearchParams({ channel: path, all: '1', after: '0', wait: '0' });
  for (;;) {
    const page = await api<{ events: BoardEventView[]; cursor: string }>('/events?' + query);
    for (const ev of page.events) {
      if (ev.type !== 'reaction.added' && ev.type !== 'reaction.removed') continue;
      if (!ids.has(ev.payload.id)) continue;
      const key = JSON.stringify([ev.payload.id, ev.payload.by.actor, reactionName(ev.payload.emoji)]);
      if (ev.type === 'reaction.removed') result.delete(key);
      else if (!result.has(key)) result.set(key, seconds(ev.createdAt));
    }
    if (query.get('after') === page.cursor) return result;
    query.set('after', page.cursor);
  }
}

// Imported IDs and sequence numbers can already reach Number.MAX_SAFE_INTEGER.
// Prefer the space after them, then the first gap large enough for the native IDs.
function availableRange(existing: number[], length: number) {
  const highest = Math.max(0, ...existing);
  if (highest <= Number.MAX_SAFE_INTEGER - length) return highest;
  let before = 0;
  for (const id of existing.sort((a, b) => a - b)) {
    if (id - before > length) return before;
    before = id;
  }
  throw Error('The message IDs exceed the portable numeric range.');
}

async function snapshot(scope: Scope, archive: Archive | undefined, scratch: string) {
  const m = visibleArchive(scope.source, archive);
  const { live, times } = scope;
  if (m.messages.length + live.length > 10000)
    throw Error('msgboard supports up to 10,000 messages in a channel transfer.');
  const handles = new Set(m.principals.map((p) => p.external_id.toLowerCase()));
  const actors = new Map<string, number>();
  const personIds = new Set(m.principals.map((p) => p.id));
  let nextPerson = Math.max(0, ...personIds);
  function person(actor: string) {
    const existing = actors.get(actor);
    if (existing !== undefined) return existing;
    const base = /^[a-z0-9][a-z0-9_.:@/-]{0,100}$/i.test(actor) ? 'diswarm.' + actor : 'diswarm.' + hash(actor);
    let handle = base;
    for (let i = 1; handles.has(handle.toLowerCase()); i++) handle = base + '-' + i;
    do {
      nextPerson = nextPerson === Number.MAX_SAFE_INTEGER ? 1 : nextPerson + 1;
    } while (personIds.has(nextPerson));
    const id = nextPerson;
    personIds.add(id);
    actors.set(actor, id);
    handles.add(handle.toLowerCase());
    m.principals.push({
      id,
      external_id: handle,
      display_name: actor,
      identity_type: actor.startsWith('discord:') ? 'user' : actor.startsWith('agent:') ? 'agent' : 'system'
    });
    return id;
  }

  const offset = availableRange(
    m.messages.flatMap((m) => [m.seq, m.id]),
    Math.max(0, ...live.map((m) => Number(m.id)))
  );
  const ids = new Map(live.map((v) => [v.id, Number(v.id) + offset]));
  const blobs = new Map<string, BlobData>();
  let total = 0;
  async function stage(input: Readable, size: number, expected?: string) {
    const sum = createHash('sha256');
    const dest = join(scratch, 'incoming');
    let length = 0;
    await pipeline(
      input,
      new Transform({
        transform(chunk: Buffer, _encoding, cb) {
          length += chunk.length;
          if (length > size || length > historyCapacity) return cb(Error('Channel files exceed transfer limits.'));
          sum.update(chunk);
          cb(null, chunk);
        }
      }),
      createWriteStream(dest, { flags: 'wx', mode: 0o600 })
    );
    const sha = sum.digest('hex');
    if (size !== length || (expected && sha !== expected)) throw Error('A channel file changed during export.');
    if (blobs.has(sha)) await rm(dest);
    else {
      if (total + size > historyCapacity) throw Error('Channel files exceed transfer limits.');
      const path = join(scratch, sha);
      await rename(dest, path);
      blobs.set(sha, { path, size });
      total += size;
    }
    return sha;
  }
  for (const f of [...m.attachments, ...m.storage_files]) {
    if (!blobs.has(f.sha256)) await stage(createReadStream(join(archive!.directory, f.sha256)), f.size, f.sha256);
  }
  const nativeFiles = new Map<string, string>();
  const used = new Set(m.attachments.map((f) => f.id));
  let unavailableUploadDates = 0;
  for (const msg of live) {
    const id = ids.get(msg.id)!;
    const parent = msg.replyTo ?? msg.re;
    if (parent && !ids.has(parent))
      throw Error('A visible reply has an unavailable parent. msgboard requires its reply chain.');
    const created_at = seconds(msg.createdAt);
    const sender_id = person(scope.actorName(msg.by.actor));
    const attachments: string[] = [];
    for (const f of msg.attachments) {
      let ref = nativeFiles.get(f.id);
      if (!ref) {
        if (used.size + m.storage_files.length >= 1000 || f.size > 50 * 1024 ** 2)
          throw Error('Channel files exceed msgboard limits.');
        const base = 'att_diswarm_' + f.id;
        ref = base;
        for (let i = 1; used.has(ref); i++) ref = base + '_' + i;
        const response = await scope.file(msg.id, f.id);
        if (!response.ok || !response.body) throw Error('A published Board attachment is unavailable.');
        const sha256 = await stage(Readable.from(response.body), f.size);
        const upload = scope.upload(f.id);
        if (!upload) unavailableUploadDates++;
        m.attachments.push({
          id: ref,
          size: f.size,
          sha256,
          filename: f.name,
          content_type: f.type,
          uploader_id: person(upload?.actor ?? 'system:unknown-uploader'),
          created_at: upload?.created ?? created_at
        });
        used.add(ref);
        nativeFiles.set(f.id, ref);
      }
      attachments.push(ref);
    }
    m.messages.push({
      id,
      seq: id,
      sender_id,
      body: msg.text,
      attachments,
      created_at,
      edited_at: msg.editedAt ? seconds(msg.editedAt) : null,
      reply_to: parent ? ids.get(parent)! : null,
      thread_id: msg.re ? ids.get(msg.re)! : null
    });
    for (const [name, people] of Object.entries(msg.reactions)) {
      const emoji = reactionDisplay(reactionName(name));
      if (/[\sA-Za-z0-9]/u.test(emoji)) throw Error('msgboard cannot represent the Board reaction ' + name + '.');
      for (const actor of [...people].sort()) {
        const when = times.get(JSON.stringify([msg.id, actor, reactionName(name)]));
        if (when === undefined) throw Error('The original Board reaction date is unavailable.');
        m.reactions.push({ message_id: id, principal_id: person(scope.actorName(actor)), emoji, created_at: when });
      }
    }
  }
  const manifest = channelManifest(m);
  const bytes = Buffer.from(JSON.stringify(manifest));
  if (bytes.length > 32 * 1024 ** 2 || bytes.length + total > historyCapacity)
    throw Error('Channel history exceeds msgboard limits.');
  return { bytes, blobs, digest: hash(bytes), counts: bundleCounts(manifest), unavailableUploadDates };
}

export async function exportChannel(scope: Scope, archive: Archive | undefined, actor: string, confirmation?: string) {
  const dir = await mkdtemp(join(tmpdir(), 'diswarm-export-'));
  try {
    const { bytes, blobs, digest, counts, unavailableUploadDates } = await snapshot(scope, archive, dir);
    const expected = hash(JSON.stringify([scope.source, actor, digest]));
    const report = { source: scope.source, counts, expected, digest, unavailableUploadDates };
    if (confirmation === undefined) return { report };
    if (confirmation !== expected) throw Error('This channel or actor changed. Preview the current export first.');
    const zip = new ZipFile();
    const options = { mtime: new Date(2000, 0, 1), forceDosTimestamp: true, mode: 0o100600 };
    zip.addBuffer(bytes, 'manifest.json', options);
    for (const [sha, blob] of blobs) zip.addFile(blob.path, 'blobs/' + sha, options);
    const path = join(dir, 'channel.zip');
    const output = createWriteStream(path, { mode: 0o600 });
    zip.on('error', (e) => output.destroy(e));
    const sha = createHash('sha256');
    let size = 0;
    const writing = pipeline(
      zip.outputStream,
      new Transform({
        transform(chunk: Buffer, _enc, cb) {
          size += chunk.length;
          if (size > historyCapacity) return cb(Error('The compressed archive exceeds 512 MiB.'));
          sha.update(chunk);
          cb(null, chunk);
        }
      }),
      output
    );
    zip.end();
    await writing;
    // The caller owns this descriptor until it hands the stream to the response or closes it on access loss.
    return { report, file: { handle: await open(path, 'r'), size, sha: sha.digest('hex') } };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw Error('A file in this channel is unavailable.');
    throw error;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
