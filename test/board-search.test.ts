import { credentialCommands } from '../scripts/board-cli-fixture.js';
import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { MessageFlags, type REST, type ThreadChannel } from 'discord.js';
import { fixture, alice, bob, config, forum } from './board-navigation-fixture.js';

test('current text, stable entries, attachments, actors, UTC dates, exact replies and tombstones survive a search restart', async () => {
  const f = fixture();
  try {
    const root = f.root('Launch evidence', '80');
    const parent = f.post(root.id, { text: 'Reviewed old schematic', source: { channel: '80', message: '101' } });
    const revision = f.post(root.id, {
      text: 'Final turquoise schematic <@!' + bob + '> https://example.test/design',
      source: { channel: '80', message: '101', editedAt: 1000 },
      files: [{ name: 'design.png', kind: 'file', hash: 'a'.repeat(64), size: 20 }]
    });
    const child = f.post(
      root.id,
      { text: 'Approved the schematic', source: { channel: '80', message: '102', replyTo: '101' } },
      'discord:' + bob
    );
    const search = (text: string, sort = 'newest') => f.run('search', 'all', text, '--sort', sort);
    const combined =
      '"turquoise schematic" in:80 has:file has:mention has:link is:edited by:person mentions:' +
      bob +
      ' from:discord:' +
      alice +
      ' on:today';
    const single = await search(combined);
    expect(single.total).toBe(1);
    expect(single.hits[0].highlights.map(([a, b]: [number, number]) => single.hits[0].snippet.slice(a, b))).toEqual([
      'turquoise schematic'
    ]);
    expect(single.hits).toMatchObject([
      { entry: parent, revision, message: '101', actor: 'discord:' + alice, files: ['design.png'] }
    ]);
    expect((await search('sch')).hits.map((h: { entry: number }) => h.entry)).toEqual([child, parent]);
    expect((await search('sch', 'oldest')).hits.map((h: { entry: number }) => h.entry)).toEqual([parent, child]);
    expect((await search('has:replies', 'oldest')).hits.map((h: { entry: number }) => h.entry)).toEqual([root.cursor, parent]);
    expect((await search('is:root')).hits.map((h: { entry: number }) => h.entry)).toEqual([root.cursor]);
    expect((await search('"schematic turquoise"')).hits).toEqual([]);
    expect((await search('old schematic')).hits).toEqual([]);
    await expect(search('after:2026-02-31')).rejects.toThrow('UTC date');
    await expect(search('has:unknown')).rejects.toThrow('has:file');
    f.board.removeMessage('80', '101');
    await f.restart();
    expect((await search('schematic')).hits.map((h: { entry: number }) => h.entry)).toEqual([child]);
    expect((await search(combined)).hits).toEqual([]);
    for (const name of ['inputs', 'approvals', 'bindings'])
      {expect(f.store.db.query('SELECT COUNT(*) AS n FROM ' + name).get()).toEqual({ n: 0 });}
  } finally {
    await f.close();
  }
});

test('private pages hide inaccessible posts before limiting results and recheck current changes across restart', async () => {
  const f = fixture();
  try {
    const visible = f.root('Visible', '81');
      const secret = f.root('Hidden', '82');
    const entries = [];
    for (let i = 0; i < 8; i++)
      {entries.push(
        f.post(visible.id, { text: 'verified report ' + i, source: { channel: '81', message: String(101 + i) } })
      );}
    for (let i = 0; i < 10; i++) f.post(secret.id, { text: 'verified confidential ' + i });
    f.access(async (_member, channel) => channel !== '82');
    const page = await f.mobile('verified', 'relevance');
    expect(page.flags).toBe(MessageFlags.Ephemeral);
    expect(page.content).toContain('8 matches');
    expect(page.content).toContain('**verified**');
    expect(page.content).not.toContain('confidential');
    expect(page.content).toContain('https://discord.com/channels/6/81/108');
    expect(page.content).not.toContain('report 2');
    const button = page.components[0]!.toJSON().components[0]!.custom_id;
    expect((await f.mobile('', '', { token: button, member: bob })).content).toContain('unavailable');
    expect((await f.mobile('', '', { token: button, member: alice, channel: '81' })).content).toContain('unavailable');
    await f.restart();
    f.board.removeMessage('81', '101');
    f.post(visible.id, { text: 'verified new arrival' });
    const next = await f.mobile('', '', { token: button });
    expect(next.components).toHaveLength(0);
    expect(next.content).toContain('7 matches');
    expect(next.content).toContain('report 2');
    expect(next.content).toContain('report 1');
    expect(next.content).not.toContain('report 0');
    expect(next.content).not.toContain('new arrival');
    f.access(async (_member, id) => id === forum);
    expect((await f.mobile('', '', { token: button })).content).toContain('No matching messages');
    expect((await f.mobile('verified')).components).toHaveLength(0);
    const permission = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
    f.access(async (_member, channel) => {
      if (channel === '81') {
        permission.resolve();
        await resume.promise;
      }
      return channel !== '82';
    });
    const pending = f.mobile('verified');
    await permission.promise;
    f.board.unlink('81');
    f.board.act(visible.owner, 'new-post', { action: 'link', id: visible.id, channel: '84', recordAfter: '800' });
    resume.resolve();
    expect((await pending).content).toContain('No matching messages');
    expect((await f.mobile('verified')).content).toContain('No matching messages');
  } finally {
    await f.close();
  }
});

test('assigned search and evidence are bound to the current adoption, including history and cursor replay', async () => {
  const f = fixture();
  try {
    const task = f.root('Entry point', '83');
    const file = join(f.dir, 'agent.key');
    const { agent } = await f.run('pair', alice, 'reviewer', '--credential-file', file);
    const worker = credentialCommands(f.run, file);
    const assign = (assignee: string | null) =>
      f.board.act(task.owner, crypto.randomUUID(), { action: 'assign', id: task.id, assignee });
    assign('agent:' + agent);
    const old = f.post(task.id, { text: 'Retired material', source: { channel: '83', message: '104' } });
    for (let i = 0; i < 7; i++) f.post(task.id, { text: 'Retired note ' + i });
    const first = await worker('search', task.id, 'Retired');
    expect(first.hits).toHaveLength(5);
    await expect(worker('search', 'all', 'Retired')).rejects.toThrow('one assigned task');
    await expect(worker('search', task.id, 'other', '--cursor', first.next)).rejects.toThrow('original search');
    assign(null);
    await expect(worker('search', task.id, 'Retired', '--cursor', first.next)).rejects.toThrow('unavailable');
    f.board.unlink('83');
    f.board.act(task.owner, 'move', { action: 'link', id: task.id, channel: '84', recordAfter: '300' });
    assign('agent:' + agent);
    const fresh = f.post(task.id, { text: 'Current material', source: { channel: '84', message: '301' } });
    expect((await worker('search', task.id, 'material')).hits.map((h: { entry: number }) => h.entry)).toEqual([fresh]);
    expect((await worker('history', task.id)).some((e: { seq: number }) => e.seq === old)).toBe(false);
    expect((await worker('wait', '0', task.id)).some((e: { seq: number }) => e.seq === old)).toBe(false);
    await expect(worker('labels', task.id, '--entry', String(old))).rejects.toThrow('outside');
    await expect(
      worker('file', task.id, String(old), 'a'.repeat(64), '--output', join(f.dir, 'missing'))
    ).rejects.toThrow('outside');
    f.access(async () => false);
    await expect(worker('search', task.id, 'Current')).rejects.toThrow('unavailable');
  } finally {
    await f.close();
  }
});

const noop = () => {};

test('directory finds visible post titles and distinct participants with the same name, then drops a revoked result', async () => {
  const seen: string[] = [];
  let onAliasLookup = noop;
  const f = fixture(async (kind, id) => {
    seen.push(kind + '/' + id);
    if (id === bob) onAliasLookup();
    return kind === 'actor' ? [id === bob ? 'Bob designer' : 'Alice contributor'] : [];
  });
  try {
    const first = f.root('First brief', '91');
      const other = f.root('Other brief', '92');
    const pair = async (i: number) =>
      f.run('pair', alice, 'twin-reviewer', '--credential-file', join(f.dir, i + '.key'));
    const a = await pair(1);
      const b = await pair(2);
      const hidden = await pair(3);
    for (const id of [a.agent, b.agent]) f.post(first.id, { text: 'Review complete' }, 'agent:' + id);
    f.post(first.id, { text: 'Checked' }, 'discord:' + bob);
    f.post(other.id, { text: 'Private review' }, 'agent:' + hidden.agent);
    f.access(async (_member: string, channel: string) =>
      channel === '92' ? false : { name: channel === '91' ? 'Project Lumen' : 'Tasks' }
    );
    const find = (text: string) => f.mobile(text, 'newest', { member: alice, channel: forum, command: 'directory' });
    const found = await find('twin-reviewer');
    expect(found.content).toContain(a.agent);
    expect(found.content).toContain(b.agent);
    expect(found.content).not.toContain(hidden.agent);
    expect((await find('lumen')).content).toContain('/6/91');
    expect((await find('designer')).content).toContain(bob);
    expect(seen).toContain('actor/' + bob);
    const worker = (...args: string[]) => f.run(...args, '--credential-file', join(f.dir, '1.key'));
    f.board.act(first.owner, 'assign', { action: 'assign', id: first.id, assignee: 'agent:' + a.agent });
    expect((await worker('directory', first.id, 'twin-reviewer')).entries).toHaveLength(2);
    await expect(worker('directory', 'all', 'reviewer')).rejects.toThrow('one assigned task');
    onAliasLookup = () => f.access(async (_member, channel) => channel !== '91');
    expect((await find('designer')).content).toContain('No matching posts or participants');
    f.access(async () => true);
    onAliasLookup = () => {
      f.board.unlink('91');
      f.board.act(first.owner, 'rebind-directory', { action: 'link', id: first.id, channel: '91', recordAfter: '900' });
    };
    expect((await find('first brief')).content).toContain('No matching posts or participants');
  } finally {
    await f.close();
  }
});

test('has:replies ignores a reply recorded under an earlier adoption of the same task', async () => {
  const f = fixture();
  try {
    const task = f.root('Entry point', '83');
    f.post(task.id, { text: 'Retired answer' });
    const withReplies = () => f.run('search', 'all', 'has:replies').then((r) => r.hits.map((h: { task: string }) => h.task));
    expect(await withReplies()).toEqual([task.id]);
    f.board.unlink('83');
    f.board.act(task.owner, 'move', { action: 'link', id: task.id, channel: '84', recordAfter: '300' });
    expect(await withReplies()).toEqual([]);
    f.post(task.id, { text: 'Current answer' });
    expect(await withReplies()).toEqual([task.id]);
  } finally {
    await f.close();
  }
});

test('relevance orders visible messages by their own matches, whatever a hidden post contains', async () => {
  const f = fixture();
  try {
    const visible = f.root('Visible', '81');
      const secret = f.root('Hidden', '82');
    const filler = Array.from({ length: 60 }, (_, i) => 'padding' + i).join(' ');
    const thrice = f.post(visible.id, { text: 'quartz ' + filler + ' quartz ' + filler + ' quartz' });
    const once = f.post(visible.id, { text: 'quartz' });
    f.access(async (_member, channel) => channel !== '82');
    const ranked = async () =>
      (await f.board.browser.searchMember(alice, forum, { text: 'quartz', sort: 'relevance' })).hits.map((h) => h.entry);
    const before = await ranked();
    const long = Array.from({ length: 550 }, (_, i) => 'c' + i).join(' ');
    for (let i = 0; i < 12; i++) f.post(secret.id, { text: long + ' ' + i });
    expect(await ranked()).toEqual(before);
    expect(before).toEqual([thrice, once]);
  } finally {
    await f.close();
  }
});

test('a native message recovered late keeps its original creation date in filters and ordering', async () => {
  const f = fixture();
  try {
    const root = f.root('Release backlog', '95');
    const recent = f.post(root.id, { text: 'Restored recent update' });
    const at = Date.UTC(2020, 1, 29, 12);
    const id = ((BigInt(at) - 1420070400000n) << 22n).toString();
    const older = f.post(root.id, { text: 'Restored earlier update', source: { channel: '95', message: id } });
    const old = await f.run('search', 'all', 'restored on:2020-02-29');
    expect(old.hits.map((hit: { entry: number; at: number }) => [hit.entry, hit.at])).toEqual([[older, at]]);
    expect((await f.run('search', 'all', 'restored')).hits.map((hit: { entry: number }) => hit.entry)).toEqual([recent, older]);
  } finally {
    await f.close();
  }
});

test('reconnect recovers a missed native edit through normal evidence ingestion and stops serving deleted content', async () => {
  const f = fixture();
  const { BoardInbox } = await import('../src/board-inbox.js');
  const { DiscordBoardReactions, discordReactionSnapshot } = await import('../src/discord-reactions.js');
  const task = f.root('Live task', '96');
  const source = { message: '113', channel: '96' };
  const seq = f.post(task.id, { text: 'Old draft', source });
  const editedAt = Date.now();
  let deleted = false;
    let reads = 0;
  const rest = {
    get: async () => {
      if (deleted) throw Object.assign(new Error('Unknown Message'), { code: 10008, status: 404 });
      return { id: '113', channel_id: '96', edited_timestamp: new Date(editedAt).toISOString(), reactions: [] };
    }
  };
  const mirror = new DiscordBoardReactions(
    f.store,
    f.board,
    config,
    discordReactionSnapshot(rest as unknown as REST, new Set(config.allowedUserIds))
  );
  const channel = {
    id: '96',
    parentId: forum,
    isThread: () => true,
    messages: {
      fetch: async (input: { message?: string }) => {
        if (!input.message) return new Map();
        reads++;
        return {
          guildId: '6',
          channel,
          channelId: '96',
          id: '113',
          author: { id: alice, bot: false },
          type: 0,
          content: 'Updated design',
          editedTimestamp: editedAt,
          attachments: new Map()
        };
      }
    }
  };
  const inbox = new BoardInbox(
    f.board,
    f.store,
    config,
    { channel: async () => channel as unknown as ThreadChannel, downloadSlot: (fn) => fn(), reactions: mirror }
  );
  try {
    expect((await f.run('search', 'all', 'draft')).hits).toHaveLength(1);
    await inbox.catchUp();
    await inbox.catchUp();
    expect(reads).toBe(1);
    expect((await f.run('search', 'all', 'draft')).hits).toHaveLength(0);
    expect((await f.run('search', 'all', 'is:edited updated')).hits[0].entry).toBe(seq);
    deleted = true;
    await inbox.catchUp();
    expect((await f.run('search', 'all', 'updated')).hits).toHaveLength(0);
  } finally {
    await inbox.close();
    await f.close();
  }
});

test('a current search can read the index while another connection holds the writer lock', async () => {
  const f = fixture();
  try {
    const task = f.root('Repair log', '81');
    const search = () => f.board.browser.searchLocal('discord:' + alice, 'all', { text: 'repair in:81', sort: 'newest' });
    const before = search();
    expect(before.hits.map(hit => hit.task)).toEqual([task.id]);
    f.store.db.exec('PRAGMA busy_timeout=0');
    using writer = new Database(f.store.db.filename);
    writer.exec('BEGIN IMMEDIATE');
    expect(search()).toEqual(before);
  } finally {
    await f.close();
  }
});

test('an interrupted index rebuild resumes across non-message events and stops at its starting cursor', async () => {
  const f = fixture();
  try {
    const task = f.root('Review checklist', '81');
    const db = f.store.db;
    const insert = db.query("INSERT INTO board_events(forum,root,actor,at,fact) VALUES (?,?,?,0,?)");
    db.transaction(() => {
      for (let i = 0; i < 600; i++) {insert.run(forum, task.id, task.owner,
        JSON.stringify(i % 100 === 0 ? { type: 'message.replied', text: 'item ' + i } : { type: 'task.ready' }));}
    })();
    const checkpoint = () => Number(f.store.getMeta('board-search-v1:' + forum));
    const head = db.query<{ seq: number }, [string]>('SELECT MAX(seq) AS seq FROM board_events WHERE forum=?').get(forum)!.seq;
    const controller = new AbortController();
    const partial = f.board.browser.prepareSearch(controller.signal);
    controller.abort();
    await expect(partial).rejects.toThrow();
    expect(checkpoint()).toBeGreaterThan(0);
    expect(checkpoint()).toBeLessThan(head);
    const resume = f.board.browser.prepareSearch();
    const late = f.post(task.id, { text: 'item late' });
    await resume;
    expect(checkpoint()).toBe(head);
    expect(db.query('SELECT COUNT(*) AS n FROM board_search_docs WHERE body LIKE ?').get('item %')).toEqual({ n: 6 });
    const page = f.board.browser.searchLocal(task.owner, task.id, { text: 'item', sort: 'newest' });
    expect(page.hits[0]?.entry).toBe(late);
    expect(page.total).toBe(7);
  } finally {
    await f.close();
  }
});
