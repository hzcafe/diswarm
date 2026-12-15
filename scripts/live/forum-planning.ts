import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Harness } from '../../src/forum-native.js';
import { phone } from '../../test/fixtures/forum-phone.js';
import { alice, bob, forum, inboxBot, other } from '../../test/fixtures/forum.js';
import { reviewFixture } from '../../test/fixtures/forum-review.js';
import { forumProcess } from './forum-process.js';

const scoped = process.argv.includes('--scoped');
type Trial = ReturnType<typeof reviewFixture>;

function publish(d: Trial, stop?: number) {
  const cmd = [process.execPath, '--no-env-file', '--preload', join(import.meta.dir, '../../test/fixtures/forum-plan.ts'),
    join(import.meta.dir, '../../src/cli.ts'), 'agent', 'plan', '--request', 'release', '--file', 'plan.json', '--base', d.base];
  const env = { PATH: process.env.PATH, DISWARM_AGENT_TOKEN_FILE: join(d.dir, 'fixture-token'), DISWARM_AGENT_FORUM_ID: forum,
    DISWARM_AGENT_BOT_ID: inboxBot, PLAN_STOP_AFTER: String(stop) };
  const log = join(d.dir, 'posts.json');
  const original = JSON.stringify([...d.posts.values()]);
  writeFileSync(log, original);
  const child = Bun.spawnSync(cmd, { cwd: d.dir, env, timeout: 30000 });
  assert.equal(child.exitCode, stop ? 77 : 0, child.stderr.toString());
  const state = readFileSync(log, 'utf8');
  if (!stop) {
    assert.equal(state, original);
    return JSON.parse(child.stdout.toString());
  }
  for (const post of JSON.parse(state)) d.posts.set(post.thread.id, post);
  assert.equal(child.stdout.length, 0);
  assert.equal([...d.posts.values()].reduce((n, p) => n + p.messages.length, 0), stop + 1);
  return null;
}

async function reviewOnPhone(d: Trial, post: string, message: string) {
  await using ui = phone(d, { bot:inboxBot, channelId:post });
  const status = await ui.interact('plan');
  const page = await ui.interact(status.press('Needs attention'));
  assert(page.content.includes('In review') && page.content.includes('Reviewer <@' + bob + '>'));
  assert(page.buttons.some(b => b.url?.endsWith('/' + post + '/' + message)));
  return page.press('Refresh');
}

async function approvedOnPhone(d: Trial, post: string, refresh: string, {hash, message}: { hash: string; message: string }) {
  await using ui = phone(d, { bot:inboxBot, channelId:post });
  const focus = await ui.interact(refresh);
  assert(focus.content.includes('Nothing needs attention'));
  const page = await ui.interact(focus.press('All tasks'));
  assert(page.content.includes('Approved by <@' + bob + '> · ' + hash.slice(0,12)));
  assert(page.buttons.some(b => b.url?.endsWith('/' + post + '/' + message)));
}

async function pair(d: Trial, item: { post: string; path: string; related: string[] }, author: Harness, reviewer: Harness) {
  const { post, path, related } = item;
  const target = scoped ? ['--plan', related[0]!] : ['--post', post];
  const scope = ['--ready', ...target, '--from', inboxBot, '--base', d.base];
  const work = await forumProcess(d, post, 'work', { actor: alice, related,
    args: [author, ...scope, '--path', path, '--reviewer', bob, '--request', 'work-' + post, ...d.repo] });
  assert(work.review && work.holder === alice && work.review.reviewer === bob);
  const refresh = scoped ? await reviewOnPhone(d,post,work.review.message) : undefined;
  const review = await forumProcess(d, post, 'review', { actor: bob, related,
    args: [reviewer, ...scope, '--by', alice, '--repo', d.second] });
  assert.equal(review.state, 'done');
  assert.equal(review.approved?.hash, work.review.hash);
  if (refresh) await approvedOnPhone(d,post,refresh,work.review);
  return work.review.hash;
}

async function verify() {
  const d = reviewFixture({ 'receipt.txt': 'pending\n', 'copy.txt': 'pending\n' });
  try {
    const neighbor = d.create('Other', '!task', other);
    const code = randomBytes(8).toString('hex');
    writeFileSync(join(d.dir, 'fixture-token'), 'fixture-worker', { mode: 0o600 });
    writeFileSync(join(d.dir, 'plan.json'), JSON.stringify([
      { key: 'copy', title: 'Copy', text: 'Set copy.txt to the exact contents of receipt.txt from the approved prerequisite.', for: alice, needs: ['write'] },
      { key: 'write', title: 'Write', text: 'Replace all of receipt.txt with the literal code ' + code + ' and one trailing newline.', for: alice }
    ]));
    publish(d, 5);
    const first = [...d.posts.keys()][2];
    assert(first);
    await assert.rejects(d.run(alice,'claim',first), /unavailable/);
    publish(d, 7);
    await assert.rejects(d.run(alice,'claim',first), /unavailable/);
    publish(d, 8);
    const receipt = publish(d);
    const gate = receipt.plan, copy = receipt.tasks[0].id;
    assert.equal(first, receipt.tasks[1].id);
    await assert.rejects(d.run(alice,'claim',copy), /unavailable/);
    const parent = await pair(d, { post: first, path: 'receipt.txt', related: scoped ? [gate, copy] : [gate] }, 'codex', 'claude');
    const child = await pair(d, { post: copy, path: 'copy.txt', related: [gate, first] }, 'claude', 'codex');
    assert.deepEqual(publish(d), receipt);
    d.advance(Date.now() - d.now() + 1000);
    const checkout = await d.checkout(alice, await d.code(copy));
    assert.deepEqual(checkout.prerequisites.map(item => item.sha256), [parent, child]);
    for (const name of ['receipt.txt', 'copy.txt']) assert.equal(readFileSync(join(checkout.cwd, name), 'utf8'), code + '\n');
    assert(!d.reads.has(neighbor) && d.posts.get(neighbor)?.messages.length === 1);
    console.log(JSON.stringify({ discord:'simulated', scope: scoped ? 'plan' : 'post', creatorProcesses:5,
      ...scoped && { phoneReviews:2, phoneApprovals:2, phoneRestarts:2 }, interruptedWrites:[5,7,8], prematureClaimsDenied:3,
      parent:{ author:'codex', reviewer:'claude', sha256:parent }, child:{ author:'claude', reviewer:'codex', sha256:child },
      replayWrites:0, dependentMatched:true, unrelatedReads:0 }));
  } finally { d.cleanup(); }
}

await verify();
