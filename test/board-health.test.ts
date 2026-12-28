import { expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { stat, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MessageFlags } from 'discord.js';
import { BoardBusy, BoardHealth, BoardReportQueue } from '../src/board-health.js';
import { boardSocketRequest, socketPath } from '../src/board-service.js';
import { DiscordAdapter } from '../src/discord.js';
import { chatDevice } from '../scripts/swarm-chat-fixture.js';
import { alice, bob, config, fixture, forum } from './board-navigation-fixture.js';

const cfg = { ...config, allowedUserIds: [alice, bob], boardOperatorUserIds: [alice, bob], boardSpaces: true };
async function until(check: () => Promise<boolean>) {
  const end = performance.now() + 3000;
  while (!(await check())) {
    if (performance.now() > end) throw new Error('Timed out awaiting state');
    await Bun.sleep(5);
  }
}

test('host counts physical waits, each operator sees only currently readable held agents, restart resets load', async () => {
  const f = fixture(undefined, cfg);
    const key = join(f.dir, 'worker.key');
  const phone = (owner: string) =>
    chatDevice({ invoke: (i) => new DiscordAdapter(cfg, f.store, f.board)['interact'](i), guild: cfg.guildId, forum, channel: forum, owner });
  try {
    const { agent } = await f.run('pair', alice, 'test', '--credential-file', key);
    await f.board.chats.toggle(alice, agent, { expected: 0, enabled: true, request: 'open' });
    const waits = Promise.all(
      [1, 2].map(() => f.run('chat-wait', '0', '--wait-seconds', '5', '--credential-file', key))
    );
    await until(async () => (await f.run('health')).host.waits === 2);
    const raw = await f.run('health');
      const mine = await f.run('health', alice);
      const other = await f.run('health', bob);
    expect(raw).toMatchObject({
      ready: true,
      registryReadable: true,
      replication: null,
      host: { waits: 2, uploads: 0 }
    });
    expect(raw.storage.databaseBytes).toBe((await stat(f.store.db.filename)).size);
    expect(raw.storage.walBytes).toBeGreaterThan(0);
    expect(raw.storage.freeBytes).toBeGreaterThan(0);
    expect(mine.visibleHeldAgents).toBe(1);
    expect(other.visibleHeldAgents).toBe(0);
    expect(mine.host).toBeUndefined();
    expect(JSON.stringify(mine)).not.toContain(agent);
    expect(JSON.stringify(raw)).not.toContain(f.dir);
    const menu = await phone(bob)({ command: 'operations' });
    expect(menu.flags).toBe(MessageFlags.Ephemeral);
    const report = await phone(bob)({ button: menu.control('Service health') });
    expect(report.content).toContain('Visible agents holding a poll · 0');
    expect((await phone(alice)({ button: report.control('Refresh') })).content).toContain('own Board operations');
    const token = (await Bun.file(key).text()).trim();
    await expect(
      boardSocketRequest(f.dir, token, { args: ['health', alice], profile: 'host', request: 'denied' })
    ).rejects.toThrow('unavailable to an assigned agent');
    await expect(f.run('health', '999999999999999999')).rejects.toThrow('configured operator');
    f.access(async (who, ch) => !(who === bob && ch === forum));
    expect((await phone(bob)({ button: report.control('Refresh') })).content).toContain('unavailable');
    await f.board.chats.send({ member: alice }, agent, { generation: 1, request: 'wake', body: 'hello' });
    await waits;
    expect((await f.run('health')).host.waits).toBe(0);
    expect((await f.run('health', alice)).visibleHeldAgents).toBe(0);
    expect((await f.run('health')).host.requests.clientErrors).toBeGreaterThanOrEqual(2);
    await f.restart();
    const fresh = await f.run('health');
    expect(fresh.ready).toBe(true);
    expect(fresh.host.requests).toMatchObject({ active: 1, completed: 0, clientErrors: 0, serverErrors: 0 });
  } finally {
    await f.close();
  }
});

test('report queue removes expired and disconnected requests, counts a slow read and drains on close', async () => {
  using clock = spyOn(performance, 'now').mockReturnValue(0);
  const queue = new BoardReportQueue(2, 30, 10);
    const hold = Promise.withResolvers<void>();
    const abort = new AbortController();
  const calls: string[] = [];
  const active = queue.run(async () => {
    calls.push('first');
    await hold.promise;
  });
  const cancelled = queue
    .run(async () => {
      calls.push('cancelled');
    }, abort.signal)
    .catch((e) => e);
  const expired = queue
    .run(async () => {
      calls.push('expired');
    })
    .catch((e) => e);
  await expect(queue.run(async () => {})).rejects.toBeInstanceOf(BoardBusy);
  abort.abort(new Error('caller disconnected'));
  expect((await cancelled).message).toBe('caller disconnected');
  expect(queue.status()).toMatchObject({ active: 1, queued: 1, shed: 1 });
  expect(await expired).toBeInstanceOf(BoardBusy);
  const last = queue.run(async () => {
    calls.push('last');
    return 7;
  });
  clock.mockReturnValue(15);
  hold.resolve();
  await active;
  expect(await last).toBe(7);
  expect(calls).toEqual(['first', 'last']);
  expect(queue.status()).toMatchObject({ active: 0, queued: 0, completed: 2, slow: 1, shed: 2 });
  const second = Promise.withResolvers<void>();
  const running = queue.run(() => second.promise);
    const waiting = queue.run(async () => {}).catch((e) => e);
  const closing = queue.close();
  expect((await waiting).message).toContain('closing');
  second.resolve();
  await Promise.all([running, closing]);
  await expect(queue.run(async () => {})).rejects.toThrow('closing');
});

test('an execution deadline cancels active work and the next report runs once cleanup finishes', async () => {
  using clock = spyOn(performance, 'now').mockReturnValue(0);
  const queue = new BoardReportQueue(2, 1000, 5, 20);
    const release = Promise.withResolvers<void>();
  const active = queue
    .run(async (signal) => {
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
      await release.promise;
      signal.throwIfAborted();
    })
    .catch((error) => error);
  const next = queue.run(async () => 42);
  const rejection = await active;
  expect(rejection).toBeInstanceOf(BoardBusy);
  expect(rejection.timedOut).toBe(true);
  expect(queue.status()).toMatchObject({ active: 1, queued: 1, timedOut: 1, shed: 0 });
  clock.mockReturnValue(20);
  release.resolve();
  expect(await next).toBe(42);
  expect(queue.status()).toMatchObject({ active: 0, queued: 0, completed: 2, slow: 1 });
  await queue.close();
});

test('a full analytics queue returns a retryable socket response and service health stays usable', async () => {
  const f = fixture(undefined, cfg);
    const queue = f.board.analytics.queue;
    const hold = Promise.withResolvers<void>();
  const active = queue.run(() => hold.promise);
  const waiting = Array.from({ length: queue.status().capacity }, () => queue.run(async () => {}));
  try {
    const response = await fetch('http://localhost/board', {
      unix: socketPath(f.dir),
      method: 'POST',
      body: JSON.stringify({ profile: 'ops', request: 'report', args: ['analytics', alice] })
    });
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('2');
    const state = await f.run('health');
    expect(state.reports).toMatchObject({ active: 1, queued: waiting.length, shed: 1 });
    expect(state.host.requests.serverErrors).toBe(1);
    hold.resolve();
    await Promise.all([active, ...waiting]);
    expect((await f.run('analytics', alice)).messages.messages).toBe(0);
  } finally {
    hold.resolve();
    await f.close();
  }
});

test('host sees named Board queue contention without exposing a private Board through the Discord view', async () => {
  const f = fixture(undefined, cfg);
    const spaces = f.board.spaces!;
    const who = { member: alice };
  const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
  try {
    await spaces.create(who, 'team');
    await spaces.channel({ reader: who, name: 'team', path: 'review', privateChannel: false, request: 'channel' });
    let gate = true;
    f.access(async () => {
      if (gate) {
        gate = false;
        entered.resolve();
        await release.promise;
      }
      return true;
    });
    const read = spaces.info(who, 'team');
    await entered.promise;
    const write = spaces.post({ reader: who, name: 'team', path: 'review', text: 'Checked.', request: 'queue-write' });
    const state = await f.run('health');
    expect(state.host.namedBoards).toMatchObject({ read: { active: 1, queued: 0 }, write: { active: 0, queued: 1 } });
    expect((await f.run('health', bob)).host).toBeUndefined();
    release.resolve();
    await Promise.all([read, write]);
    expect((await f.run('health')).host.namedBoards.write).toEqual({ active: 0, queued: 0 });
  } finally {
    release.resolve();
    await f.close();
  }
});

test('native uploads are measured while admitted bytes wait on the named Board', async () => {
  const f = fixture(undefined, cfg);
    const spaces = f.board.spaces!;
    const member = { member: alice };
    const key = join(f.dir, 'writer.key');
  const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
  try {
    const { agent } = await f.run('pair', alice, 'uploader', '--credential-file', key);
    const { id } = await spaces.create(member, 'evidence');
    await spaces.channel({ reader: member, name: 'evidence', path: 'work', privateChannel: false, request: 'add' });
    await spaces.grant({ reader: member, name: 'evidence', pattern: 'work', target: 'agent:' + agent, rights: 'writer', request: 'grant' });
    let gate = true;
    f.access(async () => {
      if (gate) {
        gate = false;
        entered.resolve();
        await release.promise;
      }
      return true;
    });
    const upload = fetch('http://localhost/sdk/' + id + '/attachments', {
      unix: socketPath(f.dir),
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + (await Bun.file(key).text()).trim(),
        'x-discordex-channel': 'work',
        'x-board-filename': 'note.txt',
        'content-type': 'text/plain'
      },
      body: 'verified'
    });
    await entered.promise;
    expect((await f.run('health')).host.uploads).toBe(1);
    release.resolve();
    const response = await upload;
    expect(response.ok).toBe(true);
    expect((await response.json()).attachment.size).toBe(8);
    expect((await f.run('health')).host.uploads).toBe(0);
  } finally {
    release.resolve();
    await f.close();
  }
});

test('the socket stays up during registry failure, readiness fails and recovers on the same runner', async () => {
  const f = fixture(undefined, cfg);
  try {
    expect(await f.run('ready')).toEqual({ ready: true });
    f.store.db.exec('ALTER TABLE board_tasks RENAME TO temporarily_unavailable_tasks');
    try {
      expect(await f.run('health')).toMatchObject({ ready: false, registryReadable: false });
      expect(await f.run('health', alice)).toMatchObject({ ready: false, visibleHeldAgents: null });
      await expect(f.run('ready')).rejects.toThrow('registry is unavailable');
    } finally {
      f.store.db.exec('ALTER TABLE temporarily_unavailable_tasks RENAME TO board_tasks');
    }
    expect(await f.run('ready')).toEqual({ ready: true });
  } finally {
    await f.close();
  }
});

test('resource probe distinguishes memory, an absent WAL and a closed file registry', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dx-health-'));
    const health = new BoardHealth();
    const memory = new Database(':memory:');
    const file = new Database(join(dir, 'registry.sqlite'), { create: true });
  try {
    for (const db of [memory, file])
      {db.exec('CREATE TABLE meta(key TEXT);CREATE TABLE board_events(seq INTEGER);CREATE TABLE board_tasks(id TEXT)');}
    expect(await health.resources(memory)).toMatchObject({
      registryReadable: true,
      storage: { kind: 'memory', databaseBytes: null, walBytes: null, freeBytes: null }
    });
    expect(await health.resources(file)).toMatchObject({
      registryReadable: true,
      storage: { kind: 'file', walBytes: 0 }
    });
    file.close();
    expect((await health.resources(file)).registryReadable).toBe(false);
    await expect(
      health.during('uploads', async () => {
        throw new Error('cancelled transfer');
      })
    ).rejects.toThrow();
    expect(health.hostLoad().uploads).toBe(0);
  } finally {
    memory.close();
    file.close();
    await rm(dir, { recursive: true, force: true });
  }
});
