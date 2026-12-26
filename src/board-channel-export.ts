import { temporaryDirectory } from './temporary-directory.js';
import { sha256Hex, sha256Json } from './digest.js';
import type { BoardEventView, MessageView } from '@vercel/board';
import { writeHashedStream } from './bounded-stream.js';
import { createReadStream, createWriteStream } from 'node:fs';
import { open, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { ZipFile } from 'yazl';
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
type Archive = ImportedArchive & { directory: string };
type API = <T>(path: string) => Promise<T>;
type Scope = {
  source: Source;
  live: MessageView[];
  times: Map<string, number>;
  actorName: (principal: string) => string;
  upload: (id: string) => { actor: string; created: number } | null;
  file: (message: string, id: string) => Promise<Response>;
};
const seconds = (iso: string) => Date.parse(iso) / 1000;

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

export async function* channelMessagePages(api: API, path: string) {
  const query = new URLSearchParams({channel:path,limit:'200',after:'0'});
  for (;;) {
    const page=await api<{messages:MessageView[];cursor:string}>('/messages?'+query);
    if(page.messages.some(msg=>msg.channel!==path)) throw new Error('Board returned a message from another channel.');
    yield page.messages.filter(msg=>!msg.deleted);
    if(page.messages.length<200) return;
    if(query.get('after')===page.cursor) throw new Error('The Board history cursor stopped advancing.');
    query.set('after',page.cursor);
  }
}

export async function exportMessages(api:API,path:string) {
  const messages:MessageView[]=[];
  for await(const page of channelMessagePages(api,path)){
    messages.push(...page);
    if(messages.length > historyLimits.messages) throw new Error('msgboard supports up to 10,000 messages in a channel transfer.');
  }
  return messages;
}

export async function visitChannelEvents(api: API, channel: string, visit: (event: BoardEventView) => void, mentions?: string) {
  const query = new URLSearchParams({ channel, all: '1', after: '0', wait: '0' });
  if (mentions !== undefined) query.set('mentions', mentions);
  for (;;) {
    const page = await api<{ events: BoardEventView[]; cursor: string }>('/events?' + query);
    for (const event of page.events) visit(event);
    if (page.cursor === query.get('after')) return;
    query.set('after', page.cursor);
  }
}

export async function exportReactionTimes(api: API, path: string, live: MessageView[]) {
  const ids = new Set(live.filter(message => Object.keys(message.reactions).length).map(message => message.id));
  const result = new Map<string, number>();
  if (ids.size) {await visitChannelEvents(api, path, event => {
    if ((event.type !== 'reaction.added' && event.type !== 'reaction.removed') || !ids.has(event.payload.id)) return;
    const { id, by, emoji } = event.payload;
    const key = JSON.stringify([id, by.actor, reactionName(emoji)]);
    if (event.type === 'reaction.removed') result.delete(key);
    else if (!result.has(key)) result.set(key, seconds(event.createdAt));
  });}
  return result;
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
  throw new Error('The message IDs exceed the portable numeric range.');
}

async function snapshot(scope: Scope, archive: Archive | undefined, scratch: string) {
  const m = visibleArchive(scope.source, archive);
  const { live, times } = scope;
  if (m.messages.length + live.length > historyLimits.messages)
    {throw new Error('msgboard supports up to 10,000 messages in a channel transfer.');}
  const handles = new Set(m.principals.map((p) => p.external_id.toLowerCase()));
  const actors = new Map<string, number>();
  const personIds = new Set(m.principals.map((p) => p.id));
  let nextPerson = Math.max(0, ...personIds);
  function person(actor: string) {
    const existing = actors.get(actor);
    if (existing !== undefined) return existing;
    const base = /^[a-z0-9][a-z0-9_.:@/-]{0,100}$/i.test(actor) ? 'diswarm.' + actor : 'diswarm.' + sha256Hex(actor);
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
  const blobs = new Set<string>();
  let total = 0;
  async function stage(input: Readable, size: number, expected?: string) {
    const dest = join(scratch, 'incoming');
    const { size: length, sha } = await writeHashedStream(input, createWriteStream(dest, { flags: 'wx', mode: 0o600 }),
      Math.min(size, historyCapacity), 'Channel files exceed transfer limits.');
    if (size !== length || (expected && sha !== expected)) throw new Error('A channel file changed during export.');
    if (blobs.has(sha)) await rm(dest);
    else {
      if (total + size > historyCapacity) throw new Error('Channel files exceed transfer limits.');
      await rename(dest, join(scratch, sha));
      blobs.add(sha);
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
    const id = Number(msg.id) + offset;
    const parent = msg.replyTo ?? msg.re;
    const replyTo = parent ? ids.get(parent) : null;
    if (replyTo === undefined)
      {throw new Error('A visible reply has an unavailable parent. msgboard requires its reply chain.');}
    const created_at = seconds(msg.createdAt);
    const sender_id = person(scope.actorName(msg.by.actor));
    const attachments: string[] = [];
    for (const f of msg.attachments) {
      let ref = nativeFiles.get(f.id);
      if (!ref) {
        if (used.size + m.storage_files.length >= historyLimits.files || f.size > historyLimits.attachmentBytes)
          {throw new Error('Channel files exceed msgboard limits.');}
        const base = 'att_diswarm_' + f.id;
        ref = base;
        for (let i = 1; used.has(ref); i++) ref = base + '_' + i;
        const response = await scope.file(msg.id, f.id);
        if (!response.ok || !response.body) throw new Error('A published Board attachment is unavailable.');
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
      reply_to: replyTo,
      thread_id: msg.re ? ids.get(msg.re) : null
    });
    for (const [name, people] of Object.entries(msg.reactions)) {
      const emoji = reactionDisplay(reactionName(name));
      if (/[\sA-Za-z0-9]/u.test(emoji)) throw new Error('msgboard cannot represent the Board reaction ' + name + '.');
      for (const actor of [...people].sort()) {
        const when = times.get(JSON.stringify([msg.id, actor, reactionName(name)]));
        if (when === undefined) throw new Error('The original Board reaction date is unavailable.');
        m.reactions.push({ message_id: id, principal_id: person(scope.actorName(actor)), emoji, created_at: when });
      }
    }
  }
  const manifest = channelManifest(m);
  const bytes = Buffer.from(JSON.stringify(manifest));
  if (bytes.length > historyLimits.manifestBytes || bytes.length + total > historyCapacity)
    {throw new Error('Channel history exceeds msgboard limits.');}
  return { bytes, blobs, digest: sha256Hex(bytes), counts: bundleCounts(manifest), unavailableUploadDates };
}

export async function exportChannel(scope: Scope, archive: Archive | undefined, actor: string, confirmation?: string) {
  await using dir = await temporaryDirectory(join(tmpdir(), 'diswarm-export-'));
  try {
    const { bytes, blobs, digest, counts, unavailableUploadDates } = await snapshot(scope, archive, dir.path);
    const expected = sha256Json([scope.source, actor, digest]);
    const report = { source: scope.source, counts, expected, digest, unavailableUploadDates };
    if (confirmation === undefined) return { report };
    if (confirmation !== expected) throw new Error('This channel or actor changed. Preview the current export first.');
    const zip = new ZipFile();
    const options = { mtime: new Date(2000, 0, 1), forceDosTimestamp: true, mode: 0o100600 };
    zip.addBuffer(bytes, 'manifest.json', options);
    for (const sha of blobs) zip.addFile(join(dir.path, sha), 'blobs/' + sha, options);
    const path = join(dir.path, 'channel.zip');
    const output = createWriteStream(path, { mode: 0o600 });
    zip.on('error', (e) => output.destroy(e));
    const writing = writeHashedStream(zip.outputStream, output, historyCapacity, 'The compressed archive exceeds 512 MiB.');
    zip.end();
    const receipt = await writing;
    // The caller owns this descriptor until it hands the stream to the response or closes it on access loss.
    return { report, file: { handle: await open(path, 'r'), ...receipt } };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('A file in this channel is unavailable.');
    throw error;
  }
}
