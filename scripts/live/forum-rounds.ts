import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha256Hex } from '../../src/digest.js';
import { alice, bob, inboxBot, owner } from '../../test/fixtures/forum.js';
import { reviewFixture } from '../../test/fixtures/forum-review.js';
import { phone } from '../../test/fixtures/forum-phone.js';
import { dependentCheckout, pair, recoverFile } from './forum-process.js';

async function seed(d: ReturnType<typeof reviewFixture>) {
  const post = d.create('Update receipt.txt', '!task <@' + alice + '> at ' + d.base + ' via <@' + inboxBot + '>' +
    '\nReplace pending with the color specified in my clarification and a trailing newline. Change nothing else.');
  const held = await d.run(alice, 'claim', '--ready', '--from', owner, '--request', 'color');
  const proof = ['--claim', held.revision];
  const { cwd } = await d.run(alice, 'checkout', post, '--output', d.output, ...d.repo, ...proof);
  const file = d.patch(cwd, 'receipt.txt', 'blue\n');
  const pending = await d.run(alice, 'submit', post, bob, '--file', file, ...d.repo, ...proof);
  const hold = await d.run(bob, 'ask', post, pending.revision, 'Which color should the receipt contain?',
    '--option', 'Exactly blue in lowercase.', '--option', 'Exactly aqua in lowercase.', '--source', pending.revision);
  await using mobile = phone(d, { bot: inboxBot, allowAnswers: true });
  const inbox = await mobile.interact();
  assert(inbox.buttons[0]?.url?.endsWith('/' + post + '/' + hold.revision));
  const picker = await mobile.interact(inbox.press('Answer 1'));
  const evidence = picker.embeds?.[0]?.description;
  assert(evidence?.includes('/' + post + '/' + pending.revision) && evidence.includes('candidate.patch'));
  const preview = await mobile.interact(...picker.select('Exactly aqua in lowercase.'));
  assert.equal(preview.embeds?.[1]?.description, evidence);
  assert.equal(d.posts.get(post)!.messages.at(-1)?.id, hold.revision);
  const sent = await mobile.interact(preview.press('Post answer'));
  const replies = d.posts.get(post)!.messages.filter(m => m.message_reference?.message_id === hold.revision);
  assert.equal(replies.length, 1);
  const answer = replies[0]!;
  assert.equal(answer.author.id, inboxBot);
  assert.equal(answer.content, '!clarify <@' + owner + '> via Inbox\nExactly aqua in lowercase.');
  assert(sent.content.includes('/' + post + '/' + answer.id));
  assert((await mobile.interact(inbox.press('Refresh'))).content.includes('0 waiting'));
  return { post, rejected: sha256Hex(readFileSync(file)), answer, source: pending.revision };
}

async function exercise(author: string, reviewer: string) {
  const d = reviewFixture();
  try {
    const { post, rejected, answer, source } = await seed(d);
    const neighbor = d.create('Unrelated', '!task <@' + alice + '> at ' + d.base + '\nAnother task');
    const args = ['--ready', '--from', owner, '--base', d.base, '--limit', '2', '--post', post, '--wait-seconds', '45'];
    const worker = [author, ...args, '--request', 'color', '--reviewer', bob, '--path', 'receipt.txt', ...d.repo];
    const judge = [reviewer, ...args, '--after', answer.id, '--by', alice, '--repo', d.second];
    const { work, review, replay } = await pair(d, post, worker, judge);
    const messages = d.posts.get(post)!.messages;
    const [denial, claim, submit, accept] = messages.slice(-4);
    assert(denial && claim && submit && accept, 'Expected four review receipts');
    assert.deepEqual(JSON.parse(readFileSync(join(d.dir, 'lost-rejection'), 'utf8')), [denial.id, claim.id]);
    assert.deepEqual(JSON.parse(readFileSync(join(d.dir, 'lost-submission'), 'utf8')), [submit.id, accept.id]);
    assert(denial.content.startsWith('!reject ' + answer.id + ' '));
    assert(claim.content.startsWith('!claim ') && submit.content.startsWith('!submit ') && accept.content.startsWith('!accept '));
    assert.deepEqual(work, { used: 2, reason: 'limit', receipts: [{ post, claim: claim.id, turn: 2, state: 'review', revision: submit.id }] });
    const spent = { reason: 'limit', used: 2, decisions: [denial.id, accept.id] };
    assert.deepEqual(review, { ...spent, receipts: [{ post, review: submit.id, state: 'done', revision: accept.id }] });
    assert.deepEqual(replay, { ...spent, receipts: [] });
    const data = d.files.get(submit.attachments[0]!.id);
    assert(data);
    const hash = sha256Hex(data);
    assert.notEqual(hash, rejected);
    const outcome = await d.run(alice, 'show', post);
    assert.equal(outcome.state, 'done');
    assert.equal(outcome.approved?.hash, hash);
    assert.equal(outcome.approved.reviewer, bob);
    assert.equal(d.files.size, 2);
    const download = recoverFile(d, post, outcome.approved.message, outcome.approved.hash);
    const result = dependentCheckout(d, post, await d.code(post));
    assert.equal(readFileSync(join(result.cwd, 'receipt.txt'), 'utf8'), 'aqua\n');
    assert.deepEqual(result.prerequisites, [{ task: post, message: submit.id, sha256: hash }]);
    assert(!d.reads.has(neighbor));
    console.log(JSON.stringify({ author, reviewer, discord: 'simulated', state: outcome.state, rejected, hash, download,
      reviewerProcesses: 3, decisionsRecovered: replay.used, extraReceipts: replay.receipts.length,
      choice: { source, answer: answer.id, selected: 'Exactly aqua in lowercase.', publicReplies: 1 },
      prerequisite: result.prerequisites[0]?.sha256, unrelatedReads: 0, uploads: d.files.size, answeredFromInbox: true, lostResponses: 2 }));
  } finally { d.cleanup(); }
}

await exercise('codex', 'claude');
await exercise('claude', 'codex');
