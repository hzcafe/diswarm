import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { sha256Hex } from '../../src/digest.js';
import { alice, bob, other, owner } from '../../test/fixtures/forum.js';
import { reviewFixture } from '../../test/fixtures/forum-review.js';
import { forumProcess } from './forum-process.js';

async function exercise(harness: string) {
  const d = reviewFixture();
  try {
    const title = 'Update receipt.txt';
    const brief = 'Replace pending with the color specified in my clarification and a trailing newline. Change nothing else.';
    const post = d.create(title, '!task at ' + d.base + '\n' + brief);
    const neighbor = d.create('Unrelated', 'Different project', other);
    const child = await d.code(post);
    const propose = async (color: string) => {
      const held = await d.run(alice, 'claim', '--ready', '--from', owner, '--request', 'implement-' + color);
      assert.equal(held.id, post);
      const proof = ['--claim', held.revision];
      const { cwd } = await d.run(alice, 'checkout', post, '--output', d.output, ...d.repo, ...proof);
      const file = d.patch(cwd, 'receipt.txt', color + '\n');
      const hash = sha256Hex(readFileSync(file));
      const pending = await d.run(alice, 'submit', post, bob, '--file', file, ...d.repo, ...proof);
      rmSync(cwd, { recursive: true });
      return { pending, hash };
    };
    const wrong = await propose('blue');
    const hold = await d.run(bob, 'ask', post, wrong.pending.revision, 'Which color should the receipt contain?');
    const answer = d.send(post, owner, '!clarify Exactly aqua in lowercase.', { message_reference: { message_id: hold.revision, channel_id: post } });
    const args = ['--ready', '--from', owner, '--by', alice, '--base', d.base, '--repo', d.second];
    const rejected = await forumProcess(d, post, 'review', [harness, ...args]);
    assert.equal(rejected.state, 'ready');
    const reason = d.posts.get(post)?.messages.at(-1);
    assert.equal(reason?.message_reference?.message_id, answer.id);
    assert(reason.content.startsWith('!reject ' + answer.id + ' '));
    assert.equal((await d.run(alice, 'show', child)).state, 'waiting');
    const { pending, hash } = await propose('aqua');
    assert.notEqual(wrong.hash, hash);
    await assert.rejects(d.run(bob, 'accept', post, answer.id, '--repo', d.second), /stale/);
    const outcome = await forumProcess(d, post, 'review', [harness, ...args]);
    assert.equal(outcome.state, 'done');
    assert.equal(outcome.approved?.message, pending.revision);
    assert.equal(outcome.approved.hash, hash);
    assert.equal(outcome.approved.reviewer, bob);
    assert.equal(d.posts.get(post)?.messages.at(-1)?.message_reference?.message_id, pending.revision);
    await assert.rejects(d.run(bob, 'review', harness, ...args), /No matching review/);
    const result = await d.checkout(alice, child);
    assert.equal(readFileSync(join(result.cwd, 'receipt.txt'), 'utf8'), 'aqua\n');
    assert.deepEqual(result.prerequisites, [{ task: post, message: pending.revision, sha256: hash }]);
    assert(!d.reads.has(neighbor));
    assert.equal(d.posts.get(post)?.messages.length, 9);
    console.log(JSON.stringify({ harness, discord: 'simulated', reviewer: bob, rejected: wrong.hash, hash, state: outcome.state, verdict: outcome.result,
      prerequisite: result.prerequisites[0]?.sha256, unrelatedReads: 0, duplicateReplies: 0 }));
  } finally { d.cleanup(); }
}

for (const harness of ['codex', 'claude']) await exercise(harness);
