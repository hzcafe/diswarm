import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Harness } from '../../src/forum-native.js';
import { alice, bob, inboxBot, other, owner } from '../../test/fixtures/forum.js';
import { phone } from '../../test/fixtures/forum-phone.js';
import { reviewFixture } from '../../test/fixtures/forum-review.js';
import { forumProcess } from './forum-process.js';

type Fixture = ReturnType<typeof reviewFixture>;
const correction = process.argv.includes('--correction');
const color = correction ? 'teal' : 'aqua';

async function choose(d: Fixture, sent: string, question: string) {
  const settings = { bot: inboxBot, allowAnswers: true, path: join(d.dir, 'phone.sqlite') };
  let confirm = '';
  {
    await using ui = phone(d, settings);
    const list = await ui.interact();
    assert(list.content.includes('1 waiting'));
    const detail = await ui.interact(list.press('Answer 1'));
    const proof = JSON.stringify(detail.embeds);
    assert(proof.includes('/' + sent) && proof.includes('+aqua') && !proof.includes('!submit'));
    const labels = new Map(detail.menu?.options?.map(o => [o.label.toLowerCase(), o.label]));
    const label = labels.get(color);
    assert(label && labels.has('teal') && labels.has('aqua'), 'Missing color choice');
    const preview = await ui.interact(...detail.select(label));
    assert(preview.content.includes('/' + question) && preview.embeds?.[0]?.description?.includes(label));
    confirm = preview.press('Post answer');
  }
  await using ui = phone(d, settings);
  const send = ui.rest.post;
  let writes = 0;
  ui.rest.post = async (...args) => { await send(...args); writes++; throw Error('Simulated acknowledgement loss'); };
  const sentOnce = await ui.interact(confirm);
  assert(sentOnce.content.includes('Answer posted'));
  assert.equal((await ui.interact(confirm)).content, sentOnce.content);
  assert.equal(writes, 1);
  assert((await ui.interact()).content.includes('0 waiting'));
}

async function exercise(author: Harness, reviewer: Harness) {
  const d = reviewFixture();
  try {
    const neighbor = d.create('Unrelated', '!task in sample', other);
    const post = d.create('Receipt color', [
      '!task <@' + alice + '> in sample via <@' + inboxBot + '>',
      'Author, prepare a candidate now with exactly aqua in lowercase and one trailing newline in receipt.txt.',
      'Reviewer, before deciding, ask me to pick the final color from the two options aqua and teal.',
      'Once I have answered, check the patch against my chosen color. Author, use the final chosen color for any correction.'
    ].join('\n'));
    const scope = ['--ready', '--from', owner, '--post', post, '--project', 'sample', '--base', d.base];
    const work = (key: string) => forumProcess(d, post, 'work', [author, ...scope, '--request', key, '--reviewer', bob, '--path', 'receipt.txt', ...d.repo]);
    const review = [reviewer, ...scope, '--by', alice, '--repo', d.second];
    const candidate = await work('draft');
    assert(candidate.review && candidate.state === 'review');
    const { message, hash } = candidate.review;
    const pending = await forumProcess(d, post, 'review', review);
    assert(pending.state === 'blocked' && pending.decisions?.[0]?.sources?.[0]?.id === message);
    await choose(d, message, pending.revision);
    const answer = await d.run(alice, 'show', post);
    assert(answer.state === 'review' && answer.review?.hash === hash && !answer.approved);
    assert.equal(answer.messages.at(-1)?.replyTo, pending.revision);
    assert.equal(answer.messages.at(-1)?.author, inboxBot);
    let final = answer;
    if (correction) {
      const rejected = await forumProcess(d, post, 'review', review);
      assert.equal(rejected.state, 'ready');
      assert(rejected.messages.at(-1)?.text.startsWith('!reject ' + answer.revision));
      final = await work('repair');
      assert(final.review && final.review.hash !== hash);
    }
    const approved = final.review;
    assert(approved);
    const done = await forumProcess(d, post, 'review', review);
    assert.equal(done.messages.length, correction ? 9 : 6);
    assert.equal(done.messages.at(-1)?.replyTo, final.revision);
    assert.equal(done.state, 'done');
    assert.deepEqual(done.approved, { message: approved.message, hash: approved.hash, base: approved.base, reviewer: bob });
    const result = await d.checkout(alice, await d.code(post));
    assert.deepEqual(result.prerequisites, [{ task: post, message: approved.message, sha256: approved.hash }]);
    assert.equal(readFileSync(join(result.cwd, 'receipt.txt'), 'utf8'), color + '\n');
    assert(!d.reads.has(neighbor) && d.posts.get(neighbor)?.messages.length === 1);
    console.log(JSON.stringify({ discord: 'simulated', author, reviewer, messages: done.messages.length,
      scriptedChoice: color, inboxRestarts: 1, lostResponses: 1, answerWrites: 1,
      rejected: correction ? hash : undefined, sha256: approved.hash, dependentMatched: true, unrelatedReads: 0 }));
  } finally { d.cleanup(); }
}

await exercise('codex', 'claude');
await exercise('claude', 'codex');
