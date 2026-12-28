import { expect, test } from 'bun:test';
import { join } from 'node:path';
import type { REST } from 'discord.js';
import { chatDevice } from '../scripts/swarm-chat-fixture.js';
import { verifyForumChannelGroups } from '../scripts/swarm-channel-groups-fixture.js';
import { DiscordAdapter } from '../src/discord.js';
import { alice, bob, config, fixture, forum } from './board-navigation-fixture.js';

const options = { boardSpaces: true, boardOperatorUserIds: [alice] };
test('two mobile devices group a later channel, preserve collapse, and lose access on the same task', async () => {
  const f = fixture(undefined, options);
    const name = 'groups';
  try {
    const task = f.root('Review private navigation', '81');
    await f.board.spaces!.create({ member: alice }, name);
    const { agent } = await f.run('pair', alice, 'review', '--credential-file', join(f.dir, 'replacement-agent.key'));
    const rest = { get: async () => [{ id: '1', content: 'public' }] } as unknown as REST;
    const result = await verifyForumChannelGroups({
      board: f.board,
      store: f.store,
      config: { ...config, ...options, stateDir: f.dir },
      rest,
      post: '81',
      member: alice,
      agent,
      name,
      task: task.id,
    });
    expect(result).toMatchObject({
      nativePage: 2,
      homePage: 1,
      originalReviewerDenied: true,
      visibleBefore: 1,
      visibleAfter: 0,
      secondDeviceCollapsed: true,
      staleAccessDenied: true
    });
    await f.restart();
    const layout = await f.board.spaces!.channelLayout(alice, name);
    expect(layout.groups).toEqual([{ id: result.group, name: result.title, collapsed: false, channels: [] }]);
    expect(layout.version).toBe(result.version);
    expect(layout.ungrouped).not.toContain(result.path);
  } finally {
    await f.close();
  }
});

test('multi-page layouts preserve member order on restart and reject stale or cross-member controls', async () => {
  const f = fixture(undefined, options);
    const viewer = { member: alice };
    const name = 'projects';
  try {
    const space = () => f.board.spaces!;
    await space().create(viewer, name);
    const paths = Array.from({ length: 105 }, (_, index) => 'work/p' + String(index).padStart(3, '0'));
    for (const path of paths) await space().channel({ reader: viewer, name, path, privateChannel: false, request: path });
    await space().grant({ reader: viewer, name, pattern: '*', target: 'discord:' + bob, rights: 'reader', request: 'bob-reader' });
    const read = () => space().channelLayout(bob, name);
    const edit = async (change: import('../src/board-channel-groups.js').LayoutChange) =>
      space().channelLayout(bob, name, { change, version: (await read()).version, request: crypto.randomUUID() });
    expect((await read()).ungrouped).toEqual(paths);
    const seed = { change: { action: 'create' as const, name: 'My group' }, version: 0, request: 'lost-ack' };
    const [group] = (await space().channelLayout(bob, name, seed)).groups;
    expect((await space().channelLayout(bob, name, seed)).groups).toEqual([group!]);
    const second = (await edit({ action: 'create', name: 'Another' })).groups[1]!;
    const changed = await Promise.allSettled([
      space().channelLayout(bob, name, {
        version: 2,
        request: 'first device',
        change: { action: 'rename', group: group!.id, name: 'First' }
      }),
      space().channelLayout(bob, name, {
        version: 2,
        request: 'second device',
        change: { action: 'rename', group: group!.id, name: 'Second' }
      })
    ]);
    expect(changed.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    await edit({ action: 'move-group', group: second.id, direction: -1 });
    expect((await read()).groups[0]?.id).toBe(second.id);
    const tail = paths.at(-1)!;
      const neighbor = paths.at(-2)!;
    expect((await edit({ action: 'move-channel', path: tail, direction: -1 })).ungrouped.slice(-2)).toEqual([
      tail,
      neighbor
    ]);
    for (const path of [tail, neighbor]) await edit({ action: 'assign', path, destination: group!.id });
    expect((await edit({ action: 'move-channel', path: neighbor, direction: -1 })).groups[1]!.channels).toEqual([
      neighbor,
      tail
    ]);
    await edit({ action: 'assign', path: tail, destination: second.id });
    await edit({ action: 'collapse', group: second.id, collapsed: true });
    const boardConfig = { ...config, ...options, stateDir: f.dir };
    const adapter = new DiscordAdapter(boardConfig, f.store, f.board);
    const device = (member: string) =>
      chatDevice({ invoke: (i) => adapter['interact'](i), guild: config.guildId, forum, channel: forum, owner: member });
    const phone = device(bob);
    const panel = await phone({ command: 'space', strings: { board: name } });
    const main = await phone({ button: panel.control('My channels') });
    const next = await phone({ button: main.control('Next') });
    const otherPhone = device(bob);
    const otherBoard = await otherPhone({ command: 'space', strings: { board: name } });
    const samePage = await otherPhone({ button: otherBoard.control('My channels') });
    expect(samePage.content).toBe(next.content);
    const stranger = await device(alice)({ button: main.control('New group') });
    expect(stranger.modal).toBeUndefined();
    expect((await space().channelLayout(alice, name)).groups).toEqual([]);
    await f.restart();
    expect((await read()).homePage).toBe(1);
    expect((await read()).groups[0]).toMatchObject({ id: second.id, channels: [tail], collapsed: true });
    await edit({ action: 'remove', group: second.id });
    await edit({ action: 'assign', path: neighbor, destination: null });
    expect((await read()).ungrouped.slice(-2)).toEqual([tail, neighbor]);
    await expect(edit({ action: 'assign', path: 'missing/channel', destination: group!.id })).rejects.toThrow(
      'unavailable'
    );
    await expect(edit({ action: 'rename', group: group!.id, name: '   ' })).rejects.toThrow('group name');
    f.access(async () => false);
    await expect(read()).rejects.toThrow('unavailable');
  } finally {
    await f.close();
  }
}, 60000);

test('moving a visible channel preserves hidden slots in a saved group and in ungrouped ranks', async () => {
  const { personalChannels } = await import('../src/board-channel-groups.js');
  const f = fixture(undefined, options);
  try {
    const paths = new Set(['a', 'b', 'c', 'x', 'y', 'z']);
    const saved = { groups: [{ id: 'g', name: 'Group', channels: ['a', 'b', 'c'], collapsed: false }], ranks: [] };
    f.store.db.query('INSERT INTO board_channel_layouts(space,member,version,data,request,operation) VALUES(?,?,?,?,?,?)')
      .run('older', bob, 1, JSON.stringify(saved), 'old', '');
    const visible = new Set(['a', 'c', 'x', 'z', 'y']); const archived = new Set(['y']);
    const edit = (version: number, change: import('../src/board-channel-groups.js').LayoutChange) =>
      personalChannels(f.store, 'older', bob, { readable: visible, edit: { version, change, request: String(version) }, archived });
    edit(1, { action: 'archive-filter', hide: true });
    expect(edit(2, { action: 'move-channel', path: 'c', direction: -1 }).groups[0]?.channels).toEqual(['c', 'a']);
    expect(edit(3, { action: 'move-channel', path: 'z', direction: -1 }).ungrouped).toEqual(['z', 'x']);
    const restored = personalChannels(f.store, 'older', bob, { readable: paths });
    expect(restored.groups[0]?.channels).toEqual(['c', 'b', 'a']);
    expect(restored.ungrouped).toEqual(['z', 'y', 'x']);
  } finally {
    await f.close();
  }
});

test('group limits reject an edit atomically and group removal frees channel capacity', async () => {
  const { personalChannels } = await import('../src/board-channel-groups.js');
  const f = fixture(undefined, options);
  try {
    const paths = new Set(Array.from({ length: 1001 }, (_, i) => 'work/c' + i));
    const edit = (change: import('../src/board-channel-groups.js').LayoutChange, version: number) =>
      personalChannels(f.store, 'size-fixture', bob, { readable: paths, edit: { change, version, request: crypto.randomUUID() } });
    let version = 0;
    const group = edit({ action: 'create', name: 'Full group' }, version++).groups[0]!.id;
    for (let i = 1; i < 50; i++) edit({ action: 'create', name: 'Group ' + i }, version++);
    expect(() => edit({ action: 'create', name: 'Overflow' }, version)).toThrow('50 groups');
    for (let i = 0; i < 1000; i++) edit({ action: 'assign', path: 'work/c' + i, destination: group }, version++);
    expect(() => edit({ action: 'assign', path: 'work/c1000', destination: group }, version)).toThrow('1,000 channels');
    const hidden = personalChannels(f.store, 'size-fixture', bob, { readable: new Set(['work/c1000']) });
    expect(hidden.version).toBe(version);
    expect(hidden.groups[0]!.channels).toEqual([]);
    expect(hidden.ungrouped).toEqual(['work/c1000']);
    expect(edit({ action: 'remove', group }, version++).ungrouped.length).toBe(1001);
    expect(edit({ action: 'create', name: 'Replacement' }, version).groups.length).toBe(50);
  } finally {
    await f.close();
  }
});
