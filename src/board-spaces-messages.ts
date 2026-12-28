import { sha256Hex } from './digest.js';
import { channelReferences, messageLinks, type ReferenceLookup } from './board-references.js';
import type { BoardChannelHistory } from './board-channel-history.js';
import type { SpaceCore } from './board-spaces-core.js';
import { use, useChannel } from './board-spaces-access.js';
import { historyIn, messageAuthor } from './board-spaces-history.js';
import { channelAccess, exactMessage, publishedAttachment, readableChannels } from './board-spaces-native.js';
import { SpaceUnavailable, denied, type Scoped, type SpaceReader } from './board-spaces-types.js';

export type MessageArgs = { reader: SpaceReader; name: string; path: string; id: string };
export type ReferenceArgs = { reader: SpaceReader; name: string; path: string; id: string; after?: string };
export type OpenReferenceArgs = { reader: SpaceReader; name: string; path: string; id: string; key: string };
export type FileArgs = { reader: SpaceReader; name: string; path: string; messageId: string; fileId: string };
export type DownloadArgs = FileArgs & { post?: string; limit?: number };

async function messageIn(core: SpaceCore, { api, space }: Scoped, path: string, id: string) {
  if (id.startsWith('h')) {
    await channelAccess(api, path);
    const msg = core.imported.message(space.id, path, id);
    if (!msg) throw denied();
    return msg;
  }
  const found = await exactMessage(api, path, id);
  return {
    id,
    channel: path,
    ...messageAuthor(core, found),
    text: found.text,
    labels: found.labels,
    thread: found.re ?? found.id,
    replyTo: found.replyTo ?? found.re,
    attachments: found.attachments,
    schedule: found.schedule,
    blocks: found.blocks
  };
}
type Source = Awaited<ReturnType<typeof messageIn>>;

async function nativeTarget(scope: Scoped, id: string) {
  try {
    const found = await exactMessage(scope.api, undefined, id);
    return { path: found.channel, message: found.id };
  } catch (error) {
    if (error instanceof SpaceUnavailable) return undefined;
    throw error;
  }
}
function links(core: SpaceCore, scope: Scoped, src: Source) {
  const origin = 'source' in src ? src.source : undefined;
  const refs = channelReferences(src.text, origin?.board_url);
  const page = (lookup: ReferenceLookup) => messageLinks(refs,
    [scope.space.id, scope.who.actor, src.channel, src.id, sha256Hex(src.text)], src.channel, lookup);
  if (origin) {
    let archived: ReturnType<BoardChannelHistory['related']> | undefined;
    const related = () => archived ??= readableChannels(scope.api).then(paths => core.imported.related(scope.space.id, origin, paths));
    return page({
      channels: async () => (await related()).channels,
      message: async id => (await related()).message(id, src.channel)
    });
  }
  return page({
    channels: async () => new Map([...(await readableChannels(scope.api))].map(path => [path, [path]])),
    message: id => nativeTarget(scope, id)
  });
}
async function messageWithLinks(core: SpaceCore, scope: Scoped, path: string, id: string) {
  const found = await messageIn(core, scope, path, id);
  return { ...found, references: await links(core, scope, found).page() };
}
export function message(core: SpaceCore, { reader, name, path, id }: MessageArgs) {
  return use(core, { reader, name, mode: 'read' }, scope => messageWithLinks(core, scope, path, id));
}
export function references(core: SpaceCore, { reader, name, path, id, after }: ReferenceArgs) {
  return use(core, { reader, name, mode: 'read' }, async scope =>
    links(core, scope, await messageIn(core, scope, path, id)).page(after));
}
export async function channelRights(core: SpaceCore, { api, space }: Scoped, path: string) {
  return {
    ...(await channelAccess(api, path)),
    boardId: space.id,
    archived: core.archives.state(space.id, path).archived
  };
}
export function openReference(core: SpaceCore, { reader, name, path, id, key }: OpenReferenceArgs) {
  if (!key) throw new Error('This reference is unavailable. Reopen the source message.');
  return use(core, { reader, name, mode: 'read' }, async scope => {
    const source = await messageIn(core, scope, path, id);
    const target = await links(core, scope, source).open(key);
    const rights = await channelRights(core, scope, target.path);
    return target.message
      ? { kind: 'message' as const, path: target.path, rights, message: await messageWithLinks(core, scope, target.path, target.message) }
      : { kind: 'channel' as const, path: target.path, rights, history: await historyIn(core, scope, target.path) };
  });
}
export function download(core: SpaceCore, { reader, name, path, messageId, fileId, post, limit = Infinity }: DownloadArgs) {
  return use(core, { reader, name, mode: 'read' }, async (scope) => {
    const { api, who, space } = scope;
    if (messageId.startsWith('h')) {
      await channelAccess(api, path);
      const file = await core.imported.download(space.id, path, { messageId, fileId }, limit);
      await core.requirePostRead(who.member, post);
      return file;
    }
    const { file, response } = await publishedAttachment(scope, path, messageId, fileId);
    if (!response.ok) throw denied();
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length !== file.size) throw new Error('The stored file size differs from its message.');
    await core.requirePostRead(who.member, post);
    return { name: file.name, bytes };
  });
}
export async function fileResponse(core: SpaceCore, args: FileArgs) {
  const { reader, name, path, messageId, fileId } = args;
  if (messageId.startsWith('h')) {
    return useChannel(core, { reader, name, path, mode: 'read', rights: [] }, ({ space }) =>
      core.imported.fileResponse(space.id, path, messageId, fileId));
  }
  const { bytes } = await download(core, args);
  return new Response(bytes, {
    headers: {
      'content-type': 'application/octet-stream',
      'content-length': String(bytes.length),
      'x-diswarm-sha256': sha256Hex(bytes)
    }
  });
}
