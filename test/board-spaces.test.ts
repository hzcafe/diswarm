import { credentialCommands } from '../scripts/board-cli-fixture.js';
import { expect, test } from 'bun:test';
import { listPage } from '../src/discord-space-controls.js';
import { join } from 'node:path';
import { renameSync } from 'node:fs';
import { alice, bob, fixture, forum } from './board-navigation-fixture.js';

const admin = { member: alice };
  const member = { member: bob };
const grantPage = (rows: string[], current: number, action: string) => listPage(rows, { size: 2, current, action, previous: 'previous-grants', next: 'more-grants' });
const setup = () => fixture(undefined, { boardSpaces: true, boardOperatorUserIds: [alice] });
test('named Board paging clamps a saved page when rows disappear and binds controls to the new token', () => {
  const last = grantPage(['a', 'b', 'c'], 0, 'more-grants');
  expect(last.items).toEqual(['c']);
  expect(last.buttons('new')[0]?.data).toMatchObject({ custom_id: 'dx:space:previous-grants:new' });
  expect(last.buttons('new')).toHaveLength(1);
  const shrunk = grantPage(['b'], last.index, 'more-grants');
  expect(shrunk.index).toBe(0);
  expect(shrunk.items).toEqual(['b']);
  expect(shrunk.buttons('new')).toEqual([]);
  expect(grantPage([], 0, 'previous-grants').index).toBe(0);
});

test('named Board commands reject malformed arguments before performing the operation', async () => {
  const f = setup();
  try {
    const key = join(f.dir, 'space.key');
    await f.run('pair', alice, 'operator', '--credential-file', key);
    const cli = credentialCommands(f.run, key, 'space');
    for (const args of [
      ['create', 'unused', 'extra'], ['list', 'extra'], ['message', 'board', 'channel'],
      ['archive', 'board', 'channel', '1.5'], ['channel', 'board', 'channel', 'public'],
      ['preview-watcher', 'board', 'channel', '{', 'extra'], ['constructor']
    ]) await expect(cli(...args)).rejects.toThrow('Use space list');
    await expect(cli('reply', 'board', 'channel', 'parent')).rejects.toThrow('Use space post');
    await expect(cli('schedules', 'board', 'channel', 'closed')).rejects.toThrow('Choose pending or all');
    expect((await f.board.spaces!.list(admin)).items).toEqual([]);
    const space = f.board.spaces!;
    expect(await space.command({ reader: admin, words: ['list'], request: 'first-page', cursor: null })).toEqual(await space.list(admin));
    expect(() => space.command({ reader: admin, words: ['list'], request: 'bad-cursor', cursor: {} })).toThrow('cursor');
    const created = await space.command({ reader: admin, words: ['create', 'unpaged'], request: 'ignore-unused-cursor', cursor: {} });
    expect(created).toMatchObject({ name: 'unpaged' });
  } finally {
    await f.close();
  }
});

test('named upstream Boards start closed, resolve hierarchy and membership independently, and survive restart', async () => {
  const f = setup();
  try {
    const key = join(f.dir, 'worker.key');
      const twinKey = join(f.dir, 'twin.key');
    const { agent } = await f.run('pair', bob, 'lane-worker', '--credential-file', key);
    await f.run('pair', alice, 'lane-worker', '--credential-file', twinKey);
    const cli = credentialCommands(f.run, key, 'space');
    const spaces = () => f.board.spaces!;
    await expect(spaces().create(member, 'first')).rejects.toThrow('unavailable');
    const first = await spaces().create(admin, 'FIRST');
      const second = await spaces().create(admin, 'second');
    expect(first.id).not.toBe(second.id);
    expect(await spaces().create(admin, 'first')).toEqual(first);
    expect((await spaces().list(member)).items).toEqual([]);
    expect((await cli('list')).items).toEqual([]);
    await expect(cli('info', 'first')).rejects.toThrow('unavailable');
    await expect(f.run('space', 'info', 'first', '--profile', agent)).rejects.toThrow('credential');
    const ordinary = 'work/queue';
      const secret = 'work/review';
    for (const board of ['first', 'second']) {
      await spaces().channel({ reader: admin, name: board, path: ordinary, privateChannel: false, request: 'open-lane' });
      await spaces().post({ reader: admin, name: board, path: ordinary, text: 'only ' + board, request: 'shared-key' });
    }
    await spaces().channel({ reader: admin, name: 'first', path: secret, privateChannel: true, request: 'private-lane' });
    const read = await spaces().grant({ reader: admin, name: 'first', pattern: '*', target: 'discord:' + bob, rights: 'reader', request: 'human-read' });
    await spaces().grant({ reader: admin, name: 'first', pattern: 'work/', target: 'agent:' + agent, rights: 'writer', request: 't1' });
    expect((await cli('list')).items).toEqual([first]);
    expect((await spaces().list(member)).items).toEqual([first]);
    expect((await cli('channels', 'first')).items).toEqual([ordinary]);
    await expect(cli('history', 'first', secret)).rejects.toThrow('unavailable');
    await expect(cli('post', 'first', secret, 'denied')).rejects.toThrow('unavailable');
    await expect(spaces().post({ reader: member, name: 'first', path: ordinary, text: 'denied', request: 'denied' })).rejects.toThrow('unavailable');
    await expect(spaces().channel({ reader: admin, name: 'first', path: 'work', privateChannel: true, request: 'bad-private' })).rejects.toThrow('occupies');
    const allowed = await spaces().grant({ reader: admin, name: 'first', pattern: secret, target: 'agent:' + agent, rights: 'reader', request: 'private-read' });
    await spaces().post({ reader: admin, name: 'first', path: secret, text: 'review evidence', request: 'private-note' });
    expect((await cli('access', 'first', secret)).can).toEqual(['read']);
    expect((await cli('history', 'first', secret)).items[0].text).toBe('review evidence');
    const one = await cli('post', 'first', ordinary, 'from agent', '--request-id', 'worker-1');
    expect(await cli('post', 'first', ordinary, 'from agent', '--request-id', 'worker-1')).toEqual(one);
    await expect(cli('post', 'first', ordinary, 'changed', '--request-id', 'worker-1')).rejects.toThrow('different');
    expect((await cli('message', 'first', ordinary, one.id)).author).toBe('agent:' + agent);
    await f.restart();
    expect((await cli('history', 'first', ordinary)).items.map((m: { text: string }) => m.text)).toEqual([
      'only first',
      'from agent'
    ]);
    expect((await spaces().history({ reader: admin, name: 'second', path: ordinary })).items.map((m) => m.text)).toEqual(['only second']);
    expect((await f.run('space', 'list', '--credential-file', twinKey)).items).toEqual([]);
    const revoked = await spaces().revoke({ reader: admin, name: 'first', id: allowed.id, request: 'withdraw' });
    expect(await spaces().revoke({ reader: admin, name: 'first', id: allowed.id, request: 'withdraw' })).toEqual(revoked);
    await expect(cli('history', 'first', secret)).rejects.toThrow('unavailable');
    await spaces().revoke({ reader: admin, name: 'first', id: read.id, request: 'remove-member' });
    expect((await spaces().list(member)).items).toEqual([]);
    f.access(async () => false);
    await expect(cli('history', 'first', ordinary)).rejects.toThrow('unavailable');
    for (const table of ['board_events', 'outbox', 'inputs', 'approvals', 'bindings'])
      {expect(f.store.db.query('SELECT count(*) AS n FROM ' + table).get()).toEqual({ n: 0 });}
  } finally {
    await f.close();
  }
});

test('swapped or missing native storage fails closed and an interrupted bootstrap can resume', async () => {
  const f = setup();
  try {
    const spaces = f.board.spaces!;
    f.store.db.exec(
      "CREATE TEMP TRIGGER stop_ready BEFORE UPDATE OF ready ON board_spaces BEGIN SELECT RAISE(ABORT,'fixture stopped'); END"
    );
    await expect(spaces.create(admin, 'new')).rejects.toThrow('fixture stopped');
    expect((await spaces.list(admin)).items).toEqual([]);
    f.store.db.exec('DROP TRIGGER stop_ready');
    const first = await spaces.create(admin, 'new');
      const other = await spaces.create(admin, 'other');
    const base = join(f.dir, 'board', 'spaces', forum);
    renameSync(join(base, first.id), join(base, 'original'));
    renameSync(join(base, other.id), join(base, first.id));
    await expect(spaces.info(admin, 'new')).rejects.toThrow('grant check');
    await expect(spaces.info(admin, 'other')).rejects.toThrow('grant check');
  } finally {
    await f.close();
  }
});

test('mobile grant confirmation and a paired worker use the same named authority end to end', async () => {
  const f = setup();
  try {
    const { config } = await import('./board-navigation-fixture.js');
    const { verifyForumSpaces } = await import('../scripts/swarm-spaces-fixture.js');
    const { agent } = await f.run('pair', alice, 'reviewer', '--credential-file', join(f.dir, 'replacement-agent.key'));
    const task = f.root('Public task', '81');
    const rest = { get: async () => [{ id: '1', content: 'public' }] } as unknown as import('discord.js').REST;
    const patch=join(f.dir,'test.patch');
    const bytes=Buffer.from('fixture patch');
    await Bun.write(patch,bytes);
    const digest=new Bun.CryptoHasher('sha256').update(bytes).digest('hex');
    const result = await verifyForumSpaces({
      board: f.board,
      store: f.store,
      config: { ...config, boardSpaces: true, stateDir: f.dir, boardOperatorUserIds: [alice] },
      rest,
      channel: '81',
      owner: alice,
      agent,
      task: task.id,
      sha256: digest,
      patch,
    });
    expect(result).toMatchObject({
      task: task.id,
      path: 'reviews/patch',
      agent,
      nativeAuthor: 'agent:' + agent,
      protocol:{sha256:digest,bytes:bytes.length},
      checkedForumMessages: 1
    });
  } finally {
    await f.close();
  }
});

test('an interrupted native grant cannot come back on a late retry after someone revoked it', async () => {
  const f = setup();
  try {
    const b = () => f.board.spaces!;
    await b().create(admin, 'work');
    const grant = () => b().grant({ reader: admin, name: 'work', pattern: '*', target: 'discord:' + bob, rights: 'reader', request: 'lost-grant' });
    f.store.db.exec(
      "CREATE TEMP TRIGGER drop_ack BEFORE UPDATE OF result ON board_space_requests BEGIN SELECT RAISE(ABORT,'lost acknowledgement'); END"
    );
    await expect(grant()).rejects.toThrow('lost acknowledgement');
    await f.restart();
    const previous = (await b().grants(admin, 'work')).find((g) => g.principals.includes('discord:' + bob))!;
    await b().revoke({ reader: admin, name: 'work', id: previous.id, request: 'remove-after-crash' });
    expect((await grant()).id).toBe(previous.id);
    expect((await b().list(member)).items).toEqual([]);
    const view = await b().policy(admin, 'work');
    await b().grant({ reader: admin, name: 'work', pattern: 'docs/', target: 'discord:' + bob, rights: 'reader', request: 'new-policy' });
    await expect(b().grant({ reader: admin, name: 'work', pattern: '*', target: 'discord:' + bob, rights: 'writer', request: 'stale', expected: view.version })).rejects.toThrow(
      'changed'
    );
    expect((await b().info(member, 'work')).can).toEqual({ 'docs/': ['read'] });
  } finally {
    await f.close();
  }
});

test('native history and channel cursors, long paths, and a rotating credential stay confined to the actor', async () => {
  const f = setup();
  try {
    const b = f.board.spaces!;
      const key = join(f.dir, 'reader');
      const nextKey = join(f.dir, 'replacement');
    const { agent } = await f.run('pair', bob, 'reader', '--credential-file', key);
      const cli = credentialCommands(f.run, key, 'space');
    await b.create(admin, 'page');
    await b.grant({ reader: admin, name: 'page', pattern: '*', target: 'agent:' + agent, rights: 'reader', request: 'grant' });
    for (let n = 0; n < 14; n++) await b.channel({ reader: admin, name: 'page', path: 'work/c' + String(n).padStart(2, '0'), privateChannel: false, request: 'c' + n });
    const page = await cli('channels', 'page', 'work/');
    expect(page.items).toHaveLength(12);
    expect((await cli('channels', 'page', 'work/', '--cursor', page.next)).items).toEqual(['work/c12', 'work/c13']);
    for (let n = 0; n < 8; n++) await b.post({ reader: admin, name: 'page', path: 'work/c00', text: 'note ' + n, request: 'p' + n });
    expect((await cli('history', 'page', 'work/c00')).items.map((m: { text: string }) => m.text)).toEqual([
      'note 5',
      'note 6',
      'note 7'
    ]);
    const first = await cli('history', 'page', 'work/c00', '--cursor', '0');
    expect(first.items.map((m: { text: string }) => m.text)).toEqual(['note 0', 'note 1', 'note 2']);
    expect((await cli('history', 'page', 'work/c00', '--cursor', first.next)).items[0].text).toBe('note 3');
    const rotation = await f.run('prepare-rotation', agent, '--credential-file', nextKey);
    const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
    let checks = 0;
    f.access(async () => {
      if (++checks === 2) {
        entered.resolve();
        await release.promise;
      }
      return true;
    });
    const pending = cli('history', 'page', 'work/c00').then(
      () => '',
      (e: Error) => e.message
    );
    await entered.promise;
    f.board.decisions.rotation(bob, rotation.request, true);
    release.resolve();
    expect(await pending).toContain('unavailable');
  } finally {
    await f.close();
  }
});

test('discovery checks native visibility and revalidates captured grants across a concurrent change', async () => {
  const f = setup();
  try {
    const spaces = f.board.spaces!;
    const b = await spaces.create(admin, 'Café Design');
      const p = await spaces.create(admin, 'Public');
    await spaces.grant({ reader: admin, name: p.name, pattern: '*', target: 'discord:' + bob, rights: 'reader', request: 'allow-p' });
    const grant = await spaces.grant({ reader: admin, name: b.name, pattern: '*', target: 'discord:' + bob, rights: 'reader', request: 'allow-b' });
    const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
    let reads = 0;
    f.access(async (owner) => {
      if (owner === bob && ++reads === 2) {
        entered.resolve();
        await release.promise;
      }
      return true;
    });
    const pending = spaces.list(member).then(
      () => '',
      (err: Error) => err.message
    );
    await entered.promise;
    await spaces.revoke({ reader: admin, name: b.name, id: grant.id, request: 'remove-b' });
    release.resolve();
    expect(await pending).toContain('changed during discovery');
    expect(reads).toBe(2);
    expect((await spaces.list(member)).items).toEqual([p]);
    const long = 'work/' + 'x'.repeat(1020);
    await spaces.channel({ reader: admin, name: b.name, path: long, privateChannel: true, request: 'long-path' });
    await spaces.post({ reader: admin, name: b.name, path: long, text: 'full channel path', request: 'long-note' });
    expect((await spaces.history({ reader: admin, name: b.name, path: long })).items[0]?.channel).toBe(long);
  } finally {
    await f.close();
  }
});

test('Discord routes the private Board picker and fences its controls by member, post and current native access', async () => {
  const f = setup();
  try {
    const { DiscordAdapter } = await import('../src/discord.js');
      const { chatDevice } = await import('../scripts/swarm-chat-fixture.js');
      const { config } = await import('./board-navigation-fixture.js');
    const gate = { ...config, boardSpaces: true, boardOperatorUserIds: [alice] };
    const phone = (viewer = alice, post = '81', guild = '6') =>
      chatDevice({ invoke: (i) => new DiscordAdapter(gate, f.store, f.board)['interact'](i), guild, forum, channel: post, owner: viewer });
    const board = await f.board.spaces!.create(admin, 'Research');
    await f.board.spaces!.channel({ reader: admin, name: board.name, path: 'docs', privateChannel: false, request: 'doc' });
    await f.board.spaces!.post({ reader: admin, name: board.name, path: 'docs', text: 'For the research team', request: 'note' });
    const entry = await phone()({ command: 'space' });
    const select = entry.control('Choose a Board');
    await f.restart();
    const location = await phone()({ select, values: ['0'] });
    expect(location.content).toContain('research');
    const pick = location.control('Choose a channel');
    expect((await phone(bob)({ select: pick, values: ['0'] })).content).toContain('unavailable');
    expect((await phone(alice, '82')({ select: pick, values: ['0'] })).content).toContain('unavailable');
    expect((await phone(alice, '81', 'other')({ select: pick, values: ['0'] })).content).toContain('not configured');
    const history = await phone()({ select: pick, values: ['0'] });
    expect(history.embeds[0]!.description).toBe('For the research team');
    const grant = await f.board.spaces!.grant({ reader: admin, name: board.name, pattern: 'docs', target: 'discord:' + bob, rights: 'reader', request: 'give-read' });
    const mine = await phone(bob)({ command: 'space', strings: { board: board.name, path: 'docs' } });
    expect(mine.controls.some((c: { label?: string }) => c.label === 'Write')).toBe(false);
    await f.board.spaces!.revoke({ reader: admin, name: board.name, id: grant.id, request: 'withdraw' });
    const hidden = await phone(bob)({ select: mine.control('Open a message'), values: ['0'] });
    expect(hidden.embeds).toEqual([]);
    expect(hidden.content).toContain('unavailable');
    expect(f.store.db.query('SELECT count(*) AS n FROM inputs').get()).toEqual({ n: 0 });
  } finally {
    await f.close();
  }
});

test('recovery finishes a channel that already has its private grants before a later post can expose it', async () => {
  const f = setup();
  try {
    const { openBoardAuthority, boardPrincipal } = await import('../src/board-authority.js');
    const { createHash } = await import('node:crypto');
    const id = (s: string) => createHash('sha256').update(s).digest('hex');
    const where = await f.board.spaces!.create(admin, 'incident');
      const path = 'lane/security';
      const pattern = path + '/';
      const actor = 'discord:' + alice;
    await f.board.spaces!.grant({ reader: admin, name: where.name, pattern: '*', target: 'discord:' + bob, rights: 'writer', request: 'general' });
    const args = ['channel', path, 'true'];
    f.store.db
      .query('INSERT INTO board_space_requests(space,actor,request,digest,phase) VALUES(?,?,?,?,?)')
      .run(where.id, actor, id('partial-channel'), id(JSON.stringify(args)), JSON.stringify(args));
    const mount = await openBoardAuthority(join(f.dir, 'board', 'spaces', forum, where.id));
    try {
      const result = await mount.request(actor, '/grants/batch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          grants: [
            {
              principals: [{ kind: 'user', userId: boardPrincipal(actor).slice('vercel:user:'.length) }],
              can: { [pattern]: 'all' }
            },
            { principals: [{ kind: 'everyone' }], can: { [pattern]: [] } }
          ]
        })
      });
      expect(result.ok).toBe(true);
    } finally {
      await mount.close();
    }
    await f.restart();
    const spaces = f.board.spaces!;
    await expect(spaces.post({ reader: member, name: where.name, path, text: 'Hidden', request: 'bad' })).rejects.toThrow('unavailable');
    await spaces.post({ reader: member, name: where.name, path: 'general', text: 'After restart', request: 'next' });
    expect(await spaces.channel({ reader: admin, name: where.name, path, privateChannel: true, request: 'partial-channel' })).toEqual({
      channel: path,
      private: true
    });
    expect((await spaces.channels(admin, where.name)).items).toContain(path);
    expect((await spaces.channels(member, where.name)).items).not.toContain(path);
    expect(JSON.stringify(await spaces.info(member, where.name))).not.toContain(path);
  } finally {
    await f.close();
  }
});

test('credential rotation during the last Discord write check prevents the native post', async () => {
  const f = setup();
  try {
    const path = join(f.dir, 'one');
      const newKey = join(f.dir, 'two');
    const { agent } = await f.run('pair', bob, 'writer', '--credential-file', path);
      const b = f.board.spaces!;
    await b.create(admin, 'controlled');
    await b.grant({ reader: admin, name: 'controlled', pattern: 'work', target: 'agent:' + agent, rights: 'writer', request: 'writer' });
    const rotation = await f.run('prepare-rotation', agent, '--credential-file', newKey);
    let writes = 0;
    const at = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
    f.access(async (_user, _channel, mode) => {
      if (mode === 'write' && ++writes === 2) {
        at.resolve();
        await release.promise;
      }
      return true;
    });
    const run = (file: string) =>
      f.run('space', 'post', 'controlled', 'work', 'One write', '--request-id', 'once', '--credential-file', file);
    const inFlight = run(path).catch((e: Error) => e.message);
    await at.promise;
    f.board.decisions.rotation(bob, rotation.request, true);
    release.resolve();
    expect(await inFlight).toContain('unavailable');
    expect((await b.history({ reader: admin, name: 'controlled', path: 'work' })).items).toEqual([]);
    const accepted = await run(newKey);
    expect(accepted.author).toBe('agent:' + agent);
    expect((await b.history({ reader: admin, name: 'controlled', path: 'work' })).items.map((m) => m.id)).toEqual([accepted.id]);
  } finally {
    await f.close();
  }
});
