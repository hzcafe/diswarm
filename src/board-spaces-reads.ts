import { cachedPermission } from './board-permissions.js';
import { collectVisible, cursorPage, scanRows } from './pagination.js';
import type { ReadCapture, ReadScope } from './board-channel-reads.js';
import type { SpaceCore } from './board-spaces-core.js';
import { use } from './board-spaces-access.js';
import { channelAccess, exactMessage, existingChannel, readable, readableChannels } from './board-spaces-native.js';
import type { Scoped, SpaceReader } from './board-spaces-types.js';

export type MentionsArgs = { reader: SpaceReader; name: string; path?: string; cursor?: string };
export type UnreadArgs = { reader: SpaceReader; name: string; path?: string; message?: string; after?: string };
export type FollowArgs = { reader: SpaceReader; name: string; path: string; message: string; follow: boolean };
export type OpenMentionArgs = { reader: SpaceReader; name: string; path: string; id: string; version: number };

export function mentions(core: SpaceCore, { reader, name, path, cursor }: MentionsArgs) {
  if (cursor && (!/^[1-9]\d*$/.test(cursor) || !Number.isSafeInteger(Number(cursor))))
    {throw new Error('Use the mention cursor returned by the previous page.');}
  return use(core, { reader, name, mode: 'read' }, async (scope) => {
    if (path) await channelAccess(scope.api, path);
    await core.mentionRecords.sync(scope.space.id, core.nativeDir(scope.space.id));
    const rows = scanRows(cursor ? Number(cursor) : Number.MAX_SAFE_INTEGER, 16,
      (before, limit) => core.mentionRecords.page(scope.space.id, scope.who.actor, { channel: path, before, limit }), row => row.arrival);
    const visible = cachedPermission(channel => readable(async () => {
      await channelAccess(scope.api, channel);
      return true;
    }));
    const notices = await collectVisible(rows, 13, async row => await visible(row.path) ? row : undefined);
    const { items, next } = cursorPage(notices, 12, row => String(row.arrival));
    return { items: items.map(row => ({
      message: String(row.message), path: row.path, version: row.version, reason: row.reason,
      seen: !!row.seen, arrival: row.arrival, excerpt: row.excerpt
    })), next };
  });
}
async function readScope(scope: Scoped, path?: string, message?: string): Promise<ReadScope> {
  if (!path) return { paths: [...(await readableChannels(scope.api))] };
  if (!message) {
    await existingChannel(scope.api, path);
    return { paths: [path], path };
  }
  const m = await exactMessage(scope.api, path, message);
  if (m.re) await exactMessage(scope.api, path, m.re);
  return { paths: [path], path, root: Number(m.re ?? m.id) };
}
export function unread(core: SpaceCore, { reader, name, path, message, after }: UnreadArgs) {
  return use(core, { reader, name, mode: 'read' }, async (scope) => {
    if (after && path && !/^[1-9][0-9]{0,14}$/.test(after))
      {throw new Error('Use the unread cursor from the previous page.');}
    const selection = await readScope(scope, path, message);
    const { id } = scope.space;
    const { actor } = scope.who;
    const dir = core.nativeDir(id);
    const head = await core.readPositions.sync(id, dir);
    await core.mentionRecords.sync(id, dir);
    const capture: ReadCapture = { kind: 'channelReads', head, ...selection };
    const page = core.readPositions.unread(id, actor, capture, after);
    await core.check(reader, 'read');
    return {
      ...page,
      root: selection.root,
      subscription:
        selection.root === undefined ? undefined : core.readPositions.subscription(id, actor, selection.root),
      receipt: core.board.browser.save(actor, 'reads:' + id, capture)
    };
  });
}
export function markRead(core: SpaceCore, reader: SpaceReader, name: string, receipt: string) {
  return use(core, { reader, name, mode: 'read' }, async (scope) => {
    const { id } = scope.space;
    const { actor } = scope.who;
    const c = core.board.browser.load(actor, 'reads:' + id, receipt, 'Reopen the unread view.', 'channelReads');
    const current = await readScope(scope, c.path, c.root?.toString());
    const head = await core.readPositions.sync(id, core.nativeDir(id));
    if (head < c.head) throw new Error('This read receipt belongs to a newer Board. Restore the matching backup.');
    await core.check(reader, 'read');
    return core.readPositions.mark(id, actor, c, new Set(current.paths));
  });
}
export function followThread(core: SpaceCore, { reader, name, path, message, follow }: FollowArgs) {
  return use(core, { reader, name, mode: 'read' }, async (scope) => {
    const { root } = await readScope(scope, path, message);
    const head = await core.readPositions.sync(scope.space.id, core.nativeDir(scope.space.id));
    await core.check(reader, 'read');
    if (root === undefined) throw new Error('Choose a thread message to follow.');
    return core.readPositions.follow(scope.space.id, scope.who.actor, { root, follow, head });
  });
}
export function openMention(core: SpaceCore, { reader, name, path, id, version }: OpenMentionArgs) {
  return use(core, { reader, name, mode: 'read' }, async (scope) => {
    const found = await exactMessage(scope.api, path, id);
    await core.mentionRecords.sync(scope.space.id, core.nativeDir(scope.space.id));
    await core.check(reader, 'read');
    if (!core.mentionRecords.read(scope.space.id, scope.who.actor, { path, message: Number(id), version }))
      {throw new Error('This mention changed or is unavailable. Reopen My mentions.');}
    return { message: id, channel: path, text: found.text, seen: true };
  });
}
