import { expect, test } from 'bun:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { temporaryDirectory } from '../src/temporary-directory.js';
import { baselinePath, lintCounts, updateBaseline } from '../scripts/lint.js';

// After fixing findings, rerecord the counts with `bun scripts/lint.ts --update`.
test('lint findings equal the recorded baseline, which only goes down', async () => {
  expect(await lintCounts()).toEqual(await Bun.file(baselinePath).json());
}, 60_000);

test('updating the lint baseline reports each increase and records fixes after a retry', async () => {
  await using dir = await temporaryDirectory(join(tmpdir(), 'diswarm-lint-test-'));
  const path = join(dir.path, 'baseline.json'); const baseline = { complexity: 3, assertions: 1 };
  await Bun.write(path, JSON.stringify(baseline));
  await expect(updateBaseline(path, { complexity: 1, assertions: 2, casts: 1 }))
    .rejects.toThrow('assertions: 1 → 2\ncasts: 0 → 1');
  expect(await Bun.file(path).json()).toEqual(baseline);
  await updateBaseline(path, { complexity: 1 });
  expect(await Bun.file(path).json()).toEqual({ complexity: 1 });
});
