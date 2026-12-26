import { credentialCommands } from '../scripts/board-cli-fixture.js';
import { openBoardConnection } from '../src/board-connect.js';
import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { alice, bob, config, fixture, forum } from './board-navigation-fixture.js';
import { profilePhone, rosterProfile } from '../scripts/swarm-profile-fixture.js';

const noop = () => {};

test('task profiles use readable discussions, count original authors and preserve the latest declared runtime on a retry', async () => {
  const manager = '333333333333333333';
    const opts = { allowedUserIds: [alice, bob, manager], boardOperatorUserIds: [manager] };
  let withdrawOnLookup = noop;
  const f = fixture(async (kind, id) => {
    if (kind === 'actor' && id === alice) withdrawOnLookup();
    return [];
  }, opts);
  const phone = (member: string) => profilePhone({ board: () => f.board, config, channel: forum, member });
  const key = join(f.dir, 'worker.key');
    const otherKey = join(f.dir, 'other.key');
  let showSecret = false;
  f.access(async (member, ch) => member === alice || ch !== '82' || showSecret);
  try {
    const first = f.root('Open', '81');
      const hidden = f.root('Hidden', '82');
    const a = await f.run('pair', alice, 'Orion', '--credential-file', key);
      const actor = 'agent:' + a.agent;
    const b = await f.run('pair', alice, 'Hidden-sibling', '--credential-file', otherKey);
    const worker = credentialCommands(f.run, key);
    await worker('runtime', 'set', '{"model":"declared","tools":["bun","bun"]}', '--request-id', 'register');
    await expect(worker('runtime', 'set', '{"private":true}')).rejects.toThrow('Unknown runtime');
    f.post(first.id, { text: 'visible' }, actor);
    f.post(hidden.id, { text: 'hidden' }, actor);
    f.post(hidden.id, { text: 'hidden sibling' }, 'agent:' + b.agent);
    const guest = phone(bob);
      const owner = phone(alice);
    const show = (m: ReturnType<typeof phone>, id: string) =>
      m({ command: 'directory', strings: { profile: id } });
    const get = async (m: ReturnType<typeof phone>, id: string) => {
      const card = await show(m, id);
        const download = await m({ button: card.control('Download details') });
      return JSON.parse(download.files[0]!.attachment.toString());
    };
    const partial = await get(guest, actor);
    expect(partial.activity.channels).toEqual([{ channel: '81', count: 1 }]);
    expect(partial.runtime.fields).toEqual({ model: 'declared', tools: ['bun'] });
    expect(partial.activity.daily.reduce((n: number, d: { count: number }) => n + d.count, 0)).toBe(1);
    expect(partial.activity.first).toBe(partial.activity.last);
    expect((await show(guest, 'agent:' + b.agent)).content).toContain('unavailable');
    expect((await get(guest, 'discord:' + alice)).agents.map((entry: { agent: string }) => entry.agent)).toEqual([a.agent]);
    const original = { channel: '81', message: '123', author: alice };
    f.post(first.id, { text: 'original', source: original }, actor);
    f.post(first.id, { text: 'edited', source: { ...original, editedAt: Date.now() } }, actor);
    expect((await get(guest, actor)).activity.count).toBe(2);
    f.board.removeMessage('81', original.message);
    expect((await get(guest, actor)).activity.count).toBe(1);
    const all = await get(owner, actor);
    expect(all.activity.count).toBe(2);
    const old = await show(owner, actor);
    const modal = await owner({ button: old.control('Edit runtime') });
    await worker('runtime', 'set', '{"host":"explicit fixture host"}');
    expect((await owner({ submit: modal.modal!.custom_id, body: 'null' })).content).toContain('changed');
    const fresh = await show(owner, actor);
    const clear = await owner({ button: fresh.control('Edit runtime') });
    await owner({ submit: clear.modal!.custom_id, body: 'null' });
    await worker('runtime', 'set', '{"tools":["bun"],"model":"declared"}', '--request-id', 'register');
    expect((await get(guest, actor)).runtime).toBe(null);
    await expect(worker('runtime', 'set', '{"version":"different"}', '--request-id', 'register')).rejects.toThrow(
      'different'
    );
    f.board.act(first.owner, 'assign', { action: 'assign', id: first.id, assignee: actor });
    expect((await worker('participant', first.id, 'me')).activity.count).toBe(1);
    await expect(worker('participant', hidden.id, 'me')).rejects.toThrow();
    showSecret = true;
    withdrawOnLookup = () => {
      showSecret = false;
    };
    const denied = await show(guest, 'discord:' + alice);
    expect(denied.files).toHaveLength(0);
    expect(denied.content).toContain('access changed');
    await f.restart();
    const restored = await get(owner, actor);
    expect(restored.runtime).toBe(null);
    expect(restored.activity.count).toBe(2);
  } finally {
    await f.close();
  }
});
test('runtime and picture edits replay independently and roll back with their receipts', async () => {
  const f = fixture();
  const worker = credentialCommands(f.run, join(f.dir, 'worker.key'));
  try {
    const { agent } = await worker('pair', alice, 'Worker');
    const actor = 'agent:' + agent;
    for (const [table, write] of [
      ['board_agent_runtime_requests', (value: number, key: string) =>
        worker('runtime', 'set', JSON.stringify({ version: String(value) }), '--request-id', key)],
      ['board_picture_changes', (value: number, key: string) =>
        worker('picture', 'pattern', String(value), '--request-id', key)]
    ] as const) {
      expect(await write(1, 'first')).toEqual({ actor, appliedRevision: 1 });
      expect(await write(2, 'second')).toEqual({ actor, appliedRevision: 2 });
      expect(await write(1, 'first')).toEqual({ actor, appliedRevision: 1 });
      f.store.db.exec(`CREATE TRIGGER reject_receipt BEFORE INSERT ON ${table}
        BEGIN SELECT raise(ABORT, 'receipt failed'); END`);
      await expect(write(3, 'third')).rejects.toThrow('receipt failed');
      f.store.db.exec('DROP TRIGGER reject_receipt');
      expect(await write(3, 'third')).toEqual({ actor, appliedRevision: 3 });
    }
  } finally {
    await f.close();
  }
});

test('a named Board profile keeps private channels out of counts and a withdrawn roster clears old attachments', async () => {
  const f = fixture(undefined, { boardSpaces: true, allowedUserIds: [alice, bob], boardOperatorUserIds: [alice] });
  const founder = { member: alice };
    const guest = profilePhone({ board: () => f.board, config, channel: '81', member: bob });
  const key = join(f.dir, 'worker.key');
  try {
    const { agent } = await f.run('pair', alice, 'Worker', '--credential-file', key);
    const target = 'agent:' + agent;
      const spaces = f.board.spaces!;
      const name = 'lab';
    await spaces.create(founder, name);
    for (const path of ['show', 'hide']) {
      await spaces.channel({ reader: founder, name, path, privateChannel: true, request: path });
      await spaces.grant({ reader: founder, name, pattern: path, target, rights: 'writer', request: 'agent-' + path });
      await f.run('space', 'post', name, path, 'one', '--credential-file', key);
    }
    const connection = await openBoardConnection(f.dir, name, 'hide', key);
    try {
      const sent = await fetch(connection.url + '/messages', {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + connection.token,
          'content-type': 'application/json',
          'x-board-profile': 'reviewer'
        },
        body: JSON.stringify({ channel: 'hide', text: 'Attributed to reviewer', id: 'profile-attribution' })
      });
      expect(sent.ok).toBe(true);
    } finally {
      await connection.close();
    }
    const actual = await f.run('space', 'profile', name, 'me', '--credential-file', key);
    expect(actual.activity.count).toBe(3);
    expect(actual.activity.via).toEqual([{ profile: 'reviewer', count: 1 }]);
    const g = await spaces.grant({ reader: founder, name, pattern: 'show', target: 'discord:' + bob, rights: 'reader', request: 'person' });
    const profile = await rosterProfile(guest, name, 'show', target);
    const data = await guest({ button: profile.control('Download details') });
    const partial = JSON.parse(data.files[0]!.attachment.toString());
    expect(partial.activity.channels).toEqual([{ channel: 'show', count: 1 }]);
    expect(partial.owner).toBeUndefined();
    expect(partial.activity.via).toEqual([]);
    expect(profile.controls.some((c: { label?: string }) => c.label === 'Edit runtime')).toBe(false);
    await spaces.revoke({ reader: founder, name, id: g.id, request: 'revoke' });
    const lost = await guest({ button: profile.control('Download details') });
    expect(lost.content).toContain('unavailable');
    expect(lost.files).toHaveLength(0);
    expect(lost.embeds).toHaveLength(0);
  } finally {
    await f.close();
  }
});

test('a directory profile returns to its original page across a restart', async () => {
  const f = fixture();
  try {
    const task = f.root('Reports', '81');
    for (let i = 0; i < 6; i++) {
      const { agent } = await f.run('pair', alice, 'Reviewer', '--credential-file', join(f.dir, i + '.key'));
      f.post(task.id, { text: 'Reviewed' }, 'agent:' + agent);
    }
    const phone = profilePhone({ board: () => f.board, config, channel: forum, member: alice });
    const first = await phone({ command: 'directory', strings: { query: 'Reviewer' } });
    const next = first.control('Next page');
    await f.restart();
    const second = await phone({ button: next });
    const profile = await phone({ button: second.control('Reviewer') });
    expect(profile.control('Back')).toBe(next);
    expect((await phone({ button: profile.control('Back') })).content).toBe(second.content);
  } finally {
    await f.close();
  }
});
