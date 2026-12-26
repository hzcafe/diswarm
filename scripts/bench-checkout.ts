import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { sha256Hex } from '../src/digest.js';
import { prepareWorkerCheckout } from '../src/swarm-provider.js';
import { alice, bob } from '../test/fixtures/forum.js';
import { git, reviewFixture } from '../test/fixtures/forum-review.js';

type Fixture = ReturnType<typeof reviewFixture>;
type Input = { task: string; entry: string; hash: string; read: () => Buffer; base: string };
const median = (xs: number[]) => xs.toSorted((a, b) => a - b)[Math.floor(xs.length / 2)]!;

async function rebuild(d: Fixture, inputs: Input[]) {
  const cwd = join(d.dir, 'rebuild');
  const spec = { id: 'fixture', repository: d.second, revision: d.base, cwd };
  const base = await prepareWorkerCheckout(spec, undefined, undefined, inputs);
  return { base, cwd };
}

async function chain(d: Fixture, count: number) {
  const inputs: Input[] = [];
  const author = await d.open(alice); const reviewer = await d.open(bob);
  let post = await d.code();
  for (let i = 1; i <= count; i++) {
    const { cwd, base } = await rebuild(d, inputs);
    const patch = readFileSync(d.patch(cwd, 'receipt.txt', i + '\n'));
    rmSync(cwd, { recursive: true });
    const hash = sha256Hex(patch);
    await author.change(post, '!claim');
    const { revision } = await author.change(post, `!submit <@${bob}> ${base} ${hash}`, { patch });
    const accepted = await reviewer.change(post, `!accept ${revision} ${hash}`);
    assert.equal(accepted.state, 'done');
    inputs.push({ task: post, entry: revision, hash, read: () => patch, base });
    post = await d.code(post);
  }
  return { inputs, post };
}

async function measure(d: Fixture, count: number, pairs: number) {
  const { inputs, post } = await chain(d, count);
  const expected = inputs.map(p => ({ task: p.task, message: p.entry, sha256: p.hash }));
  const reference = await rebuild(d, inputs);
  rmSync(reference.cwd, { recursive: true });
  const verify = ({ base, cwd }: typeof reference) => {
    assert.equal(base, reference.base);
    assert.equal(git(cwd, 'rev-parse', 'HEAD').toString().trim(), base);
    assert.equal(git(cwd, 'status', '--porcelain').length, 0);
    assert.equal(readFileSync(join(cwd, 'receipt.txt'), 'utf8'), count + '\n');
  };
  const replay = async () => {
    const start = performance.now();
    for (let i = 1; i < count; i++) {
      const { cwd, base } = await rebuild(d, inputs.slice(0, i));
      assert.equal(base, inputs[i]!.base);
      rmSync(cwd, { recursive: true });
    }
    const result = await rebuild(d, inputs);
    const ms = performance.now() - start;
    verify(result);
    rmSync(result.cwd, { recursive: true });
    return ms;
  };
  const checkout = async () => {
    const start = performance.now();
    const result = await d.checkout(bob, post);
    const ms = performance.now() - start;
    verify(result);
    assert.deepEqual(result.prerequisites, expected);
    return ms;
  };
  await checkout();
  const before: number[] = []; const after: number[] = [];
  for (let i = 0; i < pairs; i++) {
    if (i % 2 === 0) before.push(await replay());
    after.push(await checkout());
    if (i % 2 !== 0) before.push(await replay());
  }
  const rebuildGitMs = median(before); const forumCheckoutMs = median(after);
  console.log(JSON.stringify({ count, pairs, rebuildGitMs, forumCheckoutMs, speedup: rebuildGitMs / forumCheckoutMs,
    referenceBase: reference.base, discord: 'in memory for checkout only' }));
}

const size = Number(process.argv[2] ?? 24);
assert(Number.isInteger(size) && size >= 2 && size <= 100, 'Supply a chain length from 2 to 100.');
for (const count of [1, size]) {
  const d = reviewFixture();
  try { await measure(d, count, count === 1 ? 5 : 3); }
  finally { d.cleanup(); }
}
