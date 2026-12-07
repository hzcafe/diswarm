import { profilePhone } from '../scripts/swarm-profile-fixture.js';
import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { startLinearFixture } from '../scripts/swarm-linear-fixture.js';
import { exerciseLinearMirror } from '../scripts/swarm-linear-mirror-pilot.js';
import { alice, bob, config, fixture } from './board-navigation-fixture.js';
test('Linear starts only after consent and imports the issue, nested comment, edits and removal through the signed listener', async () => {
  const r = startLinearFixture(true),
    opts = {
      boardSpaces: true,
      boardLinearSources: [r.source],
      boardLinearWebhookPort: 0,
      boardOperatorUserIds: [alice]
    };
  const f = fixture(undefined, opts, undefined, r.request);
  try {
    const { agent } = await f.run('pair', bob, 'linear-mirror', '--credential-file', join(f.dir, 'worker.key'));
    await f.board.spaces!.create({ member: alice }, r.source.board);
    const result = await exerciseLinearMirror(
      () => f.board,
      { ...config, ...opts },
      '81',
      alice,
      agent,
      r,
      'private cursor test'
    );
    await f.restart();
    expect(await r.send(f.board.spaces!.linearMirrors!.port!, r.event('Issue', 'create'))).toBe(404);
    expect(
      (await f.board.spaces!.thread({ member: alice }, result.board, result.path, result.root)).items[1]!.replyTo
    ).toBe(result.parent);
  } finally {
    await f.close();
    r.close();
  }
}, 35000);

test('acknowledged webhook recovers after lost native commit acknowledgement and an in-flight withdrawal fences late delivery', async () => {
  const r = startLinearFixture(true),
    s = r.source;
  let wait: (() => Promise<void>) | undefined;
  const f = fixture(
    undefined,
    { boardSpaces: true, boardLinearSources: [s], boardLinearWebhookPort: 0, boardOperatorUserIds: [alice] },
    undefined,
    async (url, init) => {
      const response = await r.request(url, init);
      if (wait) await wait();
      return response;
    }
  );
  const spaces = () => f.board.spaces!,
    port = () => spaces().linearMirrors!.port!,
    me = { member: alice };
  const until = async <T>(get: () => Promise<T>, done: (v: T) => boolean) => {
    const end = Date.now() + 12000;
    while (Date.now() < end) {
      const v = await get();
      if (done(v)) return v;
      await Bun.sleep(40);
    }
    throw Error('Linear receipt timed out');
  };
  try {
    const { agent } = await f.run('pair', bob, 'receiver', '--credential-file', join(f.dir, 'key'));
    await spaces().create(me, s.board);
    await spaces().channel(me, s.board, s.channel, true, 'lane');
    const spec = { channel: s.channel, key: s.installation, agent, platform: 'linear', destination: '-' };
    const grant = (await spaces().install(me, s.board, spec, 'approve')).id;
    const binding = { key: spec.key, channel: s.channel, grant };
    const status = async () => (await spaces().integrationStatus(me, s.board, s.channel))[0]!.linearMirror!;
    await spaces().changeLinearMirror(me, s.board, binding, 0, 'start');
    // Simulate a crash in the registry after the separate native Board committed the actual issue.
    f.store.db.exec(
      "CREATE TRIGGER lost_linear_ack BEFORE INSERT ON board_linear_objects BEGIN SELECT RAISE(FAIL,'discarded projection acknowledgement'); END"
    );
    r.mirrorIssue.description = 'First version';
    const delivery = r.event('Issue', 'create');
    expect(await r.send(port(), delivery, 'same')).toBe(202);
    const roots = () => spaces().threads(me, s.board, s.channel);
    const [root] = (await until(roots, (p) => p.items.length === 1)).items;
    f.store.db.exec('DROP TRIGGER lost_linear_ack');
    r.mirrorIssue.description = 'Recovered version';
    r.mirrorIssue.labels.nodes = [{ name: 'recovered' }];
    r.mirrorIssue.priorityLabel = 'No priority';
    await f.restart();
    await until(status, (p) => p.counts.imported === 1);
    expect((await roots()).items.map((v) => v.id)).toEqual([root!.id]);
    expect((await spaces().message(me, s.board, s.channel, root!.id)).text).toContain('Recovered version');
    const labels = () => f.store.db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM board_linear_objects').get()!.n;
    expect(labels()).toBe(1);
    expect(await r.send(port(), r.event('Comment', 'remove', r.addComment(321, 'unused')), 'same')).toBe(409);
    const started = Promise.withResolvers<void>(),
      finish = Promise.withResolvers<void>();
    wait = async () => {
      started.resolve();
      await finish.promise;
    };
    const child = r.addComment(400, 'private pending');
    const event = r.event('Comment', 'create', child);
    expect(await r.send(port(), event, 'withdrawn')).toBe(202);
    await started.promise;
    try {
      await spaces().changeLinearMirror(me, s.board, binding, 1, 'stop');
    } finally {
      wait = undefined;
      finish.resolve();
    }
    const next = await spaces().changeLinearMirror(me, s.board, binding, 2, 'start');
    expect(next.enabled).toBe(true);
    expect(await r.send(port(), { ...event, webhookTimestamp: Date.now() }, 'withdrawn')).toBe(204);
    await Bun.sleep(100);
    expect((await spaces().thread(me, s.board, s.channel, root!.id)).items).toEqual([]);
    await spaces().revoke(me, s.board, grant, 'revoke');
    expect(await r.send(port(), r.event('Issue', 'update'), 'after')).toBe(404);
    const second = await spaces().install(me, s.board, spec, 'renew');
    expect((await status()).enabled).toBe(false);
    expect(await r.send(port(), r.event('Issue', 'update'), 'still-off')).toBe(404);
    await spaces().changeLinearMirror(me, s.board, { ...binding, grant: second.id }, (await status()).version, 'start');
    r.mirrorIssue.team = { ...r.mirrorIssue.team, id: crypto.randomUUID() };
    expect(await r.send(port(), r.event('Comment', 'create', child), 'moved')).toBe(202);
    await until(status, (p) => p.counts.ignored === 1);
    expect((await spaces().thread(me, s.board, s.channel, root!.id)).items).toEqual([]);
  } finally {
    await f.close();
    r.close();
  }
}, 35000);

test('a manager can retry exhausted deliveries from the phone once the provider recovers', async () => {
  const r = startLinearFixture(true),
    s = r.source;
  const options = {
    boardSpaces: true,
    boardLinearSources: [s],
    boardLinearWebhookPort: 0,
    boardOperatorUserIds: [alice]
  };
  const f = fixture(undefined, options, undefined, r.request),
    who = { member: alice };
  try {
    const { agent } = await f.run('pair', bob, 'linear-retry', '--credential-file', join(f.dir, 'key'));
    const api = () => f.board.spaces!;
    await api().create(who, s.board);
    await api().channel(who, s.board, s.channel, true, 'lane');
    const { id: grant } = await api().install(
      who,
      s.board,
      { key: s.installation, channel: s.channel, agent, platform: 'linear', destination: '-' },
      'install'
    );
    await api().changeLinearMirror(who, s.board, { key: s.installation, channel: s.channel, grant }, 0, 'start');
    r.offline(true);
    expect(await r.send(api().linearMirrors!.port!, r.event('Issue', 'create'), 'delayed')).toBe(202);
    const receipt = () =>
      f.store.db
        .query<
          { state: string; attempts: number },
          []
        >("SELECT state,attempts FROM board_linear_deliveries WHERE delivery='delayed'")
        .get();
    const waitFor = async (done: () => boolean) => {
      const deadline = Date.now() + 8000;
      while (!done()) {
        if (Date.now() >= deadline) throw Error('Timed out waiting for the mirror receipt');
        await Bun.sleep(30);
      }
    };
    await waitFor(() => !!receipt()?.attempts);
    // Advance the persisted retry counter to its last attempt and let normal startup run it.
    f.store.db.exec("UPDATE board_linear_deliveries SET attempts=5,due=0 WHERE delivery='delayed'");
    await f.restart();
    await waitFor(() => receipt()?.state === 'failed');
    expect((await api().threads(who, s.board, s.channel)).items).toHaveLength(0);
    r.offline(false);
    const phone = profilePhone(() => f.board, { ...config, ...options }, '81', alice);
    const home = await phone({ command: 'space', strings: { board: s.board, path: s.channel } });
    const list = await phone({ button: home.control('Integrations') });
    const inspect = await phone({ select: list.control('Inspect an installation'), values: ['0'] });
    const panel = await phone({ button: inspect.control('Linear mirror') });
    await phone({ button: panel.control('Retry failed deliveries') });
    await waitFor(() => receipt()?.state === 'imported');
    expect((await api().threads(who, s.board, s.channel)).items).toHaveLength(1);
    const source = await api().integrationStatus(who, s.board, s.channel);
    expect(source[0]!.linearMirror!.counts).toEqual({ imported: 1 });
  } finally {
    await f.close();
    r.close();
  }
}, 20000);

test('a busy Linear port leaves the Board usable and binds the listener when the port becomes available', async () => {
  const remote = startLinearFixture(true);
  const busy = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response(null, { status: 404 }) });
  const port = busy.port!;
  const f = fixture(
    undefined,
    {
      boardSpaces: true,
      boardOperatorUserIds: [alice],
      boardLinearSources: [remote.source],
      boardLinearWebhookPort: port
    },
    undefined,
    remote.request
  );
  try {
    expect(f.board.spaces!.linearMirrors!.port).toBeUndefined();
    await f.board.spaces!.create({ member: alice }, remote.source.board);
    expect((await f.board.spaces!.info({ member: alice }, remote.source.board)).name).toBe(remote.source.board);
    await busy.stop(true);
    const end = Date.now() + 6000;
    while (!f.board.spaces!.linearMirrors!.port && Date.now() < end) await Bun.sleep(60);
    expect(f.board.spaces!.linearMirrors!.port).toBe(port);
  } finally {
    await busy.stop(true);
    await f.close();
    remote.close();
  }
}, 10000);
