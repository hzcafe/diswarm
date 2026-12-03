import { registryPath } from '../src/install.js';
// Real service processes, a disposable named Board, and the ordinary enrolled CLI.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Database } from 'bun:sqlite';
import { Store } from '../src/store.js';
import { BoardService, boardCli } from '../src/board-service.js';
const owner = '100000000000000000',
  forum = '200000000000000000',
  name = 'Recovery',
  lane = 'work/review';
if (process.argv[2] === 'serve') {
  const dir = process.argv[3]!,
    store = new Store(registryPath(dir));
  const board = new BoardService(
    store,
    forum,
    () => {},
    { projectRoots: [], boardSpaces: true, boardOperatorUserIds: [owner] },
    async (id) => id === owner
  );
  try {
    board.listen(dir);
    const key = join(dir, 'worker.key');
    if (!(await Bun.file(key).exists())) {
      await board.spaces!.create({ member: owner }, name);
      const { agent } = JSON.parse(await boardCli(dir, ['pair', owner, 'recovery', '--credential-file', key]));
      await board.spaces!.grant({ member: owner }, name, lane, 'agent:' + agent, 'manager', 'manager');
    }
    console.log('ready');
    await new Promise<void>((resolve) => process.once('SIGTERM', resolve));
  } finally {
    await board.close();
    store.close();
  }
} else {
  const dir = await mkdtemp(join(tmpdir(), 'dx-watch-recovery-'));
  const spawn = () =>
    Bun.spawn([process.execPath, import.meta.path, 'serve', dir], { stdout: 'pipe', stderr: 'inherit' });
  let child = spawn(),
    db: Database | undefined;
  const ready = async () => {
    for await (const chunk of child.stdout.pipeThrough(new TextDecoderStream())) if (chunk.includes('ready')) return;
    throw Error('Child stopped before startup.');
  };
  const wait = async (read: () => Promise<boolean> | boolean) => {
    const end = Date.now() + 15000;
    while (!(await read())) {
      if (Date.now() > end) throw Error('Recovery timed out.');
      await Bun.sleep(50);
    }
  };
  const kill = async () => {
    child.kill('SIGKILL');
    await child.exited;
  };
  const cli = async (...args: string[]) =>
    JSON.parse(await boardCli(dir, ['space', ...args, '--credential-file', join(dir, 'worker.key')]));
  try {
    await ready();
    db = new Database(registryPath(dir));
    db.exec('PRAGMA busy_timeout=5000');
    const spec = JSON.stringify({ id: 'review', event: 'message.posted', reply: 'review acknowledged' });
    await cli('install-watcher', name, lane, '-', spec);
    // Leave the effect reservation intact while the native post commits independently.
    db.exec(
      "CREATE TRIGGER lose_post_receipt BEFORE UPDATE OF nativeId ON board_space_watch_effects WHEN NEW.nativeId IS NOT NULL BEGIN SELECT RAISE(ABORT,'fixture lost post acknowledgment'); END"
    );
    const source = await cli('post', name, lane, 'Review patch');
    await wait(async () => (await cli('history', name, lane)).items.some((m: any) => m.text === 'review acknowledged'));
    assert.equal(
      db.query<{ state: string }, [string]>('SELECT state FROM board_space_watch_effects WHERE source=?').get(source.id)
        ?.state,
      'prepared'
    );
    await kill();
    db.exec(
      'DROP TRIGGER lose_post_receipt; CREATE TABLE reached_native_ack(seen INTEGER PRIMARY KEY); CREATE TRIGGER lose_ack_receipt BEFORE UPDATE OF acked ON board_space_watch_effects WHEN NEW.acked=1 BEGIN INSERT OR IGNORE INTO reached_native_ack VALUES(1); SELECT RAISE(IGNORE); END'
    );
    child = spawn();
    await ready();
    // This marker is written at the attempted local ACK update, after the native ACK returned.
    await wait(
      () =>
        !!db!
          .query("SELECT 1 FROM reached_native_ack,board_space_watch_effects e WHERE e.state='sent' AND e.acked=0")
          .get()
    );
    await kill();
    db.exec('DROP TRIGGER lose_ack_receipt');
    child = spawn();
    await ready();
    await wait(() => !!db!.query("SELECT 1 FROM board_space_watch_effects WHERE state='sent' AND acked=1").get());
    const items = (await cli('history', name, lane)).items;
    assert.equal(items.length, 2);
    assert.equal(items.filter((m: any) => m.text === 'review acknowledged').length, 1);
    const [w] = (await cli('watchers', name, lane)).items;
    const [effect] = (await cli('watcher', name, lane, w.generation)).effects;
    assert(effect.acked && effect.source === source.id && effect.chain.join() === 'review');
    console.log(
      JSON.stringify({
        processKills: 2,
        source: source.id,
        reply: effect.message,
        origin: effect.origin,
        posts: items.length,
        acknowledged: effect.acked
      })
    );
  } finally {
    child.kill('SIGTERM');
    await child.exited;
    db?.close();
    await rm(dir, { recursive: true, force: true });
  }
}
