import { registryPath } from '../src/install.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BoardService, boardCli } from '../src/board-service.js';
import { Store } from '../src/store.js';

const followers = Number(process.argv[2] ?? 1000);
const waiters = Number(process.argv[3] ?? 32);
assert(Number.isSafeInteger(followers) && followers > 0 && followers <= 5000);
assert(Number.isSafeInteger(waiters) && waiters > 0 && waiters <= Math.min(200, followers));
const dir = await mkdtemp(join(tmpdir(), 'dx-activity-bench-'));
const store = new Store(registryPath(dir));
const board = new BoardService(store, '70', () => {});
const run = (profile: number, ...args: string[]) =>
  boardCli(dir, [...args, '--profile', 'reader-' + profile]).then(JSON.parse);
const ms = (n: number) => Math.round(n * 10) / 10;
const waiting: Promise<void>[] = [];
try {
  const create = (channel: string) =>
    board.act('discord:100', channel, {
      action: 'create',
      channel,
      recordAfter: '10',
      needs: [],
      text: 'Activity benchmark'
    });
  const topic = create('101'),
    other = create('102');
  board.listen(dir);
  for (let i = 0; i < followers; i++) await run(i, 'activity-follow', topic.id, 'follow');
  const points: string[] = [];
  for (let i = 0; i < waiters; i++) points.push((await run(i, 'activity', topic.id, 'mentions')).checkpoint);

  // Observe when all real socket reads have finished their first empty query and installed a listener.
  const ready = Promise.withResolvers<void>();
  const watch = board.watch.bind(board);
  let queries = 0;
  board.watch = (keys, signal, check) =>
    watch(keys, signal, async () => {
      const value = await check();
      if (++queries === waiters) ready.resolve();
      return value;
    });
  const ages: number[] = [];
  let start = 0;
  for (const [i, point] of points.entries())
    waiting.push(
      run(i, 'activity-wait', topic.id, '--cursor', point, '--wait-seconds', '30').then((page) => {
        ages.push(performance.now() - start);
        assert.deepEqual(
          page.items.map((item: { text: string; reason: string }) => [item.text, item.reason]),
          [['@humans assigned check', 'mention']]
        );
      })
    );
  await Promise.race([ready.promise, ...waiting]);
  const post = (id: string, text: string) => board.post('discord:100', crypto.randomUUID(), { text }, id, { text });
  post(other.id, 'Unrelated work');
  const idleMs = 150;
  await Bun.sleep(idleMs);
  const unrelatedRechecks = queries - waiters;
  assert.equal(unrelatedRechecks, 0);
  start = performance.now();
  const { seq } = post(topic.id, '@humans assigned check');
  const commitMs = ms(performance.now() - start);
  await Promise.all(waiting);
  ages.sort((a, b) => a - b);
  const count = store.db
    .query<{ n: number }, [number]>('SELECT count(*) AS n FROM board_activity_items WHERE event=?')
    .get(seq)!.n;
  assert.equal(count, followers);
  const readStart = performance.now();
  assert.equal((await run(0, 'activity', topic.id, 'unread')).unread, 1);
  const readMs = ms(performance.now() - readStart);
  console.log(
    JSON.stringify(
      {
        bun: Bun.version,
        platform: process.platform,
        arch: process.arch,
        followers,
        waiters,
        recipientRows: count,
        idleMs,
        unrelatedRechecks,
        commitMs,
        commitStartToSocketResponseP50Ms: ms(ages[Math.floor(ages.length / 2)]!),
        commitStartToSocketResponseP95Ms: ms(ages[Math.ceil(ages.length * 0.95) - 1]!),
        readMs
      },
      null,
      2
    )
  );
} finally {
  await board.close();
  await Promise.allSettled(waiting);
  store.close();
  await rm(dir, { force: true, recursive: true });
}
