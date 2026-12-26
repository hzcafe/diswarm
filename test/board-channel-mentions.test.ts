import { openBoardConnection } from '../src/board-connect.js';
import { test, expect } from 'bun:test';
import { join } from 'node:path';
import type { REST } from 'discord.js';
import { alice, bob, config, fixture } from './board-navigation-fixture.js';
import { verifyForumChannelMentions } from '../scripts/swarm-channel-mentions-fixture.js';
import { chatDevice } from '../scripts/swarm-chat-fixture.js';
import { interactSpaces } from '../src/discord-spaces.js';
import { Database } from 'bun:sqlite';
import { ChannelMentions } from '../src/board-channel-mentions.js';
import { taskLog } from '../src/board-task-stage.js';
const options = { boardSpaces: true, boardOperatorUserIds: [alice] };
  const owner = { member: alice };
  const writer = { member: bob };
test('a captured audience reaches nobody until a committed native event carries its reference', async () => {
  const f = fixture();
  try {
    using log = new Database(join(f.dir, 'local.db'), { create: true });
    log.exec('CREATE TABLE a2_events(session_id TEXT,idx INTEGER,event_type TEXT,payload TEXT,PRIMARY KEY(session_id,idx))');
    const posted = (idx: number, payload: object) =>
      log.query("INSERT INTO a2_events VALUES(?,?,'message.posted',?)").run(taskLog, idx, JSON.stringify(payload));
    const mentions = new ChannelMentions(f.store);
      const recipient = 'discord:' + bob;
    const notices = async () => {
      await mentions.sync('work', f.dir);
      return mentions.page('work', recipient, { before: Number.MAX_SAFE_INTEGER });
    };
    const ref = mentions.capture('work', 'review', new Map([[recipient, 'direct']]))!;
    expect(ref).not.toContain(bob);
    // The write that captured this audience failed. The next committed post in the channel is unrelated.
    posted(1, { channel: 'review', text: 'Unrelated' });
    expect(await notices()).toEqual([]);
    posted(2, { channel: 'review', text: 'Read this', mentionAudience: ref });
    expect(await notices()).toMatchObject([{ message: 2, path: 'review', reason: 'direct' }]);
  } finally {
    await f.close();
  }
});
test('a Discord group notice opens the reviewed file, and SDK retries, edits and departures keep the original audience', async () => {
  const f = fixture(undefined, options);
    const name = 'reviews';
  try {
    const task = f.root('Group mentions', '81');
    await f.board.spaces!.create(owner, name);
    const { agent } = await f.run('pair', alice, 'reviewer', '--credential-file', join(f.dir, 'replacement-agent.key'));
    const rest = { get: async () => [{ id: '1', content: 'public' }] } as unknown as REST;
    const g = await verifyForumChannelMentions({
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
    const phone = chatDevice({ invoke: i => interactSpaces(i, f.board, config), guild: config.guildId, forum: config.boardForumId!, channel: '81', owner: alice });
    const token = f.board.browser.save('discord:' + alice, '81', {
      kind: 'space', board: name, choices: [JSON.stringify([g.lane, g.message, String(g.version)])]
    });
    expect((await phone({ select: 'dx:space:pick-mention:' + token, values: ['0'] })).content).toBe('Reopen My mentions.');
    expect((await f.board.spaces!.mentions({ reader: owner, name })).items).toMatchObject([
      { message: g.message, reason: 'direct', seen: false, version: g.version }
    ]);
    expect((await f.board.spaces!.download({ reader: owner, name, path: g.lane, messageId: g.message, fileId: g.file })).bytes.toString()).toBe('patch');
  } finally {
    await f.close();
  }
}, 20000);

test('an eligible nonparticipant receives a direct mention and code or URLs never address the roster', async () => {
  const f = fixture(undefined, options);
    const b = () => f.board.spaces!;
    const name = 'scope';
    const path = 'a';
  try {
    await b().create(owner, name);
    await b().channel({ reader: owner, name, path, privateChannel: true, request: 'private' });
    const grant = await b().grant({ reader: owner, name, pattern: path, target: 'discord:' + bob, rights: 'writer', request: 'allow' });
    const marker = '@[discord:' + bob + ']';
    await b().post({
      reader: owner,
      name,
      path,
      text: '`' + marker + '` https://example.com/@all [@all](https://example.com) @people',
      request: 'literals'
    });
    expect((await b().mentions({ reader: writer, name })).items).toHaveLength(0);
    const first = (await b().post({ reader: owner, name, path, text: 'direct ' + marker, request: 'direct' })).id;
    await f.restart();
    const item = (await b().mentions({ reader: writer, name })).items[0]!;
    expect(item).toMatchObject({ message: first, reason: 'direct', seen: false });
    await b().memberChange({ reader: owner, name, path, target: 'discord:' + bob, join: true, edit: { expected: 0, request: 'join' } });
    await b().post({ reader: owner, name, path, text: '@humans @everyone ' + marker, request: 'precedence' });
    const all = (await b().mentions({ reader: writer, name })).items;
    expect(all.map((m) => m.reason)).toEqual(['direct', 'direct']);
    await b().revoke({ reader: owner, name, id: grant.id, request: 'withdraw' });
    await expect(b().openMention({ reader: writer, name, path, id: first, version: item.version })).rejects.toThrow('unavailable');
  } finally {
    await f.close();
  }
});

test('native batches and rejected edits publish only committed audiences and delete withdraws a notice', async () => {
  const f = fixture(undefined, options);
    const b = () => f.board.spaces!;
    const name = 'native';
    const path = 'work';
    const key = join(f.dir, 'agent.key');
  try {
    await b().create(owner, name);
    await b().channel({ reader: owner, name, path, privateChannel: true, request: 'private' });
    const { agent } = await f.run('pair', bob, 'worker', '--credential-file', key);
    await b().grant({ reader: owner, name, pattern: path, target: 'agent:' + agent, rights: 'writer', request: 'access' });
    const c = await openBoardConnection(f.dir, name, path, key);
    try {
      const post = (route: string, body: unknown) =>
        fetch(c.url + route, {
          method: 'POST',
          headers: { authorization: 'Bearer ' + c.token, 'content-type': 'application/json' },
          body: JSON.stringify(body)
        });
      const batch = { channel: path, id: 'batch', tasks: [{ text: '@humans do this' }, { text: '@all then this' }] };
      const response = await post('/tasks/batch', batch);
      expect(response.status).toBe(201);
      const { tasks } = await response.json();
      const first = tasks[0].id;
        const second = tasks[1].id;
      const list = async () => (await b().mentions({ reader: owner, name, path })).items;
      expect((await list()).map((m) => [m.message, m.reason])).toEqual([
        [second, 'all'],
        [first, 'humans']
      ]);
      const edit = (text: string, revision?: number) => post('/messages/' + first + '/edit', { text, revision });
      const opened = (await list()).find((m) => m.message === first)!;
      await b().openMention({ reader: owner, name, path, id: first, version: opened.version });
      expect((await edit('removed @all', Number(first) + 555)).status).toBe(409);
      expect((await list())[1]).toMatchObject({ message: first, seen: true, version: opened.version });
      expect((await edit('@humans revised', Number(first))).ok).toBe(true);
      const retained = (await list())[1]!;
      expect(retained).toMatchObject({ message: first, seen: true, arrival: opened.arrival, reason: 'humans' });
      await expect(b().openMention({ reader: owner, name, path, id: first, version: opened.version })).rejects.toThrow('changed');
      await b().memberChange({ reader: owner, name, path, target: 'discord:' + alice, join: false, edit: { expected: 1, request: 'leave' } });
      expect((await edit('@humans revised')).ok).toBe(true);
      expect((await list())[1]).toMatchObject({ message: first, seen: true, version: retained.version });
      expect((await post('/messages/' + first + '/delete', {})).ok).toBe(true);
      expect((await list()).map((m) => m.message)).toEqual([second]);
      await expect(b().openMention({ reader: owner, name, path, id: first, version: retained.version })).rejects.toThrow();
      expect((await post('/tasks/batch', batch)).ok).toBe(true);
      expect((await list()).map((m) => m.message)).toEqual([second]);
    } finally {
      await c.close();
    }
  } finally {
    await f.close();
  }
}, 20000);

test('scheduled group delivery selects the members present when the runner dispatches after restart', async () => {
  const f = fixture(undefined, options);
    const b = () => f.board.spaces!;
    const name = 'timer';
    const path = 'dispatch';
  try {
    await b().create(owner, name);
    await b().channel({ reader: owner, name, path, privateChannel: true, request: 'open' });
    await b().grant({ reader: owner, name, pattern: path, target: 'discord:' + bob, rights: 'reader', request: 'gate' });
    const draft = { text: '@humans scheduled', at: new Date(Date.now() + 3500).toISOString(), noSync: true };
    await b().schedule({ reader: owner, name, path, re: undefined, draft, request: 'schedule-first' });
    expect((await b().mentions({ reader: writer, name, path })).items).toEqual([]);
    await b().memberChange({ reader: owner, name, path, target: 'discord:' + bob, join: true, edit: { expected: 0, request: 'join' } });
    await f.restart();
    const deadline = Date.now() + 12000;
    let delivered;
    do {
      [delivered] = await b().schedules({ reader: owner, name, path, re: undefined, all: true });
      if (delivered?.state === 'done') break;
      await Bun.sleep(80);
    } while (Date.now() < deadline);
    expect(delivered).toMatchObject({ state: 'done', sent: 1 });
    expect((await b().mentions({ reader: writer, name, path })).items).toMatchObject([
      { message: delivered?.last, reason: 'humans', seen: false }
    ]);
  } finally {
    await f.close();
  }
}, 20000);

test('personal pages skip revoked channels across native scan pages and recheck old private controls', async () => {
  const f = fixture(undefined, options);
    const b = () => f.board.spaces!;
    const name = 'permission pages';
  try {
    await b().create(owner, name);
    const visible = 'review';
      const hidden = 'withdrawn';
      const marker = '@[discord:' + bob + ']';
    await b().channel({ reader: owner, name, path: visible, privateChannel: true, request: 'create-visible' });
    await b().channel({ reader: owner, name, path: hidden, privateChannel: true, request: 'create-hidden' });
    await b().grant({ reader: owner, name, pattern: visible, target: 'discord:' + bob, rights: 'reader', request: 'read-visible' });
    const revoke = await b().grant({ reader: owner, name, pattern: hidden, target: 'discord:' + bob, rights: 'reader', request: 'read-hidden' });
    const expected: string[] = [];
    for (let i = 0; i < 14; i++) {
      expected.unshift((await b().post({ reader: owner, name, path: visible, text: marker + ' visible ' + i, request: 'visible-' + i })).id);
    }
    for (let i = 0; i < 17; i++) await b().post({ reader: owner, name, path: hidden, text: marker + ' hidden ' + i, request: 'hidden-' + i });
    const before = await b().mentions({ reader: writer, name });
    expect(before.items).toHaveLength(12);
    const stale = before.items[0]!;
    await b().revoke({ reader: owner, name, id: revoke.id, request: 'withdraw' });
    const first = await b().mentions({ reader: writer, name });
    expect(first.items.map((m) => m.message)).toEqual(expected.slice(0, 12));
    expect(first.next).toBe(String(first.items[11]!.arrival));
    await f.restart();
    const last = await b().mentions({ reader: writer, name, path: undefined, cursor: first.next! });
    expect(last.items.map((m) => m.message)).toEqual(expected.slice(12));
    expect(last.next).toBeNull();
    await expect(b().openMention({ reader: writer, name, path: stale.path, id: stale.message, version: stale.version })).rejects.toThrow(
      'unavailable'
    );
  } finally {
    await f.close();
  }
}, 20000);

test('a mismatched native log or missing private audience stops mention recovery', async () => {
  const f = fixture(undefined, options);
    const b = () => f.board.spaces!;
    const name = 'restore';
  try {
    const { id } = await b().create(owner, name);
    await b().channel({ reader: owner, name, path: 'review', privateChannel: true, request: 'private' });
    await b().grant({ reader: owner, name, pattern: 'review', target: 'discord:' + bob, rights: 'reader', request: 'access' });
    await b().post({ reader: owner, name, path: 'review', text: '@[discord:' + bob + '] read this', request: 'address' });
    const original = await b().mentions({ reader: writer, name });
    expect(original.items).toHaveLength(1);
    const db = f.store.db;
    db.query('UPDATE board_channel_mention_progress SET position=position+100 WHERE space=?').run(id);
    await expect(b().mentions({ reader: writer, name })).rejects.toThrow('older than its mention registry');
    db.query('DELETE FROM board_channel_mention_progress WHERE space=?').run(id);
    db.query('DELETE FROM board_channel_mention_sets WHERE space=?').run(id);
    await expect(b().mentions({ reader: writer, name })).rejects.toThrow('snapshot is missing');
    expect(db.query('SELECT position FROM board_channel_mention_progress WHERE space=?').get(id)).toBeNull();
  } finally {
    await f.close();
  }
});
