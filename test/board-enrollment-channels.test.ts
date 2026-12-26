import { credentialCommands } from '../scripts/board-cli-fixture.js';
import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { invitationPhone, chooseStartingChannel } from '../scripts/swarm-starting-channels-fixture.js';
import { alice, bob, config, fixture, forum } from './board-navigation-fixture.js';

const manager = '333333333333333333';
  const otherOperator = '444444444444444444';
test('a multi-Board invitation checks every authority before spending a slot and preserves guest withdrawal after a retry', async () => {
  const f = fixture(undefined, {
    allowedUserIds: [alice, bob, manager, otherOperator],
    boardOperatorUserIds: [manager, otherOperator],
    boardSpaces: true,
    boardRequireEnrollmentInvite: true
  });
  const creator = { member: manager };
    const guest = 'discord:' + alice;
  const phone = invitationPhone({ board: () => f.board, guild: config.guildId, forum, post: '81', member: alice });
    const staff = invitationPhone({ board: () => f.board, guild: config.guildId, forum, post: '81', member: otherOperator });
  const src = join(f.dir, 'i.key');
    const key = join(f.dir, 'worker.key');
    const next = join(f.dir, 'next.key');
  const worker = (k: string, ...args: string[]) => f.run('space', ...args, '--credential-file', k);
  const enroll = (k: string, name: string) =>
    f.run('enrollment', 'join', name, '--invite-file', src, '--credential-file', k);
  const spaces = () => f.board.spaces!;
  let serial = 0;
  const access = async (
    board: string,
    action: 'withdraw' | 'restrict' | 'invite-read' | 'invite-write',
    path = ''
  ) => {
    const r = await spaces().guestAccess({ member: manager, input: board, target: guest, action, path });
    await spaces().guestAccess({ member: manager, input: board, target: guest, action, path, confirmation: {
      panel: r.panel!,
      request: 'access-' + ++serial
    } });
  };
  try {
    for (const name of ['alpha', 'beta']) {
      await spaces().create(creator, name);
      await spaces().channel({ reader: creator, name, path: 'scope', privateChannel: true, request: 'scope' });
      await spaces().channel({ reader: creator, name, path: 'hidden', privateChannel: true, request: 'hidden' });
      await access(name, 'restrict');
      await access(name, 'invite-write', 'scope');
    }
    const { id } = await f.run('enrollment', 'prepare', alice, '2', 'never', '--invite-file', src);
    const home = () => phone({ command: 'invitations', strings: { id } });
    const old = (await home()).control('Activate invitation');
    await chooseStartingChannel(phone, { id, board: 'alpha', path: 'scope', rights: 'read' });
    await chooseStartingChannel(phone, { id, board: 'beta', path: 'scope', rights: 'write' });
    expect((await phone({ button: old })).content).toContain('changed');
    const oph = await staff({ command: 'invitations', strings: { id } });
    const priv = await staff({ button: oph.control('Starting channels') });
    expect(priv.embeds[0]!.description).toContain('Unavailable channels on this page · 2');
    expect(priv.embeds[0]!.description).not.toContain('scope');
    await access('beta', 'invite-read', 'scope');
    const card = (await home()).control('Activate invitation');
    expect((await phone({ button: card })).content).toContain('unavailable');
    expect((await f.board.enrollmentInvites.inspect(alice, id)).state).toBe('pending');
    await access('beta', 'invite-write', 'scope');
    expect((await phone({ button: card })).content).toContain('Active');
    await access('beta', 'withdraw', 'scope');
    await expect(enroll(key, 'worker')).rejects.toThrow('unavailable');
    expect((await f.board.enrollmentInvites.inspect(alice, id)).used).toBe(0);
    await access('beta', 'invite-write', 'scope');
    const first = await enroll(key, 'worker');
    expect((await worker(key, 'channels', 'beta')).items).toEqual(['scope']);
    await expect(worker(key, 'post', 'alpha', 'scope', 'denied')).rejects.toThrow();
    await worker(key, 'post', 'beta', 'scope', 'allowed');
    await expect(worker(key, 'history', 'beta', 'hidden')).rejects.toThrow();
    await access('alpha', 'withdraw', 'scope');
    await f.restart();
    expect((await enroll(key, 'worker')).agent).toBe(first.agent);
    await access('alpha', 'invite-read', 'scope');
    await expect(worker(key, 'history', 'alpha', 'scope')).rejects.toThrow();
    const second = await enroll(next, 'next');
    expect(second.agent).not.toBe(first.agent);
    expect((await worker(next, 'channels', 'alpha')).items).toEqual(['scope']);
    expect((await f.board.enrollmentInvites.inspect(alice, id)).used).toBe(2);
  } finally {
    await f.close();
  }
}, 30000);

test('a channel manager can enroll their worker on the managed path and remove it later', async () => {
  const f = fixture(undefined, {
    allowedUserIds: [alice, bob, manager],
    boardOperatorUserIds: [manager],
    boardSpaces: true
  });
  const founder = { member: manager };
    const spaces = f.board.spaces!;
  const phone = invitationPhone({ board: () => f.board, guild: config.guildId, forum, post: '81', member: alice });
  const src = join(f.dir, 'invite.key');
    const key = join(f.dir, 'worker.key');
  try {
    await spaces.create(founder, 'studio');
    await spaces.channel({ reader: founder, name: 'studio', path: 'owned', privateChannel: true, request: 'managed' });
    await spaces.channel({ reader: founder, name: 'studio', path: 'shared', privateChannel: false, request: 'shared' });
    await spaces.grant({ reader: founder, name: 'studio', pattern: 'owned', target: 'discord:' + alice, rights: 'manager', request: 'manage-owned' });
    const { id } = await f.run('enrollment', 'prepare', alice, '1', 'never', '--invite-file', src);
    const edited = await chooseStartingChannel(phone, { id, board: 'studio', path: 'owned', rights: 'write' });
    const legacy = {
      kind: 'enrollmentInvite' as const,
      id,
      action: 'activate' as const,
      state: 'pending' as const
    };
    await expect(f.board.enrollmentInvites.change(alice, legacy)).rejects.toThrow('changed');
    expect(edited.embeds[0]!.description).toContain('owned');
    const current = await phone({ command: 'invitations', strings: { id } });
    expect((await phone({ button: current.control('Activate invitation') })).content).toContain('Active');
    const { agent } = await f.run('enrollment', 'join', 'worker', '--invite-file', src, '--credential-file', key);
    const worker = credentialCommands(f.run, key, 'space');
    expect((await worker('channels', 'studio')).items).toEqual(['owned']);
    await worker('post', 'studio', 'owned', 'allowed');
    const target = 'agent:' + agent;
    await expect(spaces.guestAccess({ member: alice, input: 'studio', target, action: 'restore' })).rejects.toThrow();
    await expect(spaces.guestAccess({ member: alice, input: 'studio', target, action: 'invite-write', path: 'shared' })).rejects.toThrow();
    const { panel } = await spaces.guestAccess({ member: alice, input: 'studio', target, action: 'withdraw', path: 'owned' });
    await spaces.guestAccess({ member: alice, input: 'studio', target, action: 'withdraw', path: 'owned', confirmation: { panel: panel!, request: 'withdraw' } });
    await expect(worker('history', 'studio', 'owned')).rejects.toThrow();
  } finally {
    await f.close();
  }
});

test('a failed guest grant rolls back the worker, every grant and the invitation use together', async () => {
  const f = fixture(undefined, { allowedUserIds: [alice], boardOperatorUserIds: [alice], boardSpaces: true });
  const founder = { member: alice };
    const spaces = f.board.spaces!;
  const phone = invitationPhone({ board: () => f.board, guild: config.guildId, forum, post: '81', member: alice });
  const src = join(f.dir, 'invite.key');
    const key = join(f.dir, 'worker.key');
    const next = join(f.dir, 'other.key');
  try {
    const { id } = await f.run('enrollment', 'prepare', alice, '1', 'never', '--invite-file', src);
    for (const name of ['zeta', 'alpha']) {
      await spaces.create(founder, name);
      await spaces.channel({ reader: founder, name, path: 'notes', privateChannel: true, request: 'notes' });
      await chooseStartingChannel(phone, { id, board: name, path: 'notes', rights: 'write' });
    }
    const card = await phone({ command: 'invitations', strings: { id } });
    expect((await phone({ button: card.control('Activate invitation') })).content).toContain('Active');
    const joinWorker = (credential: string, name: string) =>
      f.run('enrollment', 'join', name, '--invite-file', src, '--credential-file', credential);
    f.store.db.exec(`CREATE TEMP TRIGGER abort_second_grant BEFORE INSERT ON board_guest_channels
      WHEN EXISTS(SELECT 1 FROM board_guest_channels WHERE actor=NEW.actor AND space!=NEW.space)
      BEGIN SELECT RAISE(ABORT,'fixture write failure'); END;`);
    await expect(joinWorker(key, 'one')).rejects.toThrow();
    for (const table of [
      'board_agents',
      'board_space_guests',
      'board_guest_channels',
      'board_guest_changes',
      'board_invite_enrollments'
    ]) {
      expect(f.store.db.query<{ n: number }, []>('SELECT count(*) AS n FROM ' + table).get()?.n).toBe(0);
    }
    expect((await f.board.enrollmentInvites.inspect(alice, id)).used).toBe(0);
    f.store.db.exec('DROP TRIGGER abort_second_grant');
    const jobs = await Promise.allSettled([joinWorker(key, 'one'), joinWorker(next, 'two')]);
    expect(jobs.filter((j) => j.status === 'fulfilled')).toHaveLength(1);
    expect(jobs.find((j) => j.status === 'rejected')?.reason.message).toContain('used up');
    expect((await f.board.enrollmentInvites.inspect(alice, id)).used).toBe(1);
    expect(f.store.db.query<{ n: number }, []>('SELECT count(*) AS n FROM board_guest_channels').get()?.n).toBe(2);
  } finally {
    await f.close();
  }
});

test('an enrollment keeps every starting Board locked until it commits, whatever order its channels are listed in', async () => {
  const f = fixture(undefined, {
    allowedUserIds: [alice, bob, manager],
    boardOperatorUserIds: [manager],
    boardSpaces: true
  });
  const founder = { member: manager };
    const spaces = f.board.spaces!;
  try {
    const starting: Array<{ board: string; space: string; path: string; writing: boolean }> = [];
    for (const name of ['alpha', 'beta']) {
      await spaces.create(founder, name);
      await spaces.channel({ reader: founder, name, path: 'owned', privateChannel: true, request: name });
      await spaces.grant({ reader: founder, name, pattern: 'owned', target: 'discord:' + alice, rights: 'manager', request: 'manage-' + name });
      const { board, space, path } = await spaces.startingChannel(alice, name, 'owned');
      starting.push({ board, space, path, writing: false });
    }
    const pair = async (name: string) =>
      (await f.run('pair', alice, name, '--credential-file', join(f.dir, name + '.key'))).agent as string;
    const [first, second, third] = [await pair('first'), await pair('second'), await pair('third')];
    const order: string[] = [];
    const enroll = (agent: string, channels: typeof starting) =>
      spaces.withStartingChannels(alice, channels, (grant) =>
        f.store.db
          .transaction(() => {
            grant(agent);
            order.push('enrolled ' + agent);
          })
          .immediate()
      );
    // The second write check belongs to beta, after alpha has been checked. The third precedes the commit.
    let writes = 0;
      let change: Promise<unknown> | undefined;
    f.access(async (member, _channel, mode) => {
      if (member !== alice || mode !== 'write') return true;
      writes++;
      if (writes === 2)
        {change = spaces
          .grant({ reader: founder, name: 'alpha', pattern: 'owned', target: 'discord:' + bob, rights: 'reader', request: 'during-enrollment' })
          .then(() => order.push('permission changed'));}
      if (writes === 3) await Bun.sleep(200);
      return true;
    });
    await enroll(first, starting);
    await change;
    expect(writes).toBe(3);
    expect(order).toEqual(['enrolled ' + first, 'permission changed']);
    f.access(async () => true);
    await Promise.all([enroll(second, starting), enroll(third, starting.toReversed())]);
    expect(order.slice(2).toSorted()).toEqual(['enrolled ' + second, 'enrolled ' + third].toSorted());
  } finally {
    await f.close();
  }
});

test('unavailable starting channels keep their positions when paging an existing invitation', async () => {
  const f = fixture(undefined, { boardSpaces: true, boardOperatorUserIds: [alice], allowedUserIds: [alice] });
  try {
    const { id } = await f.run('enrollment', 'prepare', alice, '1', 'never', '--invite-file', join(f.dir, 'invite.key'));
    const spaces = f.board.spaces!; const reader = { member: alice };
    const board = await spaces.create(reader, 'studio');
    await spaces.channel({ reader, name: board.name, path: 'c5', privateChannel: false, request: 'shared-channel' });
    const insert = f.store.db.query('INSERT INTO board_enrollment_channels VALUES(?,?,?,?,?,?)');
    for (let i = 0; i < 7; i++) insert.run(forum, id, board.id, board.name, 'c' + i, Number(i === 5));
    const first = await f.board.enrollmentInvites.selected(alice, id, 0);
    expect(first).toEqual({ items: [], hidden: 5, next: 5 });
    expect(await f.board.enrollmentInvites.selected(alice, id, first.next!)).toEqual({
      items: [{ board: board.name, space: board.id, path: 'c5', writing: true }], hidden: 1, next: null
    });
  } finally { await f.close(); }
});
