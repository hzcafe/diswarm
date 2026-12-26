import { temporaryDirectory } from './temporary-directory.js';
import { sha256Json } from './digest.js';
import type { BoardEventView, MessageView } from '@vercel/board';
import { writeHashedStream } from './bounded-stream.js';
import { createWriteStream } from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ZipFile } from 'yazl';
import { reactionName } from './board-emoji.js';
import { historyCapacity, historyLimits } from './msgboard-bundle.js';
import { seconds, snapshot, type Archive, type Scope } from './board-channel-snapshot.js';

export { visibleArchive } from './board-channel-snapshot.js';
type API = <T>(path: string) => Promise<T>;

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
    const writing = writeHashedStream(zip.outputStream, output, { limit: historyCapacity, tooLarge: 'The compressed archive exceeds 512 MiB.' });
    zip.end();
    const receipt = await writing;
    // The caller owns this descriptor until it hands the stream to the response or closes it on access loss.
    return { report, file: { handle: await open(path, 'r'), ...receipt } };
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') throw new Error('A file in this channel is unavailable.', { cause: error });
    throw error;
  }
}
