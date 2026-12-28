import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Harness } from '../../src/forum-native.js';
import { alice, bob, inboxBot, other } from '../../test/fixtures/forum.js';
import { reviewFixture } from '../../test/fixtures/forum-review.js';
import { forumProcess, recoverCreation } from './forum-process.js';

async function exercise(author: Harness, reviewer: Harness) {
  const d = reviewFixture();
  try {
    const neighbor = d.create('Unrelated', '!task in sample', other);
    const code = randomBytes(6).toString('hex');
    const brief = 'Replace all of receipt.txt with the literal code ' + code + ' and a single trailing newline.';
    const create = ['create', 'Verify the receipt', brief, '--for', alice, '--project', 'sample', '--request', 'plan-1'];
    const post = await recoverCreation(d, inboxBot, create);
    const scope = ['--ready', '--post', post, '--from', inboxBot, '--project', 'sample', '--base', d.base];
    const work = await forumProcess(d, post, 'work', [author, ...scope, '--path', 'receipt.txt', '--reviewer', bob,
      '--request', 'patch', ...d.repo]);
    assert(work.review && work.holder === alice && work.review.reviewer === bob);
    const done = await forumProcess(d, post, 'review', [reviewer, ...scope, '--by', alice, '--repo', d.second]);
    assert.equal(done.state, 'done');
    assert.equal(done.approved?.hash, work.review.hash);
    const again = await d.run(inboxBot, 'create', ...create.slice(1));
    assert(again.id === post && again.revision === done.revision && again.messages.length === 5);
    const checkout = await d.checkout(alice, await d.code(post));
    assert.deepEqual(checkout.prerequisites, [{ task: post, message: work.review.message, sha256: work.review.hash }]);
    assert.equal(readFileSync(join(checkout.cwd, 'receipt.txt'), 'utf8'), code + '\n');
    assert(!d.reads.has(neighbor) && d.posts.get(neighbor)?.messages.length === 1);
    console.log(JSON.stringify({ discord: 'simulated', author, reviewer, creatorProcesses: 3, interruptedWrites: 2,
      replayWrites: 0, messages: done.messages.length, sha256: work.review.hash, dependentMatched: true, unrelatedReads: 0 }));
  } finally { d.cleanup(); }
}

await exercise('codex', 'claude');
await exercise('claude', 'codex');
