import { test, expect } from 'bun:test';
import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import type { REST } from 'discord.js';
import { alice, bob, config, fixture } from './board-navigation-fixture.js';
import { verifyForumChannelMembers } from '../scripts/swarm-channel-members-fixture.js';
import { ChannelMembers } from '../src/board-channel-members.js';
import { taskLog } from '../src/board-task-stage.js';

const options = { boardSpaces: true, boardOperatorUserIds: [alice] };
  const owner = { member: alice };
  const writer = { member: bob };
test('a membership sync stops at the log head it found on entry and leaves a later event to the next sync', async () => {
  const f = fixture();
  try {
    using log = new Database(join(f.dir, 'local.db'), { create: true });
    log.exec(
      'CREATE TABLE a2_events(session_id TEXT,idx INTEGER,event_type TEXT,payload TEXT,created_at INTEGER,PRIMARY KEY(session_id,idx))'
    );
    const add = log.query("INSERT INTO a2_events VALUES(?,?,'channel.created',?,?)");
    const created = (idx: number, channel: string) =>
      add.run(taskLog, idx, JSON.stringify({ channel, by: { principal: '' } }), idx);
    for (let i = 1; i <= 513; i++) created(i, 'c' + i);
    const members = new ChannelMembers(f.store);
    // The first page of 512 events commits before the sync first yields.
    const entered = members.sync('work', f.dir);
    created(514, 'late');
    await entered;
    expect(members.origin('work', 'c513')).toBeTruthy();
    expect(members.origin('work', 'late')).toBeNull();
    await members.sync('work', f.dir);
    expect(members.origin('work', 'late')).toBeTruthy();
  } finally {
    await f.close();
  }
});
test('Discord, paired CLI and existing SDK share membership across replay, invitation, access withdrawal and restart', async () => {
  const f = fixture(undefined, options);
    const name = 'participants';
  try {
    const task = f.root('Review member roster', '81');
    await f.board.spaces!.create(owner, name);
    const { agent } = await f.run('pair', bob, 'worker', '--credential-file', join(f.dir, 'replacement-agent.key'));
    const rest = { get: async () => [{ id: '1', content: 'public' }] } as unknown as REST;
    const g = await verifyForumChannelMembers({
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
    });
    await f.restart();
    const spaces = f.board.spaces!;
    expect((await spaces.members({ reader: owner, name, path: g.lane })).items.map((m) => m.actor)).toEqual(['discord:' + alice]);
    await spaces.grant({ reader: owner, name, pattern: g.lane, target: g.target, rights: 'reader', request: 'read-again' });
    const current = (await spaces.members({ reader: owner, name, path: g.lane })).items.find((m) => m.actor === g.target);
    expect(current).toMatchObject({ version: 5, addedBy: g.creator });
    expect((await spaces.members({ reader: owner, name, path: g.lane, after: '', group: 'agents' })).items.map((m) => m.actor)).toEqual([g.target]);
    expect((await spaces.members({ reader: owner, name, path: g.lane, after: '', group: 'myagents' })).items).toHaveLength(0);
    await spaces.grant({ reader: owner, name, pattern: g.lane, target: 'discord:' + bob, rights: 'reader', request: 'let-owner-read' });
    expect((await spaces.members({ reader: writer, name, path: g.lane, after: '', group: 'myagents' })).items.map((m) => m.actor)).toEqual([g.target]);
    expect((await spaces.members({ reader: writer, name, path: g.lane, after: '', group: 'humans' })).items.map((m) => m.actor)).toEqual([g.creator]);

    expect((await spaces.download({ reader: owner, name, path: g.lane, messageId: g.message, fileId: g.file })).bytes.toString()).toBe('patch');
  } finally {
    await f.close();
  }
}, 20000);

test('membership is separate from grants, auto-join ignores failed posts, and former adders stay private', async () => {
  const f = fixture(undefined, options);
    const spaces = f.board.spaces!;
    const name = 'handoff';
    const path = 'design';
    const other = '333333333333333333';
    const fourth = '444444444444444444';
  try {
    await spaces.create(owner, name);
    await spaces.channel({ reader: owner, name, path, privateChannel: true, request: 'channel' });
    const delegate = await spaces.grant({ reader: owner, name, pattern: path, target: 'discord:' + bob, rights: 'writer', request: 'writer' });
    await spaces.grant({ reader: owner, name, pattern: path, target: 'discord:' + other, rights: 'reader', request: 'reader' });
    await expect(spaces.memberChange({ reader: writer, name, path, target: 'discord:' + other, join: true })).rejects.toThrow('unavailable');
    await expect(spaces.memberChange({ reader: owner, name, path, target: 'discord:' + fourth, join: true })).rejects.toThrow('unavailable');
    const send = () => spaces.post({ reader: writer, name, path, text: 'accepted native post', request: 'same' });
    await spaces.changeArchive({ reader: owner, name, path, expected: 0, archived: true, request: 'hold' });
    await expect(send()).rejects.toThrow('archived');
    expect((await spaces.members({ reader: writer, name, path })).self.joined).toBe(false);
    await spaces.changeArchive({ reader: owner, name, path, expected: 1, archived: false, request: 'resume' });
    await send();
    await spaces.memberChange({ reader: writer, name, path, target: 'discord:' + other, join: true, edit: { expected: 0, request: 'add' } });
    expect((await spaces.members({ reader: { member: other }, name, path })).self.joined).toBe(true);
    await expect(spaces.memberChange({ reader: { member: other }, name, path, target: 'discord:' + alice, join: false })).rejects.toThrow(
      'unavailable'
    );
    await expect(spaces.memberChange({ reader: writer, name, path, target: 'discord:' + alice, join: false })).rejects.toThrow('unavailable');
    await spaces.revoke({ reader: owner, name, id: delegate.id, request: 'remove-access' });
    const remaining = (await spaces.members({ reader: owner, name, path })).items;
    expect(remaining.map((m) => m.actor)).not.toContain('discord:' + bob);
    expect(remaining.find((m) => m.actor === 'discord:' + other)?.addedBy).toBe(null);
    await expect(spaces.members({ reader: writer, name, path })).rejects.toThrow('unavailable');
    await expect(spaces.memberChange({ reader: { member: other }, name, path, target: 'discord:' + other, join: true })).rejects.toThrow(
      'unavailable'
    );
    await spaces.changeArchive({ reader: owner, name, path, expected: 2, archived: true, request: 'hold-again' });
    const left = await spaces.memberChange({ reader: { member: other }, name, path, target: 'discord:' + other, join: false, edit: {
      expected: 1,
      request: 'left'
    } });
    expect(left.joined).toBe(false);
    expect((await spaces.history({ reader: { member: other }, name, path })).items).toHaveLength(1);
  } finally {
    await f.close();
  }
});

test('pages disclose only authorized participants and isolate identically named paths', async () => {
  const f = fixture(undefined, options);
    const spaces = f.board.spaces!;
    const name = 'pages';
    const path = 'general';
  try {
    await spaces.create(owner, name);
    await spaces.channel({ reader: owner, name, path, privateChannel: false, request: 'create' });
    const actors = Array.from({ length: 25 }, (_, i) => '55' + String(i).padStart(16, '0'));
    for (const target of actors) {
      await spaces.grant({ reader: owner, name, pattern: path, target: 'discord:' + target, rights: 'reader', request: 'grant-' + target });
      await spaces.memberChange({ reader: owner, name, path, target: 'discord:' + target, join: true, edit: {
        expected: 0,
        request: 'add-' + target
      } });
    }
    const hidden = new Set(actors.slice(2, 10));
    f.access(async (id) => !hidden.has(id));
    const first = await spaces.members({ reader: owner, name, path });
    expect(first.items).toHaveLength(12);
    expect(first.next).toBe(first.items.at(-1)!.actor);
    const next = await spaces.members({ reader: owner, name, path, after: first.next! });
    const all = [...first.items, ...next.items].map((m) => m.actor);
    expect(new Set(all).size).toBe(18);
    expect(next.next).toBe(null);
    for (const value of hidden) expect(all).not.toContain('discord:' + value);
    await spaces.create(owner, 'separate');
    await spaces.channel({ reader: owner, name: 'separate', path, privateChannel: false, request: 'create' });
    expect((await spaces.members({ reader: owner, name: 'separate', path })).items.map((m) => m.actor)).toEqual(['discord:' + alice]);
  } finally {
    await f.close();
  }
}, 20000);

test('a change repeats both Discord access checks before recording a private invitation', async () => {
  const f = fixture(undefined, options);
    const spaces = f.board.spaces!;
    const path = 'secure';
    const name = 'race';
  const target = 'discord:' + bob;
  try {
    await spaces.create(owner, name);
    await spaces.channel({ reader: owner, name, path, privateChannel: true, request: 'channel' });
    await spaces.grant({ reader: owner, name, pattern: path, target, rights: 'reader', request: 'read-only' });
    const preview = await spaces.memberChange({ reader: owner, name, path, target, join: true });
    let allowed = true;
      let checks = 0;
    f.access(async (member, _channel, mode) => {
      if (member === alice && mode === 'write' && ++checks === 2) allowed = false;
      return member !== bob || allowed;
    });
    await expect(
      spaces.memberChange({ reader: owner, name, path, target, join: true, edit: { expected: preview.version, request: 'invite' } })
    ).rejects.toThrow('unavailable');
    f.access(async () => true);
    expect((await spaces.members({ reader: owner, name, path })).items.map((m) => m.actor)).toEqual(['discord:' + alice]);
    expect(
      await spaces.memberChange({ reader: owner, name, path, target, join: true, edit: { expected: 0, request: 'invite' } })
    ).toMatchObject({ joined: true, version: 1 });
  } finally {
    await f.close();
  }
});
