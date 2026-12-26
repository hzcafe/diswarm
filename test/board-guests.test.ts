import { credentialCommands } from '../scripts/board-cli-fixture.js';
import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { connectBoard, openBoardConnection } from '../src/board-connect.js';
import { chatDevice } from '../scripts/swarm-chat-fixture.js';
import { interactGuests } from '../src/discord-guests.js';
import { config, fixture, alice, bob, forum } from './board-navigation-fixture.js';

const operator = '333333333333333333';
const opts = { allowedUserIds: [alice, bob, operator], boardOperatorUserIds: [operator], boardSpaces: true };
test('guest invitations limit channel history, worker writes, lookup, existing SDK connections and scheduled sends', async () => {
  const f = fixture(undefined, opts);
    const founder = { member: operator };
    const guest = { member: alice };
    const key = join(f.dir, 'guest.key');
  const connections: Array<Awaited<ReturnType<typeof openBoardConnection>>> = [];
  try {
    const spaces = () => f.board.spaces!;
    const { name } = await spaces().create(founder, 'design');
    for (const lane of ['alpha', 'alpha/child', 'design/private', 'outside'])
      {await spaces().channel(founder, name, lane, lane.includes('/'), 'create-' + lane);}
    const content = await spaces().post(founder, name, 'outside', 'outside message', 'outside');
    const { agent } = await f.run('pair', alice, 'assistant', '--credential-file', key);
    const id = 'agent:' + agent;
      const owner = 'discord:' + alice;
    await spaces().grant(founder, name, '*', owner, 'manager', 'broad-owner');
    await spaces().grant(founder, name, '*', id, 'writer', 'broad-agent');
    await spaces().channel(guest, name, 'guest-created', false, 'create-before-restriction');
    expect((await spaces().channelInfo(guest, name, 'guest-created')).canArchive).toBe(true);
    const cli = credentialCommands(f.run, key, 'space');
    const outside = await openBoardConnection(f.dir, name, 'outside', key);
    connections.push(outside);
    const sdk = (conn: typeof outside, route: string, body?: unknown) =>
      fetch(conn.url + route, {
        method: body ? 'POST' : 'GET',
        headers: { authorization: 'Bearer ' + conn.token, 'content-type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined
      });
    const send = await sdk(outside, '/schedules', {
      channel: 'outside',
      text: 'queued before guest role',
      in: '3s'
    });
    expect(send.ok).toBe(true);
    const { schedule } = await send.json();
    const phone = (member: string) =>
      chatDevice({
        invoke: async (i) => {
          if (i.isButton() || i.isChatInputCommand()) await interactGuests(i, f.board);
        },
        guild: config.guildId,
        forum,
        channel: '81',
        owner: member,
      });
    const change = async (member: string, target: string, { action, label, path }: { action: string; label: string; path?: string }) => {
      const ui = phone(member);
        const preview = await ui({
          command: 'guest',
          strings: {
            board: name,
            action,
            ...(target.startsWith('agent:') ? { agent: target.slice(6) } : { member: target.slice(8) }),
            ...(path ? { path } : {})
          }
        });
      const button = preview.control(label);
      const applied = await ui({ button });
      expect(applied.embeds[0]?.description).toContain('Confirmed');
      return button;
    };
    const other = 'discord:' + bob;
    await spaces().grant(founder, name, 'alpha', other, 'reader', 'other-reader');
    await spaces().memberChange(guest, name, 'alpha', other, true, { expected: 0, request: 'invite-other' });
    await change(operator, owner, { action: 'restrict', label: 'Designate guest' });
    expect((await spaces().list(guest)).items).toEqual([]);
    expect((await cli('list')).items).toEqual([]);
    expect((await sdk(outside, '/channels')).ok).toBe(false);
    await change(operator, owner, { action: 'invite-write', label: 'Invite to write', path: 'alpha' });
    await change(operator, owner, { action: 'invite-read', label: 'Invite to read', path: 'design/private' });
    expect((await spaces().channels(guest, name)).items.toSorted()).toEqual(['alpha', 'design/private']);
    expect((await cli('list')).items).toEqual([]);
    await change(alice, id, { action: 'invite-write', label: 'Invite to write', path: 'alpha' });
    await change(alice, id, { action: 'invite-read', label: 'Invite to read', path: 'design/private' });
    expect((await cli('channels', name)).items.toSorted()).toEqual(['alpha', 'design/private']);
    await expect(spaces().searchHistory(guest, name, 'alpha/child', 'report')).rejects.toThrow();
    await expect(spaces().searchHistory(guest, name, 'outside', 'outside message')).rejects.toThrow();
    await cli('post', name, 'alpha', 'worker evidence');
    const members = (await spaces().members(guest, name, 'alpha')).items;
    expect(members.find(m => m.actor === other)?.canRemove).toBe(false);
    expect(members.find(m => m.actor === id)?.canRemove).toBe(true);
    await expect(spaces().memberChange(guest, name, 'alpha', other, false)).rejects.toThrow('unavailable');
    await expect(cli('post', name, 'design/private', 'write')).rejects.toThrow();
    await expect(cli('message', name, 'outside', content.id)).rejects.toThrow();
    await expect(spaces().guestAccess(alice, name, id, 'invite-write', 'design/private')).rejects.toThrow();
    await expect(spaces().guestAccess(alice, name, 'discord:' + bob, 'invite-read', 'alpha')).rejects.toThrow();
    await expect(spaces().memberChange(guest, name, 'alpha', 'discord:' + bob, true)).rejects.toThrow();
    await change(operator, owner, { action: 'invite-write', label: 'Invite to write', path: 'guest-created' });
    const info = await spaces().channelInfo(guest, name, 'guest-created');
    expect(info.canArchive).toBe(false);
    await expect(
      spaces().changeArchive(guest, name, 'guest-created', info.revision, true, 'guest-archive')
    ).rejects.toThrow();
    const c1 = await openBoardConnection(f.dir, name, 'alpha', key);
      const c2 = await openBoardConnection(f.dir, name, 'design/private', key);
    connections.push(c1, c2);
    await change(operator, owner, { action: 'withdraw', label: 'Withdraw invitation', path: 'alpha' });
    expect((await sdk(c1, '/me')).ok).toBe(false);
    expect((await sdk(c2, '/me')).ok).toBe(true);
    await f.restart();
    expect((await sdk(c1, '/me')).ok).toBe(false);
    expect((await sdk(c2, '/me')).ok).toBe(true);
    await change(operator, owner, { action: 'invite-write', label: 'Invite to write', path: 'alpha' });
    expect((await sdk(c1, '/me')).ok).toBe(false);
    await change(alice, id, { action: 'invite-write', label: 'Invite to write', path: 'alpha' });
    expect((await sdk(c1, '/me')).ok).toBe(true);
    let scheduled;
    for (let n = 0; n < 80; n++) {
      scheduled = (await spaces().schedules(founder, name, 'outside', undefined, true)).find(
        (s) => s.id === schedule.id
      );
      if (scheduled?.state === 'canceled') break;
      await Bun.sleep(100);
    }
    expect(scheduled?.canceled?.reason).toBe('revoked');
    await change(operator, owner, { action: 'withdraw', label: 'Withdraw invitation', path: 'alpha' });
    await change(operator, owner, { action: 'withdraw', label: 'Withdraw invitation', path: 'design/private' });
    expect((await cli('list')).items).toEqual([]);
    await change(operator, owner, { action: 'invite-read', label: 'Invite to read', path: 'alpha' });
    expect((await cli('list')).items).toEqual([]);
    await change(alice, id, { action: 'invite-read', label: 'Invite to read', path: 'alpha' });
    expect((await cli('channels', name)).items).toEqual(['alpha']);
    const lateKey = join(f.dir, 'new.guest');
      const late = await f.run('pair', alice, 'late', '--credential-file', lateKey);
    expect((await f.run('space', 'list', '--credential-file', lateKey)).items).toEqual([]);
    await change(operator, owner, { action: 'restore', label: 'Restore member access' });
    expect((await spaces().history(guest, name, 'outside')).items.map((m) => m.text)).toEqual(['outside message']);
    expect((await sdk(outside, '/channels')).ok).toBe(false);
    expect((await spaces().guestAccess(operator, name, 'agent:' + late.agent)).view.guest).toBe(true);
  } finally {
    await Promise.all(connections.map((c) => c.close()));
    await f.close();
  }
}, 30000);

test('an individual guest restriction stays on its named Board and also covers an installed service', async () => {
  const f = fixture(undefined, opts);
    const manager = { member: operator };
    const human = { member: alice };
  const key = join(f.dir, 'service.key');
    const proxies: Array<Awaited<ReturnType<typeof openBoardConnection>>> = [];
  try {
    const spaces = f.board.spaces!;
    const { agent } = await f.run('pair', alice, 'integration-worker', '--credential-file', key);
    const target = 'agent:' + agent;
    for (const name of ['first', 'second']) {
      await spaces.create(manager, name);
      await spaces.channel(manager, name, 'patches', false, 'create');
      await spaces.grant(manager, name, '*', 'discord:' + alice, 'reader', 'human');
      await spaces.grant(manager, name, '*', target, 'writer', 'worker');
      await spaces.install(
        manager,
        name,
        { key: 'desk', agent, channel: 'patches', destination: 'desk:patches', platform: 'tickets' },
        'install-desk'
      );
      proxies.push(await connectBoard(f.dir, { board: name, channel: 'patches', keyFile: key, integration: 'desk' }));
    }
    const me = (index: number) =>
      fetch(proxies[index]!.url + '/me', { headers: { authorization: 'Bearer ' + proxies[index]!.token } });
    expect((await me(0)).ok).toBe(true);
    const restrict = await spaces.guestAccess(operator, ' FIRST ', target, 'restrict');
    const saved = { panel: restrict.panel!, request: 'individual' };
    await spaces.guestAccess(operator, 'first', target, 'restrict', '', saved);
    expect((await spaces.guestAccess(alice, 'first', target)).view.guest).toBe(true);
    await expect(spaces.guestAccess(alice, 'first', target, 'restore')).rejects.toThrow();
    expect((await me(0)).ok).toBe(false);
    expect((await me(1)).ok).toBe(true);
    expect((await spaces.channels(human, 'first')).items).toContain('patches');
    const role = await spaces.guestAccess(operator, 'first', target, 'restore');
    const invite = await spaces.guestAccess(operator, 'first', target, 'invite-read', 'patches');
    await spaces.guestAccess(operator, 'first', target, 'invite-read', 'patches', {
      panel: invite.panel!,
      request: 'invite'
    });
    await expect(
      spaces.guestAccess(operator, 'first', target, 'restore', '', { panel: role.panel!, request: 'stale' })
    ).rejects.toThrow('Guest access changed');
    expect((await me(0)).ok).toBe(false);
    const current = await spaces.guestAccess(operator, 'first', target, 'restore');
    await spaces.guestAccess(operator, 'first', target, 'restore', '', {
      panel: current.panel!,
      request: 'restore'
    });
    await spaces.guestAccess(operator, 'first', target, 'restrict', '', saved);
    expect((await spaces.guestAccess(operator, 'first', target)).view.guest).toBe(false);
    expect((await me(0)).ok).toBe(true);
  } finally {
    await Promise.all(proxies.map((proxy) => proxy.close()));
    await f.close();
  }
}, 30000);
