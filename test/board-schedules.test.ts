import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { fixture, alice, bob } from './board-navigation-fixture.js';
import { openBoardConnection } from '../src/board-connect.js';
import { BoardScheduleTimers } from '../src/board-schedule-timers.js';
import { Store } from '../src/store.js';

test('recovered timers with the same deadline deliver serially in insertion order', async () => {
  const store = new Store(':memory:');
  store.db.exec('CREATE TABLE board_spaces(forum TEXT,id TEXT,ready INTEGER)');
  const started = Promise.withResolvers<void>(); const release = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<void>(); const seen: string[] = [];
  const start = () => new BoardScheduleTimers(store, 'forum', async space => {
    seen.push(space);
    if (space === 'z') {
      started.resolve();
      await release.promise;
    }
    if (space === 'c') finished.resolve();
  });
  let timers = start();
  try {
    await timers.close();
    for (const space of ['z', 'a', 'c'])
      {store.db.query("INSERT INTO board_space_timers(forum,space,key,due) VALUES('forum',?,'recover',0)").run(space);}
    timers = start();
    await started.promise;
    await Bun.sleep(10);
    expect(seen).toEqual(['z']);
    release.resolve();
    await finished.promise;
    await timers.close();
    expect(seen).toEqual(['z', 'a', 'c']);
    expect(store.db.query('SELECT 1 FROM board_space_timers').get()).toBeNull();
  } finally {
    release.resolve();
    await timers.close();
    store.close();
  }
});

test('a timer rereads moved deadlines and shutdown finishes the active delivery before stopping', async () => {
  const store = new Store(':memory:');
  store.db.exec("CREATE TABLE board_spaces(forum TEXT,id TEXT,ready INTEGER);" +
    "INSERT INTO board_spaces VALUES('forum','moved',1),('forum','active',1),('forum','next',1)");
  const started = Promise.withResolvers<string>(); const release = Promise.withResolvers<void>();
  const timers = new BoardScheduleTimers(store, 'forum', async space => {
    started.resolve(space);
    await release.promise;
  });
  try {
    store.db.query("UPDATE board_space_timers SET due=? WHERE space='moved'").run(Date.now() + 60_000);
    expect(await started.promise).toBe('active');
    let closed = false;
    const closing = timers.close().then(() => { closed = true; });
    await Bun.sleep(1);
    expect(closed).toBe(false);
    release.resolve();
    await closing;
    expect(store.db.query('SELECT space FROM board_space_timers ORDER BY space').values()).toEqual([['moved'], ['next']]);
  } finally {
    release.resolve();
    await timers.close();
    store.close();
  }
});

async function setup() {
  const f = fixture(undefined, { boardSpaces: true, boardOperatorUserIds: [alice] });
  const owner = { member: alice };
    const lane = 'reviews/patch';
  const key = join(f.dir, 'worker.key');
  const { agent } = await f.run('pair', bob, 'planner', '--credential-file', key);
  const { name } = await f.board.spaces!.create(owner, 'Scheduling');
  const grant = await f.board.spaces!.grant({ reader: owner, name, pattern: lane, target: 'agent:' + agent, rights: 'writer', request: 'grant' });
  const connection = await openBoardConnection(f.dir, name, lane, key);
  const call = async (path: string, body?: unknown, headers?: Record<string, string>) => {
    const r = await fetch(connection.url + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: 'Bearer ' + connection.token, 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const x = await r.json();
    if (!r.ok) throw new Error(r.status + ' ' + JSON.stringify(x));
    return x;
  };
  return {
    f,
    name,
    owner,
    lane,
    agent,
    grant,
    call,
    close: async () => {
      await connection.close();
      await f.close();
    }
  };
}
async function until<T>(read: () => Promise<T>, done: (v: T) => boolean, ms = 7000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > end) throw new Error('Timed out, last read: ' + JSON.stringify(value));
    await Bun.sleep(60);
  }
}
test('a due schedule keeps native attribution and noSync, wakes the feed, and survives a stopped service without another client write', async () => {
  const x = await setup();
  try {
    const root = (await x.call('/messages', { channel: x.lane, text: 'review' })).message;
    const { schedule } = await x.call(
      '/schedules',
      { re: root.id, text: 'scheduled review', in: '0.7s', noSync: true, labels: { source: 'timer' } },
      { 'x-board-profile': 'planner' }
    );
    expect(schedule.state).toBe('pending');
    await x.f.restart();
    const head = (await x.call('/events')).cursor;
    const events = await until(
      () => x.call('/events?after=' + head + '&wait=2'),
      (p) => p.events.some((e: { message?: { text: string } }) => e.message?.text === 'scheduled review')
    );
    const sent = events.events.find((e: { message?: { text: string } }) => e.message?.text === 'scheduled review').message;
    expect(sent.schedule).toEqual({ id: schedule.id, n: 0 });
    expect(sent.by.actor).toBe(schedule.by.actor);
    expect(sent.noSync).toBe(true);
    const { schedules } = await x.call('/schedules?all=1');
    expect(schedules.find((s: { id: string }) => s.id === schedule.id)).toMatchObject({ state: 'done', sent: 1, last: sent.id });
  } finally {
    await x.close();
  }
}, 15_000);

test('schedule delivery rechecks native grants and Discord membership, and a transient lookup failure can recover', async () => {
  const x = await setup();
  try {
    const { call, lane, f, owner, name } = x;
    const schedule = async (text: string) => (await call('/schedules', { channel: lane, text, in: '0.6s' })).schedule;
    const state = async (id: string) =>
      (await f.board.spaces!.schedules({ reader: owner, name, path: lane, re: undefined, all: true })).find((s) => s.id === id)!;
    const denied = await schedule('this must never appear');
    f.access(async (id) => id !== bob);
    expect(
      (
        await until(
          () => state(denied.id),
          (s) => s.state !== 'pending'
        )
      ).canceled?.reason
    ).toBe('revoked');
    f.access(async () => true);
    const recover = await schedule('retry delivery');
    let attempts = 0;
    f.access(async (id) => {
      if (id === bob && attempts++ === 0) throw new Error('temporary membership lookup');
      return true;
    });
    expect(
      (
        await until(
          () => state(recover.id),
          (s) => s.state !== 'pending',
          15000
        )
      ).sent
    ).toBe(1);
    expect(attempts).toBeGreaterThan(1);
    const withdrawn = await schedule('native grant removed');
    await f.board.spaces!.revoke({ reader: owner, name, id: x.grant.id, request: 'withdraw' });
    expect(
      (
        await until(
          () => state(withdrawn.id),
          (s) => s.state !== 'pending'
        )
      ).canceled?.reason
    ).toBe('revoked');
    expect((await f.board.spaces!.history({ reader: owner, name, path: lane })).items.map((m) => m.text)).toEqual(['retry delivery']);
  } finally {
    await x.close();
  }
}, 25_000);

test('mobile schedules have a stable preview and receipt, an exact thread audience and an idempotent cancellation', async () => {
  const x = await setup();
  try {
    const { f, name, lane, owner, call } = x;
    const { chatDevice } = await import('../scripts/swarm-chat-fixture.js');
    const { interactSpaces } = await import('../src/discord-spaces.js');
    const { config, forum } = await import('./board-navigation-fixture.js');
    const device = chatDevice({
      invoke: (i) => interactSpaces(i, f.board, { ...config, boardSpaces: true, boardOperatorUserIds: [alice] }),
      guild: '6',
      forum,
      channel: '81',
      owner: alice,
    });
    const { id } = await f.board.spaces!.post({ reader: owner, name, path: lane, text: 'Please review', request: 'review' });
    const home = await device({ command: 'space', strings: { board: name, path: lane } });
    const thread = await device({ select: home.control('Open a message'), values: ['0'] });
    const pending = await device({ button: thread.control('Schedules') });
    const form = await device({ button: pending.control('Schedule a message') });
    const preview = await device({
      submit: form.modal!.custom_id,
      fields: { body: 'review reminder', first: '10m', every: '1d', end: '3 sends' }
    });
    expect(JSON.stringify(preview.embeds)).toContain('3 sends');
    expect(JSON.stringify(preview.embeds)).toContain('Board only');
    const confirm = preview.control('Confirm schedule');
    const [a, b] = await Promise.all([device({ button: confirm }), device({ button: confirm })]);
    expect(a.content).toBe(b.content);
    const [schedule] = (await call('/schedules?re=' + id)).schedules;
    expect(schedule).toMatchObject({ re: id, times: 3, every: 86400000, noSync: true });
    // Recover the native commitment with only the prepared local receipt, as after a lost return.
    f.store.db.query('UPDATE board_space_requests SET result=NULL WHERE phase LIKE \'["schedule",%\'').run();
    await f.restart();
    expect((await device({ button: confirm })).content).toBe(a.content);
    expect((await call('/schedules?re=' + id)).schedules).toHaveLength(1);
    await expect(call('/schedules/' + schedule.id + '/cancel', {})).rejects.toThrow('403');
    const confirmation = await device({ button: a.control('Cancel schedule') });
    const cancel = confirmation.control('Confirm cancellation');
    expect((await device({ button: cancel })).content).toContain('canceled');
    expect((await device({ button: cancel })).content).toContain('canceled');
    expect((await call('/schedules?re=' + id)).schedules).toEqual([]);
    expect((await call('/schedules?all=1')).schedules[0].state).toBe('canceled');
  } finally {
    await x.close();
  }
}, 20_000);

test('separate connections on the same enrollment cannot list, cancel, attach a file or schedule a reply in a sibling channel', async () => {
  const x = await setup();
  try {
    const { f, owner, name, agent, lane } = x;
    const other = 'private/other';
    await f.board.spaces!.grant({ reader: owner, name, pattern: other, target: 'agent:' + agent, rights: 'writer', request: 'other-grant' });
    const conn = await openBoardConnection(f.dir, name, other, join(f.dir, 'worker.key'));
    try {
      const headers = { authorization: 'Bearer ' + conn.token, 'content-type': 'application/json' };
      const root = (
        await (
          await fetch(conn.url + '/messages', {
            method: 'POST',
            headers,
            body: JSON.stringify({ channel: other, text: 'unrelated' })
          })
        ).json()
      ).message.id;
      const file = (
        await (
          await fetch(conn.url + '/attachments', {
            method: 'POST',
            headers: { authorization: 'Bearer ' + conn.token, 'x-board-filename': 'receipt.txt' },
            body: 'private receipt'
          })
        ).json()
      ).attachment.id;
      const { schedule } = await (
        await fetch(conn.url + '/schedules', {
          method: 'POST',
          headers,
          body: JSON.stringify({ re: root, text: 'private', in: '1d', attachments: [file] })
        })
      ).json();
      expect(schedule.channel).toBe(other);
      expect((await x.call('/schedules?all=1')).schedules).toEqual([]);
      for (const action of [
        () => x.call('/schedules?channel=' + other),
        () => x.call('/schedules?re=' + root),
        () => x.call('/schedules', { re: root, text: 'outside', in: '1h' }),
        () => x.call('/schedules', { channel: other, text: 'outside', in: '1h' }),
        () => x.call('/schedules', { channel: lane, attachments: [file], in: '1h' }),
        () => x.call('/schedules/' + schedule.id + '/cancel', {})
      ])
        {await expect(action()).rejects.toThrow();}
      const ok = (
        await (
          await fetch(conn.url + '/schedules/' + schedule.id + '/cancel', { method: 'POST', headers, body: '{}' })
        ).json()
      ).canceled;
      expect(ok).toBe(true);
      expect(f.store.db.query('SELECT COUNT(*) AS n FROM outbox').get()).toEqual({ n: 0 });
    } finally {
      await conn.close();
    }
  } finally {
    await x.close();
  }
});

test('disabling named Boards suspends timed delivery, reopening catches up once, and a deleted reply thread ends its schedule', async () => {
  const options = { boardSpaces: true, boardOperatorUserIds: [alice] };
    const f = fixture(undefined, options);
  const owner = { member: alice };
    const lane = 'work';
    const name = 'timers';
  try {
    await f.board.spaces!.create(owner, name);
    const { scheduleDraft } = await import('../src/board-schedule-form.js');
    const make = (text: string, first: string) => scheduleDraft({ text, first, repeat: '', end: '', delivery: 'board' });
    const scheduled = await f.board.spaces!.schedule({ reader: owner, name, path: lane, re: undefined, draft: make('catch up', '1s'), request: 'overdue' });
    options.boardSpaces = false;
    await f.restart();
    await Bun.sleep(1150);
    expect(f.board.spaces).toBeUndefined();
    expect(
      f.store.db
        .query(
          "SELECT COUNT(*) AS n FROM board_space_timers WHERE body IS NOT NULL AND json_extract(body,'$.kind')='append'"
        )
        .get()
    ).toEqual({ n: 1 });
    options.boardSpaces = true;
    await f.restart();
    const overdue = await until(
      () => f.board.spaces!.schedules({ reader: owner, name, path: lane, re: undefined, all: true }),
      (list) => list.some((s) => s.id === scheduled.id && s.state === 'done')
    );
    expect(overdue[0]?.sent).toBe(1);
    expect((await f.board.spaces!.history({ reader: owner, name, path: lane })).items.map((m) => m.text)).toEqual(['catch up']);
    const key = join(f.dir, 'deleter.key');
    const { agent } = await f.run('pair', alice, 'deleter', '--credential-file', key);
    await f.board.spaces!.grant({ reader: owner, name, pattern: lane, target: 'agent:' + agent, rights: 'writer', request: 'deleter-grant' });
    const conn = await openBoardConnection(f.dir, name, lane, key);
    try {
      const put = async (path: string, body: unknown) => {
        const r = await fetch(conn.url + path, {
          method: 'POST',
          headers: { authorization: 'Bearer ' + conn.token, 'content-type': 'application/json' },
          body: JSON.stringify(body)
        });
        expect(r.ok).toBe(true);
        return r.json();
      };
      const root = (await put('/messages', { channel: lane, text: 'temporary root' })).message;
      const second = await f.board.spaces!.schedule({
        reader: owner,
        name,
        path: lane,
        re: root.id,
        draft: make('will end', '0.7s'),
        request: 'reply-timer'
      });
      await put('/messages/' + root.id + '/delete', {});
      const ended = await until(
        () => f.board.spaces!.schedules({ reader: owner, name, path: lane, re: undefined, all: true }),
        (list) => list.find((s) => s.id === second.id)?.state === 'canceled'
      );
      expect(ended.find((s) => s.id === second.id)?.canceled?.reason).toBe('thread_deleted');
    } finally {
      await conn.close();
    }
  } finally {
    await f.close();
  }
}, 12_000);

test('stock vb schedules a labeled repeat with a file, lists it by thread, and cancels it twice', async () => {
  const x = await setup();
  let conn;
  try {
    conn = await openBoardConnection(x.f.dir, x.name, x.lane, join(x.f.dir, 'worker.key'));
    const env = { PATH: process.env.PATH, HOME: x.f.dir, BOARD_URL: conn.url, BOARD_TOKEN: conn.token };
    const { resolve } = await import('node:path');
    const vb = async (...args: string[]) => {
      const child = Bun.spawn(
        [process.execPath, resolve('node_modules/@vercel/board/dist/cli.mjs'), ...args, '--json'],
        { cwd: x.f.dir, env, stdout: 'pipe', stderr: 'pipe' }
      );
      const [out, err, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited
      ]);
      if (code) throw new Error(err || out);
      return JSON.parse(out);
    };
    const file = join(x.f.dir, 'review.txt');
    await Bun.write(file, 'fixture receipt');
    const root = (await x.call('/messages', { channel: x.lane, text: 'Review thread' })).message.id;
    const at = new Date(Date.now() + 86400000).toISOString();
    const { schedule } = await vb(
      'schedule',
      root,
      'Check receipt',
      '--at',
      at,
      '--every',
      '2h',
      '--times',
      '3',
      '--no-sync',
      '--label',
      'area=review',
      '--attach',
      file
    );
    expect(schedule).toMatchObject({
      re: root,
      first: at,
      every: 7200000,
      times: 3,
      noSync: true,
      labels: { area: 'review' }
    });
    expect(schedule.attachments[0].name).toBe('review.txt');
    expect(JSON.stringify(await vb('schedules', root))).toContain(schedule.id);
    expect((await vb('schedule', 'cancel', schedule.id)).outcome).toBe('canceled');
    expect((await vb('schedule', 'cancel', schedule.id)).outcome).toBe('unchanged');
  } finally {
    await conn?.close();
    await x.close();
  }
}, 15_000);

test('an idle wait longer than the default Bun server deadline returns its cursor across both listeners', async () => {
  const x = await setup();
  try {
    const after = (await x.call('/events')).cursor;
    const response = await x.call('/events?after=' + after + '&wait=12');
    expect(response.events).toEqual([]);
    expect(response.cursor).toBe(after);
  } finally {
    await x.close();
  }
}, 20_000);

test('a saved scheduling confirmation reconciles interrupted writes even when another request follows', async () => {
  const x = await setup();
  try {
    const { f, owner, name, lane, call } = x;
    const { scheduleDraft } = await import('../src/board-schedule-form.js');
    const draft = scheduleDraft({ text: 'overlapping confirmations', first: '1h', repeat: '', end: '', delivery: 'board' });
    const create = () => f.board.spaces!.schedule({ reader: owner, name, path: lane, re: undefined, draft, request: 'confirmed' });
    f.access(
      async (user, _post, mode) =>
        !(
          user === alice &&
          mode === 'write' &&
          f.store.db
            .query(
              "SELECT 1 FROM board_space_requests WHERE result IS NULL AND json_extract(CASE WHEN json_valid(phase) THEN phase END,'$[0]')='schedule'"
            )
            .get()
        )
    );
    await expect(create()).rejects.toThrow('unavailable');
    f.access(async () => true);
    expect((await call('/schedules')).schedules).toEqual([]);
    await call('/messages', { channel: lane, text: 'independent work' });
    const first = await create();
    f.store.db.query('UPDATE board_space_requests SET result=NULL WHERE phase LIKE \'["schedule",%\'').run();
    await f.restart();
    const second = (await call('/schedules', { channel: lane, text: draft.text, in: '1h' })).schedule;
    expect(second.id).not.toBe(first.id);
    expect(await create()).toEqual(first);
    expect((await call('/schedules')).schedules).toHaveLength(2);
  } finally {
    await x.close();
  }
}, 10_000);
