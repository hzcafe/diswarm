import { expect, test } from 'bun:test';
import { join } from 'node:path';
import type { REST } from 'discord.js';
import { alice, bob, config, fixture, forum } from './board-navigation-fixture.js';
import { verifyForumChannelArchive } from '../scripts/swarm-channel-archive-fixture.js';
import { prepareHistory } from '../src/msgboard-bundle.js';
import type { openBoardAuthority } from '../src/board-authority.js';

type BoardAuthority = Awaited<ReturnType<typeof openBoardAuthority>>;

const options = { boardSpaces: true, boardOperatorUserIds: [alice] };
  const owner = { member: alice };
  const writer = { member: bob };

test('archive, show/hide, drop a due send and reopen through two Discord panels and a pre-existing SDK connection', async () => {
  const f = fixture(undefined, options);
  try {
    const task = f.root('Review archive behavior', '81');
      const { name } = await f.board.spaces!.create(owner, 'Private archive');
    const { agent } = await f.run(
      'pair',
      alice,
      'review-reader',
      '--credential-file',
      join(f.dir, 'replacement-agent.key')
    );
    const rest = { get: async () => [{ id: '1', content: 'public forum' }] } as unknown as REST;
    const receipt = await verifyForumChannelArchive({
      board: f.board,
      store: f.store,
      config: { ...config, ...options, stateDir: f.dir },
      rest,
      post: '81',
      owner: alice,
      name,
      task: task.id,
      agent,
      patch: Buffer.from('patch'),
      delaySeconds: 2,
    });
    await f.restart();
    const spaces = f.board.spaces!;
    expect(await spaces.channelInfo(owner, name, receipt.lane)).toMatchObject({
      archived: true,
      revision: 3,
      createdBy: 'discord:' + alice,
      canArchive: true
    });
    expect((await spaces.history({ reader: owner, name, path: receipt.lane })).items.map((m) => m.id)).toEqual([
      receipt.message,
      receipt.followup
    ]);
    expect((await spaces.download({ reader: owner, name, path: receipt.lane, messageId: receipt.message, fileId: receipt.file })).bytes.toString()).toBe(
      'patch'
    );
  } finally {
    await f.close();
  }
}, 20000);

test('native explicit and implicit creators, stale operations and private grants survive restart', async () => {
  const f = fixture(undefined, options);
    const b = () => f.board.spaces!;
    const name = 'archive provenance';
  try {
    await b().create(owner, name);
    const grant = await b().grant({ reader: owner, name, pattern: '*', target: 'discord:' + bob, rights: 'writer', request: 'delegate' });
    await b().channel({ reader: writer, name, path: 'explicit', privateChannel: false, request: 'created' });
    await b().post({ reader: owner, name, path: 'explicit', text: 'first message by a different author', request: 'first' });
    await b().post({ reader: writer, name, path: 'implicit', text: 'implicitly created', request: 'implicit' });
    await b().channel({ reader: owner, name, path: 'reader-written', privateChannel: false, request: 'opened' });
    await b().post({ reader: writer, name, path: 'reader-written', text: 'a reply cannot confer ownership', request: 'posted' });
    await b().channel({ reader: owner, name, path: 'private', privateChannel: true, request: 'private' });
    await f.restart();
    for (const path of ['explicit', 'implicit'])
      {expect(await b().channelInfo(writer, name, path)).toMatchObject({
        canArchive: true,
        createdBy: 'discord:' + bob
      });}
    expect(await b().channelInfo(writer, name, 'reader-written')).toMatchObject({
      canArchive: false,
      createdBy: 'discord:' + alice
    });
    await expect(b().changeArchive({ reader: writer, name, path: 'reader-written', expected: 0, archived: true, request: 'stolen' })).rejects.toThrow('unavailable');
    await expect(b().channelInfo(writer, name, 'private')).rejects.toThrow('unavailable');
    await expect(b().changeArchive({ reader: writer, name, path: 'unused', expected: 0, archived: true, request: 'phantom' })).rejects.toThrow('unavailable');
    const results = await Promise.allSettled(
      ['a', 'b'].map((key) => b().changeArchive({ reader: writer, name, path: 'explicit', expected: 0, archived: true, request: key }))
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const key = results[0]?.status === 'fulfilled' ? 'a' : 'b';
    await b().changeArchive({ reader: owner, name, path: 'explicit', expected: 1, archived: false, request: 'reopen' });
    expect(await b().changeArchive({ reader: writer, name, path: 'explicit', expected: 0, archived: true, request: key })).toMatchObject({
      archived: false,
      revision: 2
    });
    await expect(b().changeArchive({ reader: writer, name, path: 'implicit', expected: 0, archived: true, request: key })).rejects.toThrow('different channel');
    await b().changeArchive({ reader: writer, name, path: 'explicit', expected: 2, archived: true, request: 'new' });
    const group = (
      await b().channelLayout(bob, name, { change: { action: 'create', name: 'Mine' }, version: 0, request: 'group' })
    ).groups[0]!;
    await b().channelLayout(bob, name, {
      change: { action: 'assign', path: 'explicit', destination: group.id },
      version: 1,
      request: 'move'
    });
    const hidden = await b().channelLayout(bob, name, {
      change: { action: 'archive-filter', hide: true },
      version: 2,
      request: 'hide'
    });
    expect(hidden.groups[0]?.channels).toEqual([]);
    expect(hidden.archived).toEqual([]);
    expect((await b().channelLayout(alice, name)).ungrouped).toContain('explicit');
    await b().changeArchive({ reader: writer, name, path: 'explicit', expected: 3, archived: false, request: 'released' });
    expect((await b().channelLayout(bob, name)).groups[0]?.channels).toEqual(['explicit']);
    f.access(async (member, _channel, access) => member !== bob || access === 'read');
    expect((await b().channelInfo(writer, name, 'explicit')).canArchive).toBe(false);
    await expect(b().changeArchive({ reader: writer, name, path: 'explicit', expected: 4, archived: true, request: 'after-forum-loss' })).rejects.toThrow('unavailable');
    f.access(async () => true);
    await b().revoke({ reader: owner, name, id: grant.id, request: 'revoke-writer' });
    await expect(b().changeArchive({ reader: writer, name, path: 'explicit', expected: 4, archived: true, request: 'after-revoke' })).rejects.toThrow('unavailable');
    await expect(b().channelInfo(writer, name, 'explicit')).rejects.toThrow('unavailable');
  } finally {
    await f.close();
  }
});

test('archive fences a reviewed history import and a queued watcher reply, keeping sibling paths open', async () => {
  const f = fixture(undefined, options);
    const b = () => f.board.spaces!;
    const name = 'freeze';
    const lane = 'work';
    const child = 'work/child';
  try {
    await b().create(owner, name);
    await b().channel({ reader: owner, name, path: lane, privateChannel: false, request: 'root' });
    const manifest = await prepareHistory(
      f.dir,
      forum,
      join(import.meta.dir, 'fixtures', 'msgboard-public-channel.zip')
    );
    const draft = await b().transferHistory({ reader: owner, name, path: lane, digest: manifest.digest });
    const spec = { id: 'test', event: 'message.posted', label: '', reply: 'deferred reply' };
    const preview = await b().previewWatcher({ reader: owner, name, path: lane, input: spec });
    const watcher = await b().installWatcher({ reader: owner, name, path: lane, input: spec, expected: preview.expected, request: 'watch' });
    // Queue both operations on the named Board before its background watcher gets its turn.
    const source = b().post({ reader: owner, name, path: lane, text: 'start here', request: 'source' });
    const freeze = b().changeArchive({ reader: owner, name, path: lane, expected: 0, archived: true, request: 'freeze' });
    const [message] = await Promise.all([source, freeze]);
    expect((await b().transferHistory({ reader: owner, name, path: lane, digest: manifest.digest })).blockers.join(' ')).toContain('archived');
    await expect(b().transferHistory({ reader: owner, name, path: lane, digest: manifest.digest, confirmation: draft.expected })).rejects.toThrow('archived');
    const end = Date.now() + 9000;
    let effect;
    do {
      const view = await b().inspectWatcher({ reader: owner, name, path: lane, gen: watcher.generation });
      effect = view.effects.find((e) => e.source === message.id && e.acked);
      if (!effect) await Bun.sleep(60);
    } while (!effect && Date.now() < end);
    expect(effect).toMatchObject({ state: 'declined', reason: expect.stringContaining('archived') });
    expect((await b().history({ reader: owner, name, path: lane })).items.map((m) => m.id)).toEqual([message.id]);
    expect((await b().post({ reader: owner, name, path: child, text: 'sibling still open', request: 'sibling' })).channel).toBe(child);
    await expect(b().post({ reader: owner, name, path: lane, text: 'new post', request: 'blocked' })).rejects.toThrow('archived');
    expect((await b().post({ reader: owner, name, path: lane, text: 'start here', request: 'source' })).id).toBe(message.id);
    await expect(b().remindWatcher({ reader: owner, name, path: lane, gen: watcher.generation, delay: '2s', text: 'reminder', request: 'remind' })).rejects.toThrow(
      'archived'
    );
  } finally {
    await f.close();
  }
}, 18000);

test('a pending send survives archive, reopening and runner restart before delivery', async () => {
  const f = fixture(undefined, options);
    const name = 'reopened schedule';
    const path = 'delivery';
  try {
    await f.board.spaces!.create(owner, name);
    await f.board.spaces!.channel({ reader: owner, name, path, privateChannel: false, request: 'open' });
    const draft = { text: 'one delivery', at: new Date(Date.now() + 4000).toISOString(), noSync: true };
    const { id } = await f.board.spaces!.schedule({ reader: owner, name, path, re: undefined, draft, request: 'plan' });
    await f.board.spaces!.changeArchive({ reader: owner, name, path, expected: 0, archived: true, request: 'freeze' });
    await f.restart();
    await f.board.spaces!.changeArchive({ reader: owner, name, path, expected: 1, archived: false, request: 'release' });
    await f.restart();
    const end = Date.now() + 12000;
    let schedule;
    do {
      [schedule] = await f.board.spaces!.schedules({ reader: owner, name, path, re: undefined, all: true });
      if (schedule?.state !== 'pending') break;
      await Bun.sleep(100);
    } while (Date.now() < end);
    expect(schedule).toMatchObject({ id, state: 'done', sent: 1, canceled: null });
    if (!schedule?.last) throw new Error('The completed schedule did not record its delivered message.');
    expect((await f.board.spaces!.history({ reader: owner, name, path })).items.map((m) => m.id)).toEqual([schedule.last]);
  } finally {
    await f.close();
  }
}, 20000);

async function postHistory(native: Pick<BoardAuthority, 'request'>, n: number) {
  const r = await native.request('discord:' + alice, '/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ channel: 'history', text: String(n), noSync: true })
  });
  if (!r.ok) throw new Error(await r.text());
}

test('a late native channel retains its original creator across multiple index pages and Boards', async () => {
  const f = fixture(undefined, options);
    const name = 'paged origin';
    const path = 'late';
  try {
    const b = f.board.spaces!;
      const space = await b.create(owner, name);
    await b.grant({ reader: owner, name, pattern: '*', target: 'discord:' + bob, rights: 'writer', request: 'writer' });
    const { openBoardAuthority } = await import('../src/board-authority.js');
    const native = await openBoardAuthority(join(f.dir, 'board', 'spaces', forum, space.id));
    try {
      for (let n = 0; n < 515; n++) await postHistory(native, n);
    } finally {
      await native.close();
    }
    await b.channel({ reader: writer, name, path, privateChannel: false, request: 'late' });
    await b.post({ reader: owner, name, path, text: 'first post by manager', request: 'reply' });
    const other = 'different board';
    await b.create(owner, other);
    await b.channel({ reader: owner, name: other, path, privateChannel: false, request: 'late' });
    expect(await b.channelInfo(writer, name, path)).toMatchObject({ canArchive: true, createdBy: 'discord:' + bob });
    expect(await b.channelInfo(owner, other, path)).toMatchObject({ createdBy: 'discord:' + alice });
    await f.restart();
    expect(await f.board.spaces!.channelInfo(writer, name, 'history')).toMatchObject({
      canArchive: false,
      createdBy: 'discord:' + alice
    });
  } finally {
    await f.close();
  }
}, 30000);
