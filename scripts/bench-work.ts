import assert from 'node:assert/strict';
import { sha256Hex } from '../src/digest.js';
import { sources, stage, type Source } from '../src/forum-files.js';
import { stagedDiff } from '../src/forum-text.js';
import { reviewFixture } from '../test/fixtures/forum-review.js';

// One path per batch reproduces the former process count without a second implementation.
async function measure(count: number, batch: number) {
  const initial = Array.from({ length: count }, (_, i) => ({ path: 'label-' + i + '.txt', text: 'initial ' + i + '\n' }));
  const edits = initial.map(({ path, text }) => ({ path, text: text.replace('initial', 'updated') }));
  const d = reviewFixture(Object.fromEntries(initial.map(({ path, text }) => [path, text])));
  try {
    const files = new Map<string, Source>();
    const start = performance.now();
    for (let i = 0; i < count; i += batch) {
      const selection = await sources(d.seed, initial.slice(i, i + batch).map(file => file.path));
      for (const [path, source] of selection) files.set(path, source);
    }
    const readMs = performance.now() - start;
    for (let i = 0; i < count; i += batch) await stage(d.seed, files, edits.slice(i, i + batch));
    const bytes = await stagedDiff(d.seed);
    const ms = performance.now() - start;
    assert.deepEqual(Array.from(files.values(), ({ path, text }) => ({ path, text })), initial);
    assert.equal(bytes.toString().split('diff --git ').length - 1, count);
    return { ms, readMs, bytes: bytes.length, sha256: sha256Hex(bytes) };
  } finally { d.cleanup(); }
}

type Sample = Awaited<ReturnType<typeof measure>>;
const median = (samples: Sample[]) => samples.toSorted((a, b) => a.ms - b.ms)[Math.floor(samples.length / 2)]!;

await measure(1, 1);
for (const count of [1, 8, 64]) {
  const before: Sample[] = []; const after: Sample[] = [];
  for (let i = 0; i < 5; i++) {
    if (i % 2 === 0) before.push(await measure(count, 1));
    after.push(await measure(count, count));
    if (i % 2 !== 0) before.push(await measure(count, 1));
  }
  const perFile = median(before); const batched = median(after);
  for (const result of [...before, ...after]) assert.equal(result.sha256, perFile.sha256);
  console.log(JSON.stringify({ count, pairs: before.length, perFile, batched, speedup: perFile.ms / batched.ms }));
}
