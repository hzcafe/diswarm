import assert from 'node:assert/strict';
import { resolve } from 'node:path';

const [baseline, command = baseline === '--preload-board' ? 'board' : 'help'] = Bun.argv.slice(2);
assert(baseline && (command === 'doctor' || command === 'help' || command === 'board'), 'Use bun scripts/bench-cli.ts --preload-board or TRUSTED_OLD_CLI.ts [help|doctor|board]');
const current = resolve(import.meta.dir, '../src/cli.ts');
const preload = baseline === '--preload-board';
if (preload) assert.equal(command, 'board');
const original = preload
  ? [...['board-connect', 'board-service', 'board-worker'].flatMap(name => ['--preload', resolve(import.meta.dir, '../src/' + name + '.ts')]), current]
  : [resolve(baseline)];
const before: number[] = []; const after: number[] = [];
let boardHelp: string | undefined;

function sample(args: string[]) {
  const start = performance.now();
  const result = Bun.spawnSync([process.execPath, ...args, command]);
  const elapsed = performance.now() - start;
  assert.equal(result.exitCode, 0, 'CLI failed during ' + command);
  const output = result.stdout.toString();
  if (command === 'doctor') {
    const status: unknown = JSON.parse(output);
    assert(status && typeof status === 'object' && 'codex' in status && status.codex === 'connected');
  } else if (command === 'board') {
    for (const name of ['files', 'run', 'connect']) assert(output.includes('diswarm board ' + name));
    boardHelp ??= output;
    assert.equal(output, boardHelp, 'Board help differs between runs');
  } else {
    for (const name of ['start', 'doctor', 'board']) assert(output.includes('diswarm ' + name));
  }
  return elapsed;
}

function medianMs(samples: number[]) {
  const middle = samples.toSorted((a, b) => a - b)[Math.floor(samples.length / 2)];
  assert(middle);
  return middle;
}

sample([current]);
sample(original);
for (let round = 0; round < 11; round++) {
  if (round % 2) before.push(sample(original));
  after.push(sample([current]));
  if (!(round % 2)) before.push(sample(original));
}
const oldMs = medianMs(before); const newMs = medianMs(after);
console.log(JSON.stringify({ command, preload, oldMs, newMs, speedup: oldMs / newMs, before, after }, null, 2));
