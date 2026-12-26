import { cursorPage } from './pagination.js';
import type { MessageView } from '@vercel/board';
import { profileActor } from './board-profiles.js';
import { decodeBoardActor } from './board-authority.js';
import type { SpaceCore } from './board-spaces-core.js';
import { use, useChannel } from './board-spaces-access.js';
import { channelAccess, exactMessage } from './board-spaces-native.js';
import { denied, display, type Scoped, type SpaceReader } from './board-spaces-types.js';

export type HistoryArgs = { reader: SpaceReader; name: string; path: string; after?: string };
export type ThreadArgs = { reader: SpaceReader; name: string; path: string; selected: string; after?: string };
export type SearchArgs = { reader: SpaceReader; name: string; path: string; query: string; after?: string };
type Receipt = ReturnType<SpaceCore['imported']['receipt']>;

function publicAvatar(message: MessageView) {
  const avatar = message.by.profile && message.author?.avatar ? URL.parse(message.author.avatar) : null;
  return avatar?.protocol === 'https:' && !avatar.username && !avatar.password ? avatar.href : undefined;
}
export function messageAuthor(core: SpaceCore, message: MessageView) {
  const actor = decodeBoardActor(message.by.principal);
  const local = !message.deleted && actor !== undefined && profileActor(actor);
  const publicImage = publicAvatar(message);
  const via = message.by.profile;
  return {
    author: local && via ? actor + ' via ' + via : display(message.by.actor),
    participant: local ? { actor, picture: core.board.profiles.pictures.metadata(actor), via, ...(publicImage ? {avatar:publicImage} : {}) } : undefined
  };
}
function checkHistoryCursor(archive: Receipt, after: string, archiveCursor: RegExpExecArray | null) {
  if (archive ? after.startsWith('h') && !archiveCursor : after.startsWith('h:')) throw new Error('Invalid history cursor.');
}
type Older = { archive: Receipt; after: string; archiveCursor: RegExpExecArray | null; shown: number };
function olderRows(core: SpaceCore, { space }: Scoped, path: string, { archive, after, archiveCursor, shown }: Older) {
  if (!archive || (after && after !== '0' && !archiveCursor)) return [];
  const from = after ? Number(archiveCursor?.[1] ?? 0) : null;
  return core.imported.page(space.id, path, { after: from, limit: after ? 4 : 3 - shown });
}
function historyCheckpoint(at: Omit<Older, 'shown'>, shown: number, last: string, head: string) {
  // The native head can include later events from other channels.
  const atHead = !at.archive && (!at.after || shown < 3);
  return atHead ? head : last;
}
export async function historyIn(core: SpaceCore, scope: Scoped, path: string, after = '') {
  const { api, space } = scope;
  await channelAccess(api, path);
  const archive = core.imported.receipt(space.id, path);
  const archiveCursor = /^h:([0-9]{1,5})$/.exec(after);
  checkHistoryCursor(archive, after, archiveCursor);
  const query = new URLSearchParams({ channel: path, limit: after ? '4' : '3' });
  if (after) query.set('after', archiveCursor ? '0' : after);
  const { messages, cursor } = await api<{ messages: MessageView[]; cursor: string }>('/messages?' + query);
  const rows = [
    ...olderRows(core, scope, path, { archive, after, archiveCursor, shown: messages.length }),
    ...messages.map(m => ({ cursor: m.id, value: {
      id: m.id, ...messageAuthor(core, m), channel: m.channel, text: m.text, replyTo: m.replyTo
    } }))
  ];
  const { items, next } = cursorPage(rows, 3, row => row.cursor);
  const checkpoint = historyCheckpoint({ archive, after, archiveCursor }, items.length, items.at(-1)?.cursor ?? (archiveCursor ? after : cursor), cursor);
  return { items: items.map(row => row.value), next, checkpoint,
    ...(archive && { archive: true, document: archive.document === 'import current source document' }) };
}
export function history(core: SpaceCore, { reader, name, path, after = '' }: HistoryArgs) {
  return use(core, { reader, name, mode: 'read' }, (scope) => historyIn(core, scope, path, after));
}
export function searchHistory(core: SpaceCore, { reader, name, path, query, after = '' }: SearchArgs) {
  if (!query.trim() || query.length > 300 || (after && !/^h:[0-9]{1,5}$/.test(after)))
    {throw new Error('Supply up to 300 search characters and a returned archive cursor.');}
  return useChannel(core, { reader, name, path, mode: 'read', rights: [] }, async ({ space }) => {
    const rows = core.imported.page(space.id, path, { after: Number(after.slice(2)) || 0, limit: 4, search: query.trim() });
    const { items, next } = cursorPage(rows, 3, row => row.cursor);
    return { items: items.map(({ value: { id, author, text, channel } }) => ({ id, author, text, channel })), next };
  });
}
export function threads(core: SpaceCore, { reader, name, path, after: cursor }: HistoryArgs) {
  return useChannel(core, { reader, name, path, mode: 'read', rights: [] }, async ({ api, space }) => {
    const archived = () => core.imported.threadsPage(space.id, path, Number.MAX_SAFE_INTEGER);
    if (cursor?.startsWith('h:')) {
      if (!/^h:[0-9]{1,15}$/.test(cursor)) throw new Error('Invalid thread list cursor.');
      return core.imported.threadsPage(space.id, path, Number(cursor.slice(2)) || Number.MAX_SAFE_INTEGER);
    }
    const query = new URLSearchParams({ channel: path, limit: '3', ...(cursor ? { before: cursor } : {}) });
    const page = await api<{ threads: Array<{ message: MessageView }>; older?: string | null }>('/threads?' + query);
    if (!page.threads.length) return archived();
    await core.readPositions.sync(space.id, core.nativeDir(space.id));
    const items = page.threads.map(({ message: m }) => ({
      id: m.id,
      text: m.deleted ? '(message removed)' : m.text,
      author: messageAuthor(core, m).author,
      ...core.readPositions.threadCounts(space.id, path, m.id)
    }));
    return { items, next: page.older ?? (archived().items.length ? 'h:0' : null) };
  });
}
function threadQuery(root: string, after?: string) {
  if (after && after !== 'latest' && !/^[1-9][0-9]{0,14}$/.test(after)) throw new Error('Invalid thread cursor.');
  return new URLSearchParams(after === 'latest' ? { limit:'3' } : { after: after || root, limit: '4' });
}
export function thread(core: SpaceCore, { reader, name, path, selected, after }: ThreadArgs) {
  return useChannel(core, { reader, name, path, mode: 'read', rights: [] }, async ({ api, space }) => {
    if (selected.startsWith('h')) {
      const archived = core.imported.threadPage(space.id, path, selected, after);
      if (!archived) throw denied();
      return archived;
    }
    const focus = await exactMessage(api, path, selected, true);
    const root = focus.re ?? focus.id;
    const query = threadQuery(root, after);
    const page = await api<{ message: MessageView; replies: MessageView[] }>('/messages/' + root + '?' + query);
    const overview = (m: MessageView) => ({
      id: m.id,
      ...messageAuthor(core, m),
      text: m.deleted ? '(message removed)' : m.text,
      replyTo: m.replyTo ?? m.re,
      deleted: m.deleted
    });
    const { items, next } = cursorPage(page.replies, 3, reply => reply.id);
    await core.readPositions.sync(space.id, core.nativeDir(space.id));
    return {
      root: overview(page.message), items: items.map(overview), next,
      ...core.readPositions.threadCounts(space.id, path, root),
      parent: focus.replyTo ?? focus.re,
      removed: focus.deleted,
      imported: false
    };
  });
}
