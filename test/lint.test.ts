import { expect, test } from 'bun:test';
import { baselinePath, lintCounts } from '../scripts/lint.js';

// After fixing findings, rerecord the counts with `bun scripts/lint.ts --update`.
test('lint findings equal the recorded baseline, which only goes down', async () => {
  expect(await lintCounts()).toEqual(await Bun.file(baselinePath).json());
}, 60_000);
