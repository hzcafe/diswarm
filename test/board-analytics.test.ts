import { expect, spyOn, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MessageFlags } from 'discord.js';
import { chatDevice } from '../scripts/swarm-chat-fixture.js';
import { boardSocketRequest } from '../src/board-service.js';
import { boardPrincipal } from '../src/board-authority.js';
import { DiscordAdapter } from '../src/discord.js';
import { ConversationAnalytics } from '../src/conversation-analytics.js';
import { alice, bob, config, fixture, forum } from './board-navigation-fixture.js';

const base = Date.UTC(2026, 0, 12);
  const operator = '333333333333333333';
const cfg = { ...config, allowedUserIds: [alice, bob, operator], boardOperatorUserIds: [alice, operator] };
const source = (id: string, channel = '81') => ({ channel, message: id });
const iso = (n: number) => new Date(n).toISOString();
const snow = (ms: number, ordinal = 0) => String((BigInt(ms) - 1420070400000n) * 4194304n + BigInt(ordinal));
const file = (name: string, discordId: string, size: number) => ({
  name,
  discordId,
  size,
  kind: 'file' as const,
  hash: 'a'.repeat(64)
});

test('operator analytics measures the original author and clock, resolved addresses, current files and thread-specific answers', async () => {
  let now = base - 60000;
  const clock = spyOn(Date, 'now').mockImplementation(() => now);
    const f = fixture(undefined, cfg);
  const report = (member = operator, end = base + 86400000) => f.run('analytics', member, iso(base), iso(end));
  const device = (member: string) =>
    chatDevice({
      invoke: (i) => new DiscordAdapter(cfg, f.store, f.board)['interact'](i),
      guild: cfg.guildId,
      forum,
      channel: forum,
      owner: member,
    });
  try {
    const key = join(f.dir, 'key');
      const { agent } = await f.run('pair', alice, 'Reviewer', '--credential-file', key);
      const agentActor = 'agent:' + agent;
    const task = f.root('root outside', '81');
      const other = f.root('hidden', '82');
      const second = f.root('separate visible task', '83');
    const give = (id: string) =>
      f.board.act('discord:' + alice, crypto.randomUUID(), { action: 'assign', id, assignee: agentActor });
    give(task.id);
    give(second.id);
    f.access(async (member, id) => !(member === operator && id === '82'));
    now = base;
    const target = '@[' + agentActor + ']';
    const original = snow(now);
      const early = file('one.txt', snow(now, 10), 17);
    f.post(task.id, { text: 'wrong ' + target, source: source(original), files: [early] });
    now += 1_000;
    const direct = snow(now);
    f.post(task.id, { text: 'Second ' + target, source: source(direct) });
    now += 1_000;
    f.post(other.id, {
      text: 'Hidden ' + target,
      source: source(snow(now), '82'),
      files: [file('hidden.txt', snow(now, 3), 777)]
    });
    f.post(second.id, { text: 'Wrong conversation' }, agentActor);
    const gatewayUpdate = { ...source(original), editedAt: now };
    f.post(task.id, { text: 'Café isn’t 東京 🙂 ' + target, source: gatewayUpdate, files: [early] });
    const short = await report(operator, base + 2100);
    expect(short.responses).toMatchObject({ requests: 2, answered: 0, unanswered: 2, medianSeconds: null });
    now = base + 31_000;
    f.post(task.id, { text: 'Here', source: { ...source(snow(now)), replyTo: original } }, agentActor);
    now += 1000;
    const deleted = snow(now);
    f.post(task.id, {
      text: 'remove me ' + target,
      source: source(deleted),
      files: [file('discard', snow(now, 8), 999)]
    });
    f.board.removeMessage('81', deleted);
    const corrected = await report();
    expect(corrected.responses).toMatchObject({
      requests: 2,
      answered: 2,
      unanswered: 0,
      medianSeconds: 30.5,
      p90Seconds: 30.9
    });
    expect(corrected.responses.histogram[0].count).toBe(2);
    expect(corrected.messages).toMatchObject({ messages: 4, people: 2, agents: 2 });
    expect(corrected.channels.find((c: { channel: string }) => c.channel === '81')).toMatchObject({
      messages: 3,
      total: 4,
      posters: 2
    });
    expect(corrected.posters.find((p: { actor: string }) => p.actor === agentActor)).toMatchObject({
      messages: 2,
      channels: 2
    });
    expect(corrected.files).toEqual({
      count: 1,
      bytes: 17,
      byUploader: [{ actor: 'discord:' + alice, count: 1, bytes: 17 }]
    });
    expect(corrected.interactions).toMatchObject({ total: 3, links: [{ mentions: 2, replies: 1, dms: 0 }] });
    expect(JSON.stringify(corrected)).not.toContain('Hidden');
    const before = await report(operator, base + 31_000);
    expect(before.responses.unanswered).toBe(2);
    f.post(task.id, {
      text: 'Café isn’t 東京 🙂 ' + target,
      source: { ...source(original), editedAt: now + 1000 },
      files: []
    });
    expect((await report()).files.count).toBe(0);
    await f.restart();
    const recovered = await report();
    expect(recovered.responses).toEqual(corrected.responses);
    expect(recovered.messages).toEqual(corrected.messages);
    const ops = await device(operator)({ command: 'operations' });
    expect(ops.flags).toBe(MessageFlags.Ephemeral);
    const summary = await device(operator)({ button: ops.control('Message analytics') });
    for (const label of ['Daily', 'Responses', 'Interactions', 'Files', 'Contributors']) {
      expect((await device(operator)({ button: summary.control(label) })).content).toContain('Board message analytics');
    }
    expect((await device(alice)({ button: summary.control('Responses') })).content).toContain('your own');
    await expect(report(bob)).rejects.toThrow('configured operator');
    await expect(
      boardSocketRequest(f.dir, (await Bun.file(key).text()).trim(), {
        args: ['analytics', operator],
        profile: 'host',
        request: 'borrow'
      })
    ).rejects.toThrow('unavailable to an assigned agent');
    let checks = 0;
    f.access(async (who, channel) => {
      if (who === operator && channel === forum && ++checks === 2) f.board.unlink('81');
      return channel !== '82';
    });
    const after = await report();
    expect(after.messages.messages).toBe(1);
    expect(after.responses.requests).toBe(0);
  } finally {
    await f.close();
    clock.mockRestore();
  }
});

test('an empty recorded audience and a legacy message without an audience count differently', async () => {
  const f = fixture(undefined, cfg);
  try {
    const { agent } = await f.run('pair', alice, 'Reader', '--credential-file', join(f.dir, 'reader.key'));
    const task = f.root('Unassigned task', '81');
    const text = 'Question for @[agent:' + agent + ']';
    const earlier = f.post(task.id, { text });
    f.post(task.id, { text });
    const responses = async () => (await f.run('analytics', operator)).responses;
    expect(await responses()).toMatchObject({ requests: 0, answered: 0 });
    const removed = f.store.db.query('DELETE FROM board_activity_messages WHERE forum=? AND root=? AND entry=?')
      .run(forum, task.id, earlier);
    expect(removed.changes).toBe(1);
    expect(await responses()).toMatchObject({ requests: 1, unanswered: 1 });
  } finally {
    await f.close();
  }
});

test('DMs use current owner consent, preserve Unicode metrics and pair each addressed message once across reopen', async () => {
  let now = base;
  const clock = spyOn(Date, 'now').mockImplementation(() => now);
    const f = fixture(undefined, cfg);
  const report = (who: string, to = now + 1) => f.run('analytics', who, iso(base), iso(to));
  try {
    const key = join(f.dir, 'a.key');
      const { agent } = await f.run('pair', alice, 'Triage', '--credential-file', key);
    await f.board.chats.toggle(alice, agent, { expected: 0, enabled: true, request: 'open' });
    await f.board.chats.send({ member: alice }, agent, { generation: 1, request: 'one', body: 'Café isn’t 東京 🙂' });
    now += 500;
    await f.board.chats.send({ member: alice }, agent, { generation: 1, request: 'two', body: 'Second' });
    now += 1500;
    await f.run('chat-send', 'Hi', '--credential-file', key, '--request-id', 'reply');
    now += 1000;
    await f.board.chats.send({ member: alice }, agent, { generation: 1, request: 'three', body: 'Later' });
    const data = await report(alice);
    expect(data.messages).toMatchObject({
      messages: 4,
      words: 6,
      characters: Array.from('Café isn’t 東京 🙂SecondHiLater').length
    });
    expect(data.responses).toMatchObject({
      requests: 3,
      answered: 2,
      unanswered: 1,
      p90Seconds: 1.95,
      medianSeconds: 1.75
    });
    expect(data.interactions).toMatchObject({ total: 4, links: [{ dms: 4, mentions: 0, replies: 0 }] });
    expect((await report(operator)).messages.messages).toBe(0);
    await f.board.chats.toggle(alice, agent, { expected: 1, enabled: false, request: 'closed' });
    expect((await report(alice)).messages.messages).toBe(0);
    await f.restart();
    await f.board.chats.toggle(alice, agent, { expected: 2, enabled: true, request: 'reopened' });
    expect(await report(alice)).toEqual(data);
    let forumChecks = 0;
    f.access(async (who, channel) => {
      if (who === alice && channel === forum && ++forumChecks === 3)
        {await f.board.chats.toggle(alice, agent, { expected: 3, enabled: false, request: 'withdraw-before-delivery' });}
      return true;
    });
    await expect(report(alice)).rejects.toThrow('conversation changed');
    expect((await report(alice)).messages.messages).toBe(0);
  } finally {
    await f.close();
    clock.mockRestore();
  }
});

test('interaction graph bounds its node list, deduplicates reply plus mention and preserves totals inside Other', () => {
  const ids = Array.from({ length: 12 }, (_, i) => 'agent:' + i);
    const metrics = new ConversationAnalytics(base, base + 1000, new Set(ids));
  for (const [i, target] of ids.entries())
    {metrics.conversation('test', [
      { at: base, order: i, actor: 'discord:' + i, body: 'hello', mentions: [target, target], replyAuthor: target }
    ]);}
  const { interactions, responses } = metrics.result();
  expect(interactions.total).toBe(12);
  expect(interactions.nodes).toHaveLength(11);
  expect(interactions.links.reduce((n, e) => n + e.replies, 0)).toBe(12);
  expect(interactions.links.some((e) => e.target === 'other' && e.source === 'other')).toBe(true);
  expect(responses.requests).toBe(12);
});

test('named Board reports keep each native thread, private grant, published upload and imported identity in scope', async () => {
  const conf = { ...cfg, boardSpaces: true, boardOperatorUserIds: [alice, bob] };
    const f = fixture(undefined, conf);
  const phone = (member: string) =>
    chatDevice({
      invoke: (i) => new DiscordAdapter(conf, f.store, f.board)['interact'](i),
      guild: conf.guildId,
      forum,
      channel: forum,
      owner: member,
    });
  const name = 'analytics';
    const path = 'reviews';
    const owner = { member: alice };
    const key = join(f.dir, 'worker.key');
  const report = (who: string, channel: string, ...bounds: string[]) =>
    f.run('analytics', who, 'space', name, channel, ...bounds);
  let connection;
  try {
    const spaces = f.board.spaces!;
    const { agent } = await f.run('pair', alice, 'reviewer', '--credential-file', key);
    await spaces.create(owner, name);
    await spaces.channel({ reader: owner, name, path, privateChannel: false, request: 'shared' });
    await spaces.channel({ reader: owner, name, path: 'hidden', privateChannel: true, request: 'hidden' });
    await spaces.post({ reader: owner, name, path: 'hidden', text: 'private sibling', request: 'secret' });
    const grant = await spaces.grant({ reader: owner, name, pattern: path, target: 'discord:' + bob, rights: 'reader', request: 'bob-reader' });
    await spaces.grant({ reader: owner, name, pattern: path, target: 'agent:' + agent, rights: 'writer', request: 'agent-writer' });
    const { openBoardConnection } = await import('../src/board-connect.js');
    connection = await openBoardConnection(f.dir, name, path, key);
    const api = async (endpoint: string, options: Omit<RequestInit, 'headers'> & { headers?: Record<string, string> }) => {
      const response = await fetch(connection!.url + endpoint, {
        ...options,
        headers: { ...options.headers, authorization: 'Bearer ' + connection!.token }
      });
      const result = await response.json();
      if (!response.ok) throw new Error(JSON.stringify(result));
      return result;
    };
    const post = async (data: Record<string, unknown>) =>
      (
        await api('/messages', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(data)
        })
      ).message;
    const { prepareHistory } = await import('../src/msgboard-bundle.js');
    const bundle = await prepareHistory(f.dir, forum, join(import.meta.dir, 'fixtures', 'msgboard-public-channel.zip'));
    const preview = await spaces.transferHistory({ reader: owner, name, path, digest: bundle.digest });
    await spaces.transferHistory({ reader: owner, name, path, digest: bundle.digest, confirmation: preview.expected });
    const historical = await report(bob, path, iso(0), iso(400000));
    expect(historical.messages).toMatchObject({ messages: 3, people: 2, agents: 1 });
    expect(historical.coverage.archivedMessagesWithoutMentionRecords).toBe(3);
    expect(historical.responses.requests).toBe(0);
    expect(historical.interactions.total).toBe(2);
    const first = await spaces.post({
      reader: owner,
      name,
      path,
      text: 'Question for @[' + boardPrincipal('agent:' + agent) + ']',
      request: 'request'
    });
    const bytes = Buffer.from('attached evidence');
    const upload = await api('/attachments', {
      method: 'POST',
      headers: { 'x-board-filename': 'note.txt', 'content-type': 'text/plain' },
      body: bytes
    });
    await post({ channel: path, text: 'An unrelated root', attachments: [upload.attachment.id] });
    const early = await report(bob, path);
    expect(early.responses).toMatchObject({ requests: 1, answered: 0 });
    await post({ re: first.id, text: 'Answered in the original thread' });
    const current = await report(bob, path);
    expect(current.responses).toMatchObject({ requests: 1, answered: 1 });
    expect(current.files.byUploader).toContainEqual({ actor: 'agent:' + agent, count: 1, bytes: bytes.length });
    expect((await report(bob, '*')).messages.messages).toEqual(current.messages.messages);
    expect((await report(alice, '*')).messages.messages).toBe(current.messages.messages + 1);
    await expect(report(bob, 'hidden')).rejects.toThrow();
    const panel = await phone(bob)({ command: 'space', strings: { board: name, path } });
    const analytics = await phone(bob)({ button: panel.control('Channel analytics') });
    expect(analytics.content).toContain('Board message analytics');
    expect((await phone(bob)({ button: analytics.control('Responses') })).content).toContain('1 answered');
    expect((await phone(bob)({ button: analytics.control('Contributors') })).content).toContain(path + ' · 3 messages');
    const all = await phone(bob)({ command: 'space', strings: { board: name } });
    expect((await phone(bob)({ button: all.control('Board analytics') })).content).toContain('Readable channels');
    await connection.close();
    connection = undefined;
    await f.restart();
    expect(await report(bob, path)).toMatchObject({
      messages: current.messages,
      files: current.files,
      responses: current.responses
    });
    await f.board.spaces!.revoke({ reader: owner, name, id: grant.id, request: 'revoke-reader' });
    await expect(report(bob, path)).rejects.toThrow();
    expect((await phone(bob)({ button: analytics.control('Files') })).content).toContain('unavailable');
  } finally {
    await connection?.close();
    await f.close();
  }
});

test('a writer cutover retains the readable history and includes a native reply exactly once after restart', async () => {
  const f = fixture(undefined, cfg);
    const scratch = await mkdtemp(join(tmpdir(), 'dx-analytics-cutover-'));
    const window = [iso(Date.now() - 86400000), iso(Date.now() + 86400000)];
  try {
    const task = f.root('Original', '88');
    f.post(task.id, { text: 'Visible source reply' });
    for (const row of f.store.outgoing()) f.store.delivered(row, '800');
    const read = () => f.run('analytics', alice, ...window);
    const sourceReport = await read();
    expect(sourceReport.messages.messages).toBe(2);
    const profile=()=>f.board.analytics.profile(alice,forum,'discord:'+alice);
    expect((await profile()).activity.count).toBe(2);
    await f.run('drain');
    const { stageBoardTasks } = await import('../src/board-task-stage.js');
    const { checkTaskCutover, activateTaskWriter } = await import('../src/board-task-cutover.js');
    const stage = await stageBoardTasks(f.dir, forum, join(scratch, 'stages'), 'live');
    const ticket = (await checkTaskCutover(f.dir, forum, stage.directory, 0)).handoff!.ticket;
    await activateTaskWriter(f.dir, forum, stage.directory, ticket);
    expect((await read()).messages).toEqual(sourceReport.messages);
    expect((await profile()).activity.count).toBe(2);
    await f.run('post', task.id, 'Visible native reply', '--request-id', 'new-native');
    const both = await read();
    expect(both.messages.messages).toBe(3);
    await f.restart();
    expect((await read()).messages).toEqual(both.messages);
  } finally {
    await f.close();
    await rm(scratch, { recursive: true, force: true });
  }
});
