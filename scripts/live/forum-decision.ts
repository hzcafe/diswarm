import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Harness } from '../../src/forum-native.js';
import { alice, bob, inboxBot, other, owner, publisher } from '../../test/fixtures/forum.js';
import { phone } from '../../test/fixtures/forum-phone.js';
import { git, reviewFixture } from '../../test/fixtures/forum-review.js';
import { forumCommand } from '../../src/forum-cli.js';
import { forumProcess, joinProcess } from './forum-process.js';

type Fixture = ReturnType<typeof reviewFixture>;
const reassign = process.argv.includes('--reassign');
const replacement = '100000000000000008';
const delegated = process.argv.includes('--delegate');
const correction = delegated || reassign || process.argv.includes('--correction');
const color = correction ? 'teal' : 'aqua';

async function questions(ui: ReturnType<typeof phone>, question: string) {
  if (!delegated) return ui.interact();
  const page = await ui.interact('plan');
  const focus = await ui.interact(page.press('Needs attention'));
  assert(focus.content.includes('1 · Question'));
  assert(focus.buttons.find(b => b.label === 'Open 1')?.url?.endsWith('/' + question));
  return ui.interact(focus.press('Forum questions'));
}

async function choose(d: Fixture, post: string, sent: string, question: string) {
  const settings = { channelId: delegated ? post : undefined, forumQuestionOwners: delegated ? { [publisher]: owner } : {}, bot: inboxBot, allowAnswers: true, path: join(d.dir, 'phone.sqlite') };
  let confirm = '';
  {
    await using ui = phone(d, settings);
    if (delegated) assert((await ui.interact('forum', other)).content.includes('0 waiting'));
    const list = await questions(ui, question);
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
  if (delegated) {
    await using revoked = phone(d, { ...settings, forumQuestionOwners: {} });
    assert((await revoked.interact(confirm)).content.includes('unavailable'));
  }
  await using ui = phone(d, settings);
  const send = ui.rest.post;
  let writes = 0;
  ui.rest.post = async (...args) => { await send(...args); writes++; throw new Error('Simulated acknowledgement loss'); };
  const sentOnce = await ui.interact(confirm);
  assert(sentOnce.content.includes('Answer posted'));
  assert.equal((await ui.interact(confirm)).content, sentOnce.content);
  assert.equal(writes, 1);
  assert((await ui.interact()).content.includes('0 waiting'));
  return { confirm, receipt:sentOnce.content };
}

async function recoveredAnswer(d: Fixture, post: string, outcome: Awaited<ReturnType<typeof choose>>, related: string[]) {
  const settings = { channelId: delegated ? post : undefined, forumQuestionOwners: delegated ? { [publisher]: owner } : {}, bot: inboxBot };
  const record = d.posts.get(post)!;
  const snapshot = JSON.stringify(record.messages);
  record.thread.thread_metadata.archived = true;
  const reply = record.messages.find(m => m.content.startsWith('!clarify '));
  const question = reply?.message_reference?.message_id;
  assert(reply && question);
  await using restarted = phone(d, { ...settings, path: join(d.dir, 'phone.sqlite') });
  const recovered = await restarted.interact(outcome.confirm);
  assert.equal(recovered.content, outcome.receipt);
  await using fresh = phone(d, settings);
  const page = await fresh.interact(recovered.press('Answered'));
  assert(page.content.includes('Archived') && page.content.toLowerCase().includes(color));
  assert(page.content.includes('<@' + owner + '>') && page.content.includes('<@' + bob + '>'));
  const target = (name: string) => page.buttons.find(b => b.label === name)?.url;
  assert(target('Question 1')?.endsWith('/' + post + '/' + question));
  assert(target('Reply 1')?.endsWith('/' + post + '/' + reply.id));
  const prompt = await fresh.interact(page.press('Find answer'));
  assert(prompt.modal);
  const filtered = await fresh.interact(prompt.modal, owner, true, color);
  const args = ['decisions', color, '--archived', '--post', post, '--from', delegated ? publisher : owner, '--by', owner];
  const worker = await joinProcess(d, post, related, { actor: '100000000000000025', args, writes: 0 });
  assert.equal(worker.items.length, 1);
  const [item] = worker.items;
  assert.equal(item.answer.author, inboxBot);
  assert.equal(item.asker, bob);
  assert.equal(item.questionUrl, target('Question 1'));
  assert.equal(item.answerUrl, target('Reply 1'));
  assert.deepEqual(filtered.buttons.filter(b => b.url).map(b => b.url), [item.questionUrl, item.answerUrl]);
  assert.equal(JSON.stringify(d.posts.get(post)?.messages), snapshot);
  return { archived:true, freshInbox:true, exactTargets:true, replayWrites:0, search:'phone and independent CLI' };
}

async function idle(d: Fixture, actor: string, args: string[]) {
  const work = ['work', ...args, '--request', 'check', '--limit', '1', ...d.repo];
  const result = await forumCommand(await d.open(actor), work, async () => { throw new Error('Unexpected model call'); });
  assert.deepEqual(result, { reason: 'idle', receipts: [], used: 0 });
}

async function repair(d: Fixture, post: string, args: string[], related: string[]) {
  const actor = reassign ? replacement : alice;
  const repo = reassign ? join(d.dir, 'replacement') : d.seed;
  if (reassign) git(d.dir, 'clone', '-q', '--no-local', '--', d.seed, repo);
  const result = await forumProcess(d, post, 'work', { actor, related, args: [...args, '--request', 'repair', '--repo', repo] });
  assert.equal(result.holder, actor);
  return result;
}

function workerFixture() {
  const d = reviewFixture();
  return { ...d, [Symbol.dispose]: d.cleanup };
}

async function release(d: Fixture, post: string, args: string[]) {
  const hold = d.send(post, owner, '!hold via <@' + inboxBot + '>\nWaiting for release');
  await idle(d, alice, args);
  const settings = { bot: inboxBot, allowAnswers: true, path: join(d.dir, 'phone.sqlite') };
  let confirm;
  {
    await using ui = phone(d, settings);
    const page = await ui.interact('tasks');
    assert(page.content.includes('Paused') && page.buttons[0]?.url?.endsWith('/' + hold.id));
    const preview = await ui.interact(page.press('Resume 1'));
    assert(preview.content.includes('Waiting for release') && preview.content.includes('public'));
    confirm = preview.press('Confirm resume');
  }
  await using ui = phone(d, settings);
  const receipt = await ui.interact(confirm);
  assert(receipt.content.includes('Hold lifted'));
  assert.equal((await ui.interact(confirm)).content, receipt.content);
  const resumed = await d.run(alice, 'show', post);
  assert.equal(resumed.messages.length, 3);
  assert.equal(resumed.messages.at(-1)?.replyTo, hold.id);
  assert.equal(resumed.messages.at(-1)?.author, inboxBot);
  assert.equal(resumed.state, 'ready');
}

async function verifyHistory(d: Fixture, message: string, hash: string) {
  await using ui = phone(d, { bot: inboxBot });
  const active = await ui.interact('tasks');
  assert(active.content.includes('0 active'));
  const page = await ui.interact(active.press('History'));
  if (delegated) {
    assert(!page.content.includes(hash.slice(0, 12)) && !page.content.includes('Receipt color'));
    return;
  }
  assert(page.content.includes('Done') && page.content.includes(hash.slice(0, 12)));
  assert(page.content.includes('Approved by <@' + bob + '>'));
  assert(page.buttons[0]?.url?.endsWith('/' + message));
}

async function publish(d: Fixture) {
  const text = [
    'Author, prepare a candidate now with exactly aqua in lowercase and one trailing newline in receipt.txt.',
    'Reviewer, before deciding, ask me to pick the final color from the two options aqua and teal.',
    'Once I have answered, check the patch against my chosen color. Author, use the final chosen color for any correction.'
  ].join('\n');
  if (!delegated) {
    const post = d.create('Receipt color', '!task <@' + alice + '> in sample via <@' + inboxBot + '>\n' + text);
    return { post, related: [], child: undefined };
  }
  const file = join(d.dir, 'plan.json');
  await Bun.write(file, JSON.stringify([
    { key: 'paint', title: 'Receipt color', text, for: alice },
    { key: 'check', title: 'Check', text: 'Verify the chosen color.', needs: ['paint'] }
  ]));
  const plan = await (await d.open(publisher)).plan(file, { request: 'colors', base: d.base, inbox: owner, via: inboxBot });
  assert('plan' in plan);
  return { post: plan.tasks[0]!.id, related: [plan.plan], child: plan.tasks[1]!.id };
}

async function exercise(author: Harness, reviewer: Harness) {
  using d = workerFixture();
  const neighbor = d.create('Unrelated', '!task in sample', '100000000000000024');
  const { post, related, child } = await publish(d);
  const scope = ['--ready', '--from', delegated ? publisher : owner, '--post', post, '--base', d.base];
  if (!delegated) scope.push('--project', 'sample');
  const args = [author, ...scope, '--reviewer', bob, '--path', 'receipt.txt'];
  const review = [reviewer, ...scope, '--by', alice, '--repo', d.second, '--retry-format'];
  if (reassign) {
    await release(d, post, args);
    review.push('--by', replacement);
  }
  const candidate = await forumProcess(d, post, 'work', { actor: alice, related, args: [...args, '--request', 'draft', ...d.repo] });
  assert(candidate.review && candidate.state === 'review');
  const { message, hash } = candidate.review;
  const pending = await forumProcess(d, post, 'review', { actor: bob, related, args: review });
  assert(pending.state === 'blocked' && pending.decisions?.[0]?.sources?.[0]?.id === message);
  if (reassign) {
    d.send(post, owner, '!assign <@' + replacement + '>');
    await idle(d, replacement, args);
  }
  const choice = await choose(d, post, message, pending.revision);
  const answer = await d.run(alice, 'show', post);
  assert(answer.state === 'review' && answer.review?.hash === hash && !answer.approved);
  assert.equal(answer.messages.at(-1)?.replyTo, pending.revision);
  assert.equal(answer.messages.at(-1)?.author, inboxBot);
  if (delegated) assert.equal(answer.decisions?.[0]?.answer?.member, owner);
  let final = answer;
  if (correction) {
    const rejected = await forumProcess(d, post, 'review', { actor: bob, related, args: review });
    assert.equal(rejected.state, 'ready');
    assert(rejected.messages.at(-1)?.text.startsWith('!reject ' + answer.revision));
    if (reassign) await idle(d, alice, args);
    final = await repair(d, post, args, related);
    assert(final.review && final.review.hash !== hash);
  }
  const approved = final.review;
  assert(approved);
  const done = await forumProcess(d, post, 'review', { actor: bob, related, args: review });
  assert.equal(done.messages.length, reassign ? 12 : delegated ? 10 : correction ? 9 : 6);
  assert.equal(done.messages.at(-1)?.replyTo, final.revision);
  assert.equal(done.state, 'done');
  assert.deepEqual(done.approved, { message: approved.message, hash: approved.hash, base: approved.base, reviewer: bob });
  const result = await d.checkout(alice, child ?? await d.code(post));
  assert.deepEqual(result.prerequisites, [{ task: post, message: approved.message, sha256: approved.hash }]);
  assert.equal(readFileSync(join(result.cwd, 'receipt.txt'), 'utf8'), color + '\n');
  await verifyHistory(d, approved.message, approved.hash);
  const answered = await recoveredAnswer(d, post, choice, related);
  assert(!d.reads.has(neighbor) && d.posts.get(neighbor)?.messages.length === 1);
  console.log(JSON.stringify({ discord: 'simulated', author, reviewer, messages: done.messages.length,
    ...reassign && { heldBeforePickup: true, resumeWrites: 1, replacementWriter: final.holder, preventedPickups: 3 },
    ...delegated && { publisher, answerer: owner, operatorDenied: true, removedMappingDenied: true, answerCredited: true, fromPlan: true },
    scriptedChoice: color, answered, historyMatched: !delegated || undefined, inboxRestarts: reassign || delegated ? 2 : 1, lostResponses: 1, answerWrites: 1,
    rejected: correction ? hash : undefined, sha256: approved.hash, dependentMatched: true, unrelatedReads: 0 }));
}

await exercise('codex', 'claude');
await exercise('claude', 'codex');
