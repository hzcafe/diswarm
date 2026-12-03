import { registryPath } from '../src/install.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BoardService, boardCli } from '../src/board-service.js';
import { Store } from '../src/store.js';

// Reproduce a frequent prefix over a msgboard-sized local history, with ten different original post audiences.
const count = Number(process.argv[2] ?? 14000);
assert(Number.isSafeInteger(count) && count >= 300 && count <= 250000, 'Supply 300–250000 messages.');
const dir = await mkdtemp(join(tmpdir(), 'dx-search-bench-')),
  store = new Store(registryPath(dir));
const service = new BoardService(
  store,
  '70',
  () => {},
  undefined,
  async (_member, id) => id === '70' || Number(id) % 2 === 0
);
const start = performance.now();
try {
  const tasks = Array.from({ length: 10 }, (_, i) =>
    service.act('discord:100', String(i), {
      action: 'create',
      channel: String(100 + i),
      recordAfter: '10',
      needs: [],
      text: 'Release verification ' + i
    })
  );
  store.db
    .transaction(() => {
      for (let i = 0; i < count; i++) {
        const task = tasks[i % tasks.length]!,
          message = String(i + 100);
        service.tasks.post(
          'discord:100',
          'message-' + message,
          { message },
          task.id,
          { text: 'Deployment verification for revision ' + i, source: { channel: task.channel!, message } },
          () => {}
        );
      }
    })
    .immediate();
  service.listen(dir);
  const insertedMs = performance.now() - start;
  let beats = 0;
  const timer = setInterval(() => beats++, 1);
  const ms: Record<string, number> = {};
  try {
    for (const [name, text, sort] of [
      ['coldPrefix', 'deplo', 'newest'],
      ['warmPrefix', 'deplo', 'newest'],
      ['warmRelevance', 'verif', 'relevance'],
      ['warmFilter', 'from:discord:100', 'oldest']
    ] as const) {
      const start = performance.now();
      const result = await service.browser.searchMember('100', '70', { text, sort });
      ms[name] = Math.round((performance.now() - start) * 10) / 10;
      assert.equal(result.hits.length, 5);
      if (count >= 2100) {
        assert.equal(result.total, 1000);
        assert.equal(result.capped, true);
      }
      for (const hit of result.hits) assert(Number(hit.channel) % 2 === 0);
    }
    const local = JSON.parse(await boardCli(dir, ['search', 'all', 'deplo', '--sort', 'oldest']));
    assert.equal(local.hits.length, 5);
    const rows = store.db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM board_search_docs').get()!.n;
    assert.equal(rows, count + tasks.length);
    assert(beats > 0, 'Cold indexing did not release the event loop.');
    console.log(
      JSON.stringify(
        {
          bun: Bun.version,
          platform: process.platform,
          arch: process.arch,
          messages: count,
          posts: tasks.length,
          allowedPosts: 5,
          indexedRows: rows,
          insertedMs: Math.round(insertedMs),
          milliseconds: ms,
          timerTicks: beats
        },
        null,
        2
      )
    );
  } finally {
    clearInterval(timer);
  }
} finally {
  await service.close();
  store.close();
  await rm(dir, { recursive: true, force: true });
}
