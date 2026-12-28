import { cachedPermission } from '../src/board-permissions.js';
import { expect, spyOn, test } from 'bun:test';
import { join } from 'node:path';
import { MessageFlags } from 'discord.js';
import { chatDevice } from '../scripts/swarm-chat-fixture.js';
import { boardSocketRequest } from '../src/board-service.js';
import { DiscordAdapter } from '../src/discord.js';
import { alice, bob, config, fixture, forum } from './board-navigation-fixture.js';

const base = Date.UTC(2026, 0, 1);
  const minute = 60000;
const operator = '333333333333333333';
const cfg = { ...config, boardOperatorUserIds: [operator, bob], allowedUserIds: [alice, bob, operator] };
const iso = (at: number) => new Date(at).toISOString();
type Bucket = {
  at: number;
  count: number | null;
  min: number | null;
  max: number | null;
  samples: number;
  expectedSamples: number;
};
const counts = (r: { series: Bucket[] }) => r.series.map((b) => b.count);

test('permission lookup shares in-flight reads for the same viewer and post', async () => {
  const calls: string[][] = []; const pending = Promise.withResolvers<void>();
  const read = cachedPermission(async (member: string, channel: string) => {
    calls.push([member, channel]);
    await pending.promise;
    return member === alice && channel === '81';
  });
  const results = [read(alice, '81'), read(bob, '81'), read(alice, '82'), read(alice, '81')];
  pending.resolve();
  expect(await Promise.all(results)).toEqual([true, false, false, true]);
  expect(calls).toEqual([[alice, '81'], [bob, '81'], [alice, '82']]);
});

test('listener history respects the observation time, private consent, task grants, downtime and operator controls', async () => {
  let now = base + 5000;
  const clock = spyOn(Date, 'now').mockImplementation(() => now);
    const f = fixture(undefined, cfg);
  const device = (member: string, channel = forum, parent: string | null = forum) =>
    chatDevice({
      invoke: (i) => new DiscordAdapter(cfg, f.store, f.board)['interact'](i),
      guild: cfg.guildId,
      forum,
      channel,
      owner: member,
      parent,
    });
  const report = (viewer: string, start = base, end = base + 4 * minute) =>
    f.run('listeners', viewer, iso(start), iso(end));
  try {
    const key = join(f.dir, 'a.key');
      const privateKey = join(f.dir, 'b.key');
    const { agent } = await f.run('pair', alice, 'A', '--credential-file', key);
    const { agent: chatAgent } = await f.run('pair', bob, 'B', '--credential-file', privateKey);
    const task = f.root('Shared task', '81');
    const assign = (assignee: string | null) =>
      f.board.act(task.owner, crypto.randomUUID(), { action: 'assign', id: task.id, assignee });
    assign('agent:' + agent);
    const chat = await device(bob)({ agent: chatAgent });
    await device(bob)({ button: chat.control('Enable chat') });
    now = base + minute + 5000;
    const activity = await f.run('activity', task.id, '--credential-file', key);
    await f.run('activity-poll', task.id, '--cursor', activity.checkpoint, '--credential-file', key);
    await f.run('chat-read', '0', '--credential-file', privateKey);
    f.board.listenerHistory.sample();
    f.board.listenerHistory.sample();
    now = base + 3 * minute + 5000;
    f.board.listenerHistory.sample();
    const restored = await report(operator);
    expect(counts(restored)).toEqual([0, 1, null, 0]);
    expect(counts(await report(bob))).toEqual([0, 2, null, 0]);
    expect(counts(await report(bob, base + minute + 6000, base + 2 * minute))).toEqual([null]);
    const rows = f.store.db.query('SELECT scope FROM board_listener_runs').all();
    expect(rows).toHaveLength(2);
    expect(JSON.stringify(rows)).not.toMatch(/cursor|polledAt|checkpoint/);
    await f.restart();
    expect(await report(operator)).toEqual(restored);
    now += 1;
    const panel = await device(operator)({ command: 'operations' });
    expect(panel.flags).toBe(MessageFlags.Ephemeral);
    const id = panel.control('Listener history');
    const day = await device(operator)({ button: id });
    expect(day.content).toContain('Peak · 1 visible');
    const hour = await device(operator)({ button: day.control('1 hour') });
    expect(hour.content).toContain('Observed 3 of 61 minutes');
    expect((await device(bob)({ button: id })).content).toContain('your own');
    expect((await device(alice)({ button: id })).content).toContain('configured operator');
    expect((await device(operator, '83', 'wrong')({ button: id })).content).toContain('task forum');
    await expect(report(alice)).rejects.toThrow('configured operator');
    await expect(
      boardSocketRequest(f.dir, (await Bun.file(key).text()).trim(), {
        args: ['listeners', operator],
        profile: 'local',
        request: 'borrow'
      })
    ).rejects.toThrow('unavailable to an assigned agent');
    f.access(async (viewer, channel) => !(viewer === operator && channel === '81'));
    expect(counts(await report(operator))).toEqual([0, 0, null, 0]);
    expect(counts(await report(bob))).toEqual([0, 2, null, 0]);
    // The task grant is revoked and granted anew during the final Discord lookup. The report in flight leaves
    // its listener out, and the later total of two falls to one.
    let checks = 0;
    f.access(async (viewer, channel) => {
      if (viewer === operator && channel === forum && ++checks === 2) {
        assign(null);
        assign('agent:' + agent);
      }
      return true;
    });
    expect(counts(await report(operator))).toEqual([0, 0, null, 0]);
    expect(counts(await report(bob))).toEqual([0, 1, null, 0]);
    const enabled = await device(bob)({ agent: chatAgent });
    await device(bob)({ button: enabled.control('Turn off agent access') });
    expect(counts(await report(bob))).toEqual([0, 0, null, 0]);
    f.access(async (_viewer, channel) => channel !== forum);
    await expect(report(operator)).rejects.toThrow('configured operator');
  } finally {
    await f.close();
    clock.mockRestore();
  }
});

test('window bounds, weighted bucket means, missing minutes, retained samples and disabled sampling', async () => {
  let now = base;
  const clock = spyOn(Date, 'now').mockImplementation(() => now);
    const f = fixture(undefined, cfg);
  try {
    const history = f.board.listenerHistory;
    const key = join(f.dir, 'a.key');
      const { agent } = await f.run('pair', alice, 'A', '--credential-file', key);
    const task = f.root('Shared task', '81');
    f.board.act(task.owner, 'assign', { action: 'assign', id: task.id, assignee: 'agent:' + agent });
    now += minute;
    await f.run('activity', task.id, '--credential-file', key);
    history.sample();
    const report = await history.report(operator, base, base + 2 * 24 * 60 * minute);
    expect(report.bucketMs).toBe(2 * minute);
    expect(report.series[0]).toEqual({ at: base, count: 0.5, min: 0, max: 1, samples: 2, expectedSamples: 2 });
    expect(report.series[1]).toMatchObject({ count: null, min: null, max: null, samples: 0, expectedSamples: 2 });
    for (const [from, to] of [
      [NaN, base],
      [1, Infinity],
      [base, base],
      [base, base + 366 * 24 * 60 * minute]
    ]) {
      await expect(history.report(operator, from!, to!)).rejects.toThrow('UTC window');
    }
    await expect(f.run('listeners', operator, '', 'bad')).rejects.toThrow('UTC window');
    await expect(f.run('listeners', operator, '2026-02-30T00:00:00Z', '2026-03-04T00:00:00Z')).rejects.toThrow(
      'UTC window'
    );
    now += 367 * 24 * 60 * minute;
    history.sample();
    expect((await history.report(operator, base, base + minute)).series[0]?.samples).toBe(0);
    expect(f.store.db.query('SELECT count(*) AS n FROM board_listener_runs').get()).toEqual({ n: 0 });
    const disabled = fixture();
    try {
      disabled.board.listenerHistory.sample();
      expect(disabled.store.db.query('SELECT count(*) AS n FROM board_listener_minutes').get()).toEqual({ n: 0 });
    } finally {
      await disabled.close();
    }
  } finally {
    await f.close();
    clock.mockRestore();
  }
});

test('a peer leaving and returning changes its own interval while a continuous listener stays in one run', async () => {
  let now = base;
  const clock = spyOn(Date, 'now').mockImplementation(() => now);
    const f = fixture(undefined, cfg);
  try {
    const workers = await Promise.all(
      ['steady', 'occasional'].map(async (name) => {
        const key = join(f.dir, name + '.key');
        const { agent } = await f.run('pair', bob, name, '--credential-file', key);
        await f.board.chats.toggle(bob, agent, { expected: 0, enabled: true, request: 'enable-' + name });
        return { agent, read: () => f.run('chat-read', '0', '--credential-file', key) };
      })
    );
    for (let n = 1; n <= 5; n++) {
      now = base + n * minute + 100;
      await workers[0]!.read();
      if (n === 1 || n === 5) await workers[1]!.read();
      f.board.listenerHistory.sample();
    }
    const intervals = f.store.db.query<{ n: number }, [string]>(
      'SELECT count(*) AS n FROM board_listener_runs WHERE agent=?'
    );
    expect(workers.map((w) => intervals.get(w.agent)!.n)).toEqual([1, 2]);
    const report = await f.board.listenerHistory.report(bob, base, base + 6 * minute);
    expect(report.series.map((b) => b.count)).toEqual([0, 2, 2, 1, 1, 2]);
    const empty = await f.board.listenerHistory.report(operator, base, base + 6 * minute);
    expect(empty.series.map((b) => b.count)).toEqual([0, 0, 0, 0, 0, 0]);
  } finally {
    await f.close();
    clock.mockRestore();
  }
});
