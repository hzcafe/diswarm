import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { sha256Json } from '../src/digest.js';
import { inboxFixture } from '../test/fixtures/board-inbox.js';

const requestMs = 5;
async function measure(f: ReturnType<typeof inboxFixture>) {
  f.reset(() => sleep(requestMs));
  const start = performance.now();
  const page = await f.page();
  const ms = performance.now() - start;
  const count = f.posts.size;
  assert.equal(page.count, count);
  assert.equal(page.items[0]?.title, 'Question ' + (count - 1));
  return { ms, reads: f.requests.length, peak: f.peak, digest: sha256Json(page) };
}

type Sample = Awaited<ReturnType<typeof measure>>;
const median = (samples: Sample[]) => samples.toSorted((a, b) => a.ms - b.ms)[Math.floor(samples.length / 2)]!;

for (const count of [1, 8, 64]) {
  await using original = inboxFixture(true);
  await using optimized = inboxFixture();
  await original.seed(count);
  await optimized.seed(count);
  assert.deepEqual(await original.page(), await optimized.page());
  const before: Sample[] = []; const after: Sample[] = [];
  for (let i = 0; i < 5; i++) {
    if (i % 2 === 0) before.push(await measure(original));
    after.push(await measure(optimized));
    if (i % 2 !== 0) before.push(await measure(original));
  }
  const serial = median(before); const batched = median(after);
  for (const result of [...before, ...after]) assert.equal(result.digest, serial.digest);
  assert.equal(serial.reads, count * 5);
  assert.equal(batched.reads, count + 4);
  console.log(JSON.stringify({ count, requestMs, pairs: before.length, serial, batched, speedup: serial.ms / batched.ms }));
}
