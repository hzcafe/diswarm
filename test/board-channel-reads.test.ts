import type { REST } from 'discord.js';
import { credentialCommands } from '../scripts/board-cli-fixture.js';
import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { alice, bob, fixture, forum, config } from './board-navigation-fixture.js';
import { openBoardConnection } from '../src/board-connect.js';
import { chatDevice } from '../scripts/swarm-chat-fixture.js';
import { interactSpaces } from '../src/discord-spaces.js';
import { ChannelReads } from '../src/board-channel-reads.js';
import { taskLog } from '../src/board-task-stage.js';

const options = { boardSpaces: true, boardOperatorUserIds: [alice], allowedUserIds: [alice, bob] };
const owner = { member: alice };
  const peer = { member: bob };
  const board = 'work';
  const path = 'reviews/patch';

test('a reader finishing an older snapshot cannot restore a post a newer reader saw deleted', async () => {
  const f = fixture();
  try {
    using log = new Database(join(f.dir, 'local.db'), { create: true });
    log.exec('CREATE TABLE a2_events(session_id TEXT,idx INTEGER,event_type TEXT,payload TEXT,PRIMARY KEY(session_id,idx))');
    log.query(`WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n<513)
      INSERT INTO a2_events SELECT ?,n,'message.posted',? FROM ids`).run(taskLog, JSON.stringify({ channel: path, by: { principal: alice } }));
    const reads = new ChannelReads(f.store);
    const earlier = reads.sync(board, f.dir);
    expect(f.store.db.query('SELECT head FROM board_read_projection WHERE space=?').get(board)).toEqual({ head: 512 });
    log.query("INSERT INTO a2_events VALUES(?,514,'message.deleted',?)").run(taskLog, JSON.stringify({ id: 513 }));
    expect(await reads.sync(board, f.dir)).toBe(514);
    expect(await earlier).toBe(513);
    expect(f.store.db.query('SELECT id FROM board_read_messages WHERE space=? AND id=513').get(board)).toBeNull();
    expect(f.store.db.query('SELECT head FROM board_read_projection WHERE space=?').get(board)).toEqual({ head: 514 });
  } finally { await f.close(); }
});

test('channel, thread and board acknowledgements advance only to the displayed head and current audience', async () => {
  const f = fixture(undefined, options);
    const b = () => f.board.spaces!;
    const key = join(f.dir, 'worker.key');
  try {
    await b().create(owner, board);
    await b().channel(owner, board, path, true, 'path');
    const root = await b().post(owner, board, path, 'review root', 'root');
    await f
      .run('pair', alice, 'writer', '--credential-file', key)
      .then((r) => b().grant(owner, board, path, 'agent:' + r.agent, 'writer', 'worker'));
    await b().grant(owner, board, path, 'discord:' + bob, 'reader', 'reader');
    const cli = credentialCommands(f.run, key, 'space');
    async function post(text: string, re?: string) {
      const c = await openBoardConnection(f.dir, board, path, key);
      try {
        const r = await fetch(c.url + '/messages', {
          method: 'POST',
          headers: { authorization: 'Bearer ' + c.token, 'content-type': 'application/json' },
          body: JSON.stringify(re ? { re, text } : { channel: path, text })
        });
        if (!r.ok) throw new Error(await r.text());
        return (await r.json()).message.id as string;
      } finally {
        await c.close();
      }
    }
    expect((await cli('unread', board, path)).unread).toBe(0);
    await post('someone else started a topic');
    await post('first reply', root.id);
    const own = await b().unread(owner, board, path);
      const other = await b().unread(peer, board, path);
    expect(own).toMatchObject({ unread: 1, forMe: 1, threads: 1 });
    expect(other).toMatchObject({ unread: 1, forMe: 0, threads: 0 });
    await expect(b().markRead(peer, board, own.receipt)).rejects.toThrow();
    const mobile = chatDevice({
      invoke: (i) => interactSpaces(i, f.board, { ...config, ...options }),
      guild: config.guildId,
      forum,
      channel: '81',
      owner: alice,
    });
    const panel = await mobile({ command: 'space', strings: { board, path } });
    const info = await mobile({ button: panel.control('Channel info') });
    const unread = await mobile({ button: info.control('Unread') });
    const recent = await post('arrived after phone opened');
    const marked = await mobile({ button: unread.control('Mark channel read') });
    expect(marked.content).toContain('1 new post · 1 for me');
    const th = await mobile({ select: marked.control('Open an unread thread'), values: ['0'] });
    await post('second reply', root.id);
    const again = await mobile({ button: th.control('Mark thread read') });
    expect(again.content).toContain('1 reply for me');
    const exact = await mobile({ button: again.control('Open first unread reply') });
    expect(exact.embeds[0]!.description).toBe('second reply');
    await b().followThread(peer, board, path, root.id, true);
    expect((await b().unread(peer, board, path, root.id)).forMe).toBe(0);
    await post('third reply', root.id);
    await b().followThread(peer, board, path, root.id, true);
    expect((await b().unread(peer, board, path, root.id)).forMe).toBe(1);
    await b().followThread(peer, board, path, root.id, false);
    await post('@[discord:' + bob + '] direct mention', root.id);
    expect((await b().unread(peer, board, path, root.id)).forMe).toBe(1);
    const beta = 'beta';
      const gamma = 'gamma';
    for (const p of [beta, gamma]) await b().channel(owner, board, p, true, p);
    const g = await b().grant(owner, board, beta, 'discord:' + bob, 'reader', 'beta-reader');
    await b().post(owner, board, beta, 'beta root', 'beta-root');
    await b().post(owner, board, gamma, 'gamma root', 'gamma-root');
    const all = await b().unread(peer, board);
    expect(all.items.map((x) => x.key)).not.toContain(gamma);
    await b().revoke(owner, board, g.id, 'revoke');
    await b().grant(owner, board, gamma, 'discord:' + bob, 'reader', 'gamma-reader');
    await post('after mark-all panel opened');
    await f.restart();
    expect(await b().markRead(peer, board, all.receipt)).toEqual({ channels: 1 });
    const current = await b().unread(peer, board, path);
    expect(current).toMatchObject({ unread: 1, forMe: 0, threads: 0 });
    expect((await b().unread(peer, board, gamma)).unread).toBe(1);
    await b().grant(owner, board, beta, 'discord:' + bob, 'reader', 'beta-again');
    expect((await b().unread(peer, board, beta)).unread).toBe(1);
    await b().markRead(owner, board, own.receipt);
    expect((await b().unread(owner, board, path)).unread).toBe(2);
    expect((await cli('unread', board, path)).unread).toBe(0);
    await expect(b().unread(peer, board, path, 'h' + recent)).rejects.toThrow();
  } finally {
    await f.close();
  }
}, 30000);

test('an imported archive adds no unread posts and a Board acknowledgement spans pages of readable channels', async () => {
  const f = fixture(undefined, options);
    const b = f.board.spaces!;
  try {
    const { prepareHistory } = await import('../src/msgboard-bundle.js');
    await b.create(owner, board);
    const archive = 'archive';
    await b.channel(owner, board, archive, false, 'archive');
    await b.grant(owner, board, '*', 'discord:' + bob, 'reader', 'reader');
    const bundle = await prepareHistory(f.dir, forum, join(import.meta.dir, 'fixtures/msgboard-public-channel.zip'));
    const preview = await b.transferHistory(owner, board, archive, bundle.digest);
    await b.transferHistory(owner, board, archive, bundle.digest, preview.expected);
    expect((await b.history(peer, board, archive)).items.length).toBeGreaterThan(0);
    expect((await b.unread(peer, board, archive)).unread).toBe(0);
    for (let i = 0; i < 14; i++) {
      const channelPath = 'review/' + String(i).padStart(2, '0');
      await b.channel(owner, board, channelPath, false, channelPath);
      await b.post(owner, board, channelPath, 'pending', channelPath + '-post');
    }
    const all = await b.unread(peer, board);
      const next = await b.unread(peer, board, undefined, undefined, all.next!);
    expect(all.items.length).toBe(12);
    expect(next.items.map((e) => e.key)).toEqual(['review/12', 'review/13']);
    expect(next.unread).toBe(14);
    await b.post(owner, board, 'review/13', 'newer', 'new');
    await b.markRead(peer, board, all.receipt);
    expect((await b.unread(peer, board)).items.map((e) => [e.key, e.unread])).toEqual([['review/13', 1]]);
  } finally {
    await f.close();
  }
}, 30000);

test('the private read-position fixture verifies the same patch and keeps actor receipts separate', async () => {
  const f = fixture(undefined, options);
  try {
    await f.board.spaces!.create(owner, board);
    const { agent } = await f.run('pair', alice, 'reviewer', '--credential-file', join(f.dir, 'replacement-agent.key'));
    const task = f.root('Channel read positions', '81');
    const { verifyForumReadPositions } = await import('../scripts/swarm-read-positions-fixture.js');
    const result = await verifyForumReadPositions({
      board: f.board,
      store: f.store,
      config: { ...config, ...options, stateDir: f.dir },
      rest: { get: async () => [{ id: '1', content: 'public' }] } as unknown as REST,
      post: '81',
      owner: alice,
      name: board,
      task: task.id,
      agent,
      patch: Buffer.from('patch'),
    });
    expect(result.bytes).toBe(5);
  } finally {
    await f.close();
  }
}, 20000);

test('a deleted message withdraws its unread count and expired receipts can be refreshed', async () => {
  const f = fixture(undefined, options);
    const b = f.board.spaces!;
    const key = join(f.dir, 'agent.key');
  try {
    await b.create(owner, board);
    await b.channel(owner, board, path, true, 'path');
    const { agent } = await f.run('pair', alice, 'writer', '--credential-file', key);
    await b.grant(owner, board, path, 'agent:' + agent, 'writer', 'worker');
    const c = await openBoardConnection(f.dir, board, path, key);
    try {
      const send = async (route: string, body: object) => {
        const res = await fetch(c.url + route, {
          method: 'POST',
          headers: { authorization: 'Bearer ' + c.token, 'content-type': 'application/json' },
          body: JSON.stringify(body)
        });
        if (!res.ok) throw new Error(await res.text());
        return res.json();
      };
      const { message } = await send('/messages', { channel: path, text: 'Temporary post' });
      const once = await b.unread(owner, board, path);
      expect(once.unread).toBe(1);
      await send('/messages/' + message.id + '/delete', {});
      expect((await b.unread(owner, board, path)).unread).toBe(0);
      f.store.db.query('UPDATE board_browser_controls SET expires=0 WHERE token=?').run(once.receipt);
      await expect(b.markRead(owner, board, once.receipt)).rejects.toThrow('unavailable');
      expect(await b.markRead(owner, board, (await b.unread(owner, board, path)).receipt)).toEqual({ channels: 1 });
      f.store.db.query('UPDATE board_read_enrollment SET head=100000 WHERE actor=?').run('agent:' + agent);
      await expect(b.unread(owner, board, path)).rejects.toThrow('matching backup');
    } finally {
      await c.close();
    }
  } finally {
    await f.close();
  }
});
