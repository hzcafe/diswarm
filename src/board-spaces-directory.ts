import { collectVisible, cursorPage, scanRows } from './pagination.js';
import type { ChannelView } from '@vercel/board';
import { personalChannels, type LayoutEdit } from './board-channel-groups.js';
import type { SpaceCore } from './board-spaces-core.js';
import { mount, readerActor, sealed, use } from './board-spaces-access.js';
import { native, readableChannels } from './board-spaces-native.js';
import {
  boardName, canReadBoard, exact, requireSameReader,
  type Me, type Space, type SpaceReader, type Who
} from './board-spaces-types.js';

async function visibleSpace(core: SpaceCore, who: Who, space: Space, unavailableOwned: string[]) {
  const visible = await mount(core, space, async authority => {
    await sealed(space, authority);
    const me = await native<Me>(authority, who.actor, '/me');
    return canReadBoard(me);
  }, { readerActor: readerActor(who) }).catch(() => {
    if (who.actor === space.owner && unavailableOwned.length < 12) unavailableOwned.push(space.name);
    return false;
  });
  return visible ? { name: space.name, id: space.id, epoch: core.policyEpoch.get(space.id) } : undefined;
}

// Filter by the caller's actual native grants, including callers with only a subtree grant.
export async function list(core: SpaceCore, reader: SpaceReader, after = '') {
  const who = await core.check(reader, 'read');
  const unavailableOwned: string[] = [];
  const query = core.store.db.query<Space, [string, string, number]>(
    'SELECT id,name,owner,ready FROM board_spaces WHERE forum=? AND name>? AND ready=1 ORDER BY name LIMIT ?');
  const rows = scanRows(after ? boardName(after) : '', 32, (cursor, limit) => query.all(core.forum, cursor, limit), space => space.name);
  const found = await collectVisible(rows, 13, space =>
    core.serial(space.name, () => visibleSpace(core, who, space, unavailableOwned)));
  requireSameReader(who, await core.check(reader, 'read'));
  if (found.some((s) => s.epoch !== core.policyEpoch.get(s.id)))
    {throw new Error('Board access changed during discovery. Refresh the list.');}
  const { items, next } = cursorPage(found, 12, row => row.name);
  return {
    items: items.map(({ name, id }) => ({ name, id })), next,
    unavailableOwned
  };
}
export function info(core: SpaceCore, reader: SpaceReader, name: string) {
  return use(core, { reader, name, mode: 'read' }, async ({ space, me, who }) => ({
    name: space.name,
    id: space.id,
    actor: who.actor,
    can: Object.fromEntries(Object.entries(me.can).filter(([, rights]) => rights.includes('read'))),
    authority: '@vercel/board@0.57.0'
  }));
}
export function channels(core: SpaceCore, reader: SpaceReader, name: string, page: { prefix?: string; after?: string }) {
  const { prefix = '', after = '' } = page;
  if (prefix.length > 501) throw new Error('Use a channel prefix of up to 501 characters.');
  if (prefix) exact(prefix.replace(/\/$/, ''));
  const query = new URLSearchParams({ limit: '12', ...(prefix ? { prefix } : {}), ...(after ? { after } : {}) });
  return use(core, { reader, name, mode: 'read' }, async ({ api, space }) => {
    const found = await api<{ channels: ChannelView[]; next: string | null }>('/channels?' + query);
    const items = found.channels.map(c => c.path);
    return { items, next: found.next, archived: items.filter(path => core.archives.state(space.id, path).archived) };
  });
}
export function channelLayout(core: SpaceCore, member: string, name: string, view: { edit?: LayoutEdit; homePage?: number }) {
  const { edit, homePage } = view;
  if (homePage !== undefined && (!Number.isSafeInteger(homePage) || homePage < 0)) throw new Error('Reopen My channels.');
  return use(core, { reader: { member }, name, mode: 'read' }, async ({ space, api }) => {
    const paths = await readableChannels(api);
    await core.check({ member }, 'read');
    const layout = personalChannels(core.store, space.id, member, { readable: paths, edit, archived: core.archives.paths(space.id) });
    const key = 'channel-layout-page:' + space.id + ':' + member;
    if (homePage !== undefined) core.store.setMeta(key, String(homePage));
    return { ...layout, homePage: homePage ?? (Number(core.store.getMeta(key)) || 0) };
  });
}
