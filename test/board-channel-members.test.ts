import { test, expect } from 'bun:test';
import { join } from 'node:path';
import type { REST } from 'discord.js';
import { alice, bob, config, fixture } from './board-navigation-fixture.js';
import { verifyForumChannelMembers } from '../scripts/swarm-channel-members-fixture.js';

const options = { boardSpaces: true, boardOperatorUserIds: [alice] },
  owner = { member: alice },
  writer = { member: bob };
test('Discord, paired CLI and existing SDK share membership across replay, invitation, access withdrawal and restart', async () => {
  const f = fixture(undefined, options),
    name = 'participants';
  try {
    const task = f.root('Review member roster', '81');
    await f.board.spaces!.create(owner, name);
    const { agent } = await f.run('pair', bob, 'worker', '--credential-file', join(f.dir, 'replacement-agent.key'));
    const rest = { get: async () => [{ id: '1', content: 'public' }] } as unknown as REST;
    const g = await verifyForumChannelMembers(
      f.board,
      f.store,
      { ...config, ...options, stateDir: f.dir },
      rest,
      '81',
      alice,
      name,
      task.id,
      agent,
      Buffer.from('patch')
    );
    await f.restart();
    const spaces = f.board.spaces!;
    expect((await spaces.members(owner, name, g.lane)).items.map((m) => m.actor)).toEqual(['discord:' + alice]);
    await spaces.grant(owner, name, g.lane, g.target, 'reader', 'read-again');
    const current = (await spaces.members(owner, name, g.lane)).items.find((m) => m.actor === g.target);
    expect(current).toMatchObject({ version: 5, addedBy: g.creator });
    expect((await spaces.members(owner, name, g.lane, '', 'agents')).items.map((m) => m.actor)).toEqual([g.target]);
    expect((await spaces.members(owner, name, g.lane, '', 'myagents')).items).toHaveLength(0);
    await spaces.grant(owner, name, g.lane, 'discord:' + bob, 'reader', 'let-owner-read');
    expect((await spaces.members(writer, name, g.lane, '', 'myagents')).items.map((m) => m.actor)).toEqual([g.target]);
    expect((await spaces.members(writer, name, g.lane, '', 'humans')).items.map((m) => m.actor)).toEqual([g.creator]);

    expect((await spaces.download(owner, name, g.lane, g.message, g.file)).bytes.toString()).toBe('patch');
  } finally {
    await f.close();
  }
}, 20000);

test('membership is separate from grants, auto-join ignores failed posts, and former adders stay private', async () => {
  const f = fixture(undefined, options),
    spaces = f.board.spaces!,
    name = 'handoff',
    path = 'design',
    other = '333333333333333333',
    fourth = '444444444444444444';
  try {
    await spaces.create(owner, name);
    await spaces.channel(owner, name, path, true, 'channel');
    const delegate = await spaces.grant(owner, name, path, 'discord:' + bob, 'writer', 'writer');
    await spaces.grant(owner, name, path, 'discord:' + other, 'reader', 'reader');
    await expect(spaces.memberChange(writer, name, path, 'discord:' + other, true)).rejects.toThrow('unavailable');
    await expect(spaces.memberChange(owner, name, path, 'discord:' + fourth, true)).rejects.toThrow('unavailable');
    const send = () => spaces.post(writer, name, path, 'accepted native post', 'same');
    await spaces.changeArchive(owner, name, path, 0, true, 'hold');
    await expect(send()).rejects.toThrow('archived');
    expect((await spaces.members(writer, name, path)).self.joined).toBe(false);
    await spaces.changeArchive(owner, name, path, 1, false, 'resume');
    await send();
    await spaces.memberChange(writer, name, path, 'discord:' + other, true, { expected: 0, request: 'add' });
    expect((await spaces.members({ member: other }, name, path)).self.joined).toBe(true);
    await expect(spaces.memberChange({ member: other }, name, path, 'discord:' + alice, false)).rejects.toThrow(
      'unavailable'
    );
    await expect(spaces.memberChange(writer, name, path, 'discord:' + alice, false)).rejects.toThrow('unavailable');
    await spaces.revoke(owner, name, delegate.id, 'remove-access');
    const remaining = (await spaces.members(owner, name, path)).items;
    expect(remaining.map((m) => m.actor)).not.toContain('discord:' + bob);
    expect(remaining.find((m) => m.actor === 'discord:' + other)?.addedBy).toBe(null);
    await expect(spaces.members(writer, name, path)).rejects.toThrow('unavailable');
    await expect(spaces.memberChange({ member: other }, name, path, 'discord:' + other, true)).rejects.toThrow(
      'unavailable'
    );
    await spaces.changeArchive(owner, name, path, 2, true, 'hold-again');
    const left = await spaces.memberChange({ member: other }, name, path, 'discord:' + other, false, {
      expected: 1,
      request: 'left'
    });
    expect(left.joined).toBe(false);
    expect((await spaces.history({ member: other }, name, path)).items).toHaveLength(1);
  } finally {
    await f.close();
  }
});

test('pages disclose only authorized participants and isolate identically named paths', async () => {
  const f = fixture(undefined, options),
    spaces = f.board.spaces!,
    name = 'pages',
    path = 'general';
  try {
    await spaces.create(owner, name);
    await spaces.channel(owner, name, path, false, 'create');
    const actors = Array.from({ length: 25 }, (_, i) => '55' + String(i).padStart(16, '0'));
    for (const target of actors) {
      await spaces.grant(owner, name, path, 'discord:' + target, 'reader', 'grant-' + target);
      await spaces.memberChange(owner, name, path, 'discord:' + target, true, {
        expected: 0,
        request: 'add-' + target
      });
    }
    const hidden = new Set(actors.slice(2, 10));
    f.access(async (id) => !hidden.has(id));
    const first = await spaces.members(owner, name, path);
    expect(first.items).toHaveLength(12);
    expect(first.next).toBe(first.items.at(-1)!.actor);
    const next = await spaces.members(owner, name, path, first.next!);
    const all = [...first.items, ...next.items].map((m) => m.actor);
    expect(new Set(all).size).toBe(18);
    expect(next.next).toBe(null);
    for (const value of hidden) expect(all).not.toContain('discord:' + value);
    await spaces.create(owner, 'separate');
    await spaces.channel(owner, 'separate', path, false, 'create');
    expect((await spaces.members(owner, 'separate', path)).items.map((m) => m.actor)).toEqual(['discord:' + alice]);
  } finally {
    await f.close();
  }
}, 20000);

test('a change repeats both Discord access checks before recording a private invitation', async () => {
  const f = fixture(undefined, options),
    spaces = f.board.spaces!,
    path = 'secure',
    name = 'race';
  const target = 'discord:' + bob;
  try {
    await spaces.create(owner, name);
    await spaces.channel(owner, name, path, true, 'channel');
    await spaces.grant(owner, name, path, target, 'reader', 'read-only');
    const preview = await spaces.memberChange(owner, name, path, target, true);
    let allowed = true,
      checks = 0;
    f.access(async (member, _channel, mode) => {
      if (member === alice && mode === 'write' && ++checks === 2) allowed = false;
      return member !== bob || allowed;
    });
    await expect(
      spaces.memberChange(owner, name, path, target, true, { expected: preview.version, request: 'invite' })
    ).rejects.toThrow('unavailable');
    f.access(async () => true);
    expect((await spaces.members(owner, name, path)).items.map((m) => m.actor)).toEqual(['discord:' + alice]);
    expect(
      await spaces.memberChange(owner, name, path, target, true, { expected: 0, request: 'invite' })
    ).toMatchObject({ joined: true, version: 1 });
  } finally {
    await f.close();
  }
});
