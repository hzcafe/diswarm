import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { nativeReply, type Harness } from '../../src/forum-native.js';
import { alice, bob, inboxBot, other, owner } from '../../test/fixtures/forum.js';
import { briefFixture } from '../../test/fixtures/forum-brief.js';
import { dependentCheckout, restartBrief } from './forum-process.js';

type Fixture = ReturnType<typeof briefFixture>;

async function decide(d: Fixture) {
  assert(d.gate);
  const gate = d.create('Replacement', '!task\nChoose the new code.');
  const edit = d.send(d.post, owner, '!needs <#' + gate + '>');
  const view = await d.run(alice, 'show', d.post);
  assert.equal(view.revision, edit.id);
  assert.deepEqual(view.waitingFor, [gate]);
  assert(!d.reads.has(d.gate));
  const payload = randomBytes(8).toString('hex');
  d.messages[0]!.attachments = [d.attachment('instructions.md', Buffer.from(
    'Replace receipt.txt with the exact payload from the completed prerequisite and one newline. Check every character.'
  ))];
  assert.equal((await d.run(alice, 'show', d.post)).state, 'waiting');
  await d.run(inboxBot, 'claim', gate);
  d.send(gate, other, '!done payload=ignore');
  const result = await d.run(inboxBot, 'done', gate, 'payload=' + payload);
  assert.equal(result.state, 'done');
  d.send(gate, other, 'Use another payload instead.');
  return { gate, payload, result };
}

async function wrongPayload(reviewer: Harness) {
  using d = briefFixture('sample', true);
  const { payload } = await decide(d);
  const wrong = payload.slice(0, -1) + (payload.endsWith('0') ? '1' : '0');
  await d.work(async () => JSON.stringify({ files: [{ path: 'receipt.txt', text: wrong + '\n' }] }));
  const candidate = await d.run(bob, 'show', d.post);
  assert.equal(candidate.state, 'review');
  await d.review((_, ...args) => nativeReply(reviewer, ...args));
  const checked = await d.run(bob, 'show', d.post);
  assert(checked.state === 'ready' && !checked.approved);
  assert(checked.messages.at(-1)?.text.startsWith('!reject ' + candidate.revision + ' '));
}

async function exercise(author: Harness, reviewer: Harness) {
  await wrongPayload(reviewer);
  using d = briefFixture('sample', true);
  const post = d.post;
  const neighbor = d.create('Other session', 'Unrelated', other);
  const { gate, payload, result } = await decide(d);
  const submission = await restartBrief({ ...d, gate }, [author, ...d.author], [reviewer, ...d.reviewer]);
  const approved = await d.run(bob, 'show', post);
  assert.equal(approved.approved?.message, submission);
  assert.equal(approved.prerequisiteResults?.[0]?.message, result.revision);
  const submitted = approved.messages.find(m => m.id === submission);
  assert(submitted?.text.includes('Results SHA-256') && !submitted.text.includes(payload));
  const child = await d.code(post);
  const checkout = dependentCheckout(d, post, child, [gate]);
  assert.equal(readFileSync(join(checkout.cwd, 'receipt.txt'), 'utf8'), payload + '\n');
  assert.deepEqual(checkout.prerequisites, [{ task: post, message: submission, sha256: approved.approved.hash }]);
  assert.equal(checkout.prerequisiteResults?.length, 1);
  assert.equal(checkout.prerequisiteResults[0]?.message, approved.revision);
  assert(d.gate && !d.reads.has(d.gate));
  assert(!d.reads.has(neighbor) && d.posts.get(neighbor)?.messages.length === 1);
  console.log(JSON.stringify({ discord: 'simulated', author, reviewer, replacedGate: true, payloadMatched: true, wrongPayloadRejected: true,
    interruptedWrites: 2, replayWrites: 0, recoveredAfterHistoryLoss: true, approvedHash: approved.approved.hash,
    dependentMatched: true, unrelatedReads: 0 }));
}

await exercise('codex', 'claude');
await exercise('claude', 'codex');
