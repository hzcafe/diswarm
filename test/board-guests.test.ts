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
      {await spaces().channel({ reader: founder, name, path: lane, privateChannel: lane.includes('/'), request: 'create-' + lane });}
    const content = await spaces().post({ reader: founder, name, path: 'outside', text: 'outside message', request: 'outside' });
    const { agent } = await f.run('pair', alice, 'assistant', '--credential-file', key);
    const id = 'agent:' + agent;
      const owner = 'discord:' + alice;
    await spaces().grant({ reader: founder, name, pattern: '*', target: owner, rights: 'manager', request: 'broad-owner' });
    await spaces().grant({ reader: founder, name, pattern: '*', target: id, rights: 'writer', request: 'broad-agent' });
    await spaces().channel({ reader: guest, name, path: 'guest-created', privateChannel: false, request: 'create-before-restriction' });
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
    await spaces().grant({ reader: founder, name, pattern: 'alpha', target: other, rights: 'reader', request: 'other-reader' });
    await spaces().memberChange({ reader: guest, name, path: 'alpha', target: other, join: true, edit: { expected: 0, request: 'invite-other' } });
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
    await expect(spaces().searchHistory({ reader: guest, name, path: 'alpha/child', query: 'report' })).rejects.toThrow();
    await expect(spaces().searchHistory({ reader: guest, name, path: 'outside', query: 'outside message' })).rejects.toThrow();
    await cli('post', name, 'alpha', 'worker evidence');
    const members = (await spaces().members({ reader: guest, name, path: 'alpha' })).items;
    expect(members.find(m => m.actor === other)?.canRemove).toBe(false);
    expect(members.find(m => m.actor === id)?.canRemove).toBe(true);
    await expect(spaces().memberChange({ reader: guest, name, path: 'alpha', target: other, join: false })).rejects.toThrow('unavailable');
    await expect(cli('post', name, 'design/private', 'write')).rejects.toThrow();
    await expect(cli('message', name, 'outside', content.id)).rejects.toThrow();
    await expect(spaces().guestAccess({ member: alice, input: name, target: id, action: 'invite-write', path: 'design/private' })).rejects.toThrow();
    await expect(spaces().guestAccess({ member: alice, input: name, target: 'discord:' + bob, action: 'invite-read', path: 'alpha' })).rejects.toThrow();
    await expect(spaces().memberChange({ reader: guest, name, path: 'alpha', target: 'discord:' + bob, join: true })).rejects.toThrow();
    await change(operator, owner, { action: 'invite-write', label: 'Invite to write', path: 'guest-created' });
    const info = await spaces().channelInfo(guest, name, 'guest-created');
    expect(info.canArchive).toBe(false);
    await expect(
      spaces().changeArchive({ reader: guest, name, path: 'guest-created', expected: info.revision, archived: true, request: 'guest-archive' })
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
      scheduled = (await spaces().schedules({ reader: founder, name, path: 'outside', re: undefined, all: true })).find(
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
    expect((await spaces().history({ reader: guest, name, path: 'outside' })).items.map((m) => m.text)).toEqual(['outside message']);
    expect((await sdk(outside, '/channels')).ok).toBe(false);
    expect((await spaces().guestAccess({ member: operator, input: name, target: 'agent:' + late.agent })).view.guest).toBe(true);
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
      await spaces.channel({ reader: manager, name, path: 'patches', privateChannel: false, request: 'create' });
      await spaces.grant({ reader: manager, name, pattern: '*', target: 'discord:' + alice, rights: 'reader', request: 'human' });
      await spaces.grant({ reader: manager, name, pattern: '*', target, rights: 'writer', request: 'worker' });
      await spaces.install({
        reader: manager,
        name,
        spec: { key: 'desk', agent, channel: 'patches', destination: 'desk:patches', platform: 'tickets' },
        request: 'install-desk'
      });
      proxies.push(await connectBoard(f.dir, { board: name, channel: 'patches', keyFile: key, integration: 'desk' }));
    }
    const me = (index: number) =>
      fetch(proxies[index]!.url + '/me', { headers: { authorization: 'Bearer ' + proxies[index]!.token } });
    expect((await me(0)).ok).toBe(true);
    const restrict = await spaces.guestAccess({ member: operator, input: ' FIRST ', target, action: 'restrict' });
    const saved = { panel: restrict.panel!, request: 'individual' };
    await spaces.guestAccess({ member: operator, input: 'first', target, action: 'restrict', path: '', confirmation: saved });
    expect((await spaces.guestAccess({ member: alice, input: 'first', target })).view.guest).toBe(true);
    await expect(spaces.guestAccess({ member: alice, input: 'first', target, action: 'restore' })).rejects.toThrow();
    expect((await me(0)).ok).toBe(false);
    expect((await me(1)).ok).toBe(true);
    expect((await spaces.channels(human, 'first')).items).toContain('patches');
    const role = await spaces.guestAccess({ member: operator, input: 'first', target, action: 'restore' });
    const invite = await spaces.guestAccess({ member: operator, input: 'first', target, action: 'invite-read', path: 'patches' });
    await spaces.guestAccess({ member: operator, input: 'first', target, action: 'invite-read', path: 'patches', confirmation: {
      panel: invite.panel!,
      request: 'invite'
    } });
    await expect(
      spaces.guestAccess({ member: operator, input: 'first', target, action: 'restore', path: '', confirmation: { panel: role.panel!, request: 'stale' } })
    ).rejects.toThrow('Guest access changed');
    expect((await me(0)).ok).toBe(false);
    const current = await spaces.guestAccess({ member: operator, input: 'first', target, action: 'restore' });
    await spaces.guestAccess({ member: operator, input: 'first', target, action: 'restore', path: '', confirmation: {
      panel: current.panel!,
      request: 'restore'
    } });
    await spaces.guestAccess({ member: operator, input: 'first', target, action: 'restrict', path: '', confirmation: saved });
    expect((await spaces.guestAccess({ member: operator, input: 'first', target })).view.guest).toBe(false);
    expect((await me(0)).ok).toBe(true);
  } finally {
    await Promise.all(proxies.map((proxy) => proxy.close()));
    await f.close();
  }
}, 30000);
