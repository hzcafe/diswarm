import { registryPath } from '../src/install.js';
// Run with Bun. Both processes use the normal Board service and socket in a disposable state directory.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { BoardService, boardCli } from '../src/board-service.js';
import { openBoardConnection } from '../src/board-connect.js';
import { Store } from '../src/store.js';

const owner = '111111111111111111',
  forum = '222222222222222222',
  name = 'recovery',
  lane = 'work';
const sleep = (ms: number) => Bun.sleep(ms);
async function awaitState<T>(read: () => T | Promise<T>, ready: (value: T) => boolean, deadline: number) {
  while (true) {
    const v = await read();
    if (ready(v)) return v;
    if (Date.now() > deadline) throw Error('Timed out waiting for the recovered schedule');
    await sleep(100);
  }
}
if (process.argv[2] === 'serve') {
  const dir = process.argv[3]!;
  const store = new Store(registryPath(dir));
  const board = new BoardService(
    store,
    forum,
    () => {},
    { projectRoots: [], boardSpaces: true, boardOperatorUserIds: [owner] },
    async (id) => id === owner
  );
  board.listen(dir);
  const key = join(dir, 'worker.key');
  if (!(await Bun.file(key).exists())) {
    const saved = await board.spaces!.create({ member: owner }, name);
    const { agent } = JSON.parse(await boardCli(dir, ['pair', owner, 'timer', '--credential-file', key]));
    await board.spaces!.grant({ member: owner }, saved.name, lane, 'agent:' + agent, 'writer', 'worker');
  }
  console.log('ready');
  await new Promise<void>((resolve) => process.once('SIGTERM', resolve));
  await board.close();
  store.close();
} else {
  const dir = await mkdtemp(join(tmpdir(), 'dx-schedule-restart-'));
  const spawn = () =>
    Bun.spawn([process.execPath, import.meta.path, 'serve', dir], { stdout: 'pipe', stderr: 'inherit' });
  let child = spawn();
  const listen = async () => {
    for await (const line of child.stdout.pipeThrough(new TextDecoderStream())) if (line.includes('ready')) return;
    throw Error('Child stopped before it was ready');
  };
  let connection: Awaited<ReturnType<typeof openBoardConnection>> | undefined;
  try {
    await listen();
    connection = await openBoardConnection(dir, name, lane, join(dir, 'worker.key'));
    const call = async (path: string, data?: unknown) => {
      const r = await fetch(connection!.url + path, {
        method: data === undefined ? 'GET' : 'POST',
        headers: { authorization: 'Bearer ' + connection!.token, 'content-type': 'application/json' },
        body: data === undefined ? undefined : JSON.stringify(data)
      });
      if (!r.ok) throw Error(await r.text());
      return r.json();
    };
    const { schedule } = await call('/schedules', {
      channel: lane,
      text: 'due across downtime',
      in: '1.5s',
      every: '1m',
      times: 2,
      noSync: true
    });
    const db = new Database(registryPath(dir));
    try {
      const first = db
        .query<
          { forum: string; space: string; key: string; due: number; body: string },
          []
        >("SELECT forum,space,key,due,body FROM board_space_timers WHERE body IS NOT NULL AND json_extract(body,'$.kind')='append' ORDER BY due LIMIT 1")
        .get();
      assert(first);
      child.kill('SIGKILL');
      await child.exited;
      // Simulate shutdown between committing the native journal and persisting the first alarm.
      db.query('DELETE FROM board_space_timers WHERE space=?').run(first.space);
      await sleep(Math.max(0, Date.parse(schedule.next) - Date.now() + 100));
      child = spawn();
      await listen();
      const list = async () => (await call('/schedules?all=1')).schedules.find((s: any) => s.id === schedule.id);
      // Observe only the host registry until the native journal has armed ordinal 1.
      // No Board request can wake or repair the restarted service during this check.
      await awaitState(
        () =>
          db
            .query("SELECT 1 FROM board_space_timers WHERE space=? AND json_extract(body,'$.events[0].payload.n')=1")
            .get(first.space),
        Boolean,
        Date.now() + 12_000
      );
      const after = await awaitState(list, (s) => s.sent === 1, Date.now() + 10_000);
      assert(after.next && Date.parse(after.next) > Date.now());
      // A lost delivery ACK can leave the exact already-delivered native envelope in the host queue.
      child.kill('SIGKILL');
      await child.exited;
      db.query('INSERT OR REPLACE INTO board_space_timers(forum,space,key,due,body) VALUES(?,?,?,?,?)').run(
        first.forum,
        first.space,
        first.key,
        Date.now(),
        first.body
      );
      child = spawn();
      await listen();
      await awaitState(
        () => db.query('SELECT 1 FROM board_space_timers WHERE space=? LIMIT 1').get(first.space),
        (row) => row === null,
        Date.parse(after.next) + 15_000
      );
      const ended = await awaitState(list, (s) => s.state === 'done', Date.parse(after.next) + 12_000);
      const messages = (await call('/messages?channel=' + lane)).messages.filter(
        (m: any) => m.schedule?.id === schedule.id
      );
      assert.equal(ended.sent, 2);
      assert.deepEqual(messages.map((m: any) => m.schedule.n).sort(), [0, 1]);
      assert(messages.every((m: any) => m.noSync && m.by.actor === schedule.by.actor));
      console.log(
        JSON.stringify({
          schedule: schedule.id,
          sends: ended.sent,
          ordinals: messages.map((m: any) => m.schedule.n),
          creator: schedule.by.actor,
          recoveredMissingAlarm: true,
          replayedAcknowledgment: true,
          processKills: 2
        })
      );
    } finally {
      db.close();
    }
  } finally {
    await connection?.close();
    child.kill('SIGTERM');
    await child.exited;
    await rm(dir, { recursive: true, force: true });
  }
}
