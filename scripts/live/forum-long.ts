import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import type { Harness } from '../../src/forum-native.js';
import { alice, owner } from '../../test/fixtures/forum.js';
import { reviewFixture } from '../../test/fixtures/forum-review.js';
import { recoverAnswer } from './forum-process.js';

async function exercise(harness: Harness) {
  const fixture = reviewFixture();
  using d = { ...fixture, [Symbol.dispose]: fixture.cleanup };
  const post = d.create('Long answer', 'Send the verification report.');
  const code = randomBytes(5).toString('hex');
  const report = '# Verification\n\n' + 'All checks passed.\n'.repeat(1000) + '\nVerification code: ' + code;
  const { reply, listen } = recoverAnswer(d, post, report);
  assert(!reply.content.includes(code));
  const question = d.send(post, owner, 'What verification code ended your report? Reply with just the code.',
    { message_reference: { message_id: reply.id } });
  const result = await listen(harness, owner, 1);
  const answer = d.posts.get(post)!.messages.at(-1)!;
  assert.deepEqual(result, { me: alice, harness, receipts: [{ post, input: question.id, reply: answer.id }] });
  assert.equal(answer.message_reference?.message_id, question.id);
  assert.equal(answer.content, code);
  assert.deepEqual(await listen(harness, owner, 0), { me: alice, harness, receipts: [] });
  assert.equal(d.posts.get(post)!.messages.length, 4);
  console.log(JSON.stringify({ discord: 'simulated', harness, bytes: Buffer.byteLength(report), processes: 4,
    interrupted: true, attachments: d.files.size, replayWrites: 0, recoveredCode: true }));
}

await exercise('codex');
await exercise('claude');
