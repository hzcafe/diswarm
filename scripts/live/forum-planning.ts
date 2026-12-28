import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { forumCommand } from '../../src/forum-cli.js';
import { afterPreface } from '../../src/forum-inference.js';
import { nativeReply, type Harness } from '../../src/forum-native.js';
import { phone } from '../../test/fixtures/forum-phone.js';
import { alice, bob, forum, inboxBot, other, owner, publisher } from '../../test/fixtures/forum.js';
import { git, reviewFixture } from '../../test/fixtures/forum-review.js';
import { checkpointReview, forumProcess } from './forum-process.js';

const assembly = process.argv.includes('--assembly');
const scoped = process.argv.includes('--scoped');
const mobile = process.argv.includes('--mobile');
const controlled = process.argv.includes('--operator');
const malformed = process.argv.includes('--malformed');
const checkpoint = process.argv.includes('--decisions');
let nativePrefaces = 0;
type Trial = ReturnType<typeof reviewFixture>;

async function propose(d: Trial, body: string) {
  const source = d.create('Plan', '!plan <@' + inboxBot + '> at ' + d.base + '\n' + body);
  const opts = { bot:publisher, channelId:source, forumQuestionOwners:{ [inboxBot]:owner }, forumPlanPublishers:[inboxBot] };
  await using start = phone(d,opts);
  const preview = await start.interact('plan');
  assert(preview.content.includes('3 forum posts'));
  await using confirm = phone(d,{ ...opts, allowAnswers:true });
  const request = await confirm.interact(preview.press('Confirm publication'));
  assert(request.content.includes('Waiting'));
  assert.equal(d.posts.get(source)?.messages.length,2);
  return source;
}

function publish(d: Trial, source?: string, stop?: number) {
  const cmd = [process.execPath, '--no-env-file', '--preload', join(import.meta.dir, '../../test/fixtures/forum-plan.ts'),
    join(import.meta.dir, '../../src/cli.ts'), 'agent'];
  if (source) cmd.push('publish','--from',owner,'--via',publisher,...(stop ? ['--ready'] : ['--post',source]));
  else {
    cmd.push('plan','--request','release','--file','plan.json','--base',d.base);
    if (controlled) cmd.push('--operator',owner);
  }
  const env = { PATH: process.env.PATH, DISWARM_AGENT_TOKEN_FILE: join(d.dir, 'fixture-token'), DISWARM_AGENT_FORUM_ID: forum,
    DISWARM_AGENT_BOT_ID: inboxBot, PLAN_STOP_AFTER: String(stop) };
  const log = join(d.dir, 'posts.json');
  const original = JSON.stringify([...d.posts.values()]);
  writeFileSync(log, original);
  const child = Bun.spawnSync(cmd, { cwd: d.dir, env, timeout: 30000 });
  assert.equal(child.exitCode, stop ? 77 : 0, child.stderr.toString());
  const state = readFileSync(log, 'utf8');
  if (source && !stop) {
    for (const post of JSON.parse(state)) d.posts.set(post.thread.id, post);
    const receipt = JSON.parse(child.stdout.toString());
    assert.equal(receipt.source,source);
    assert.equal(d.posts.get(source)?.messages.length,3);
    assert(d.posts.get(source)?.messages.at(-1)?.content.endsWith('/' + receipt.plan + '/' + receipt.release));
    return receipt;
  }
  if (!stop) {
    assert.equal(state, original);
    return JSON.parse(child.stdout.toString());
  }
  for (const post of JSON.parse(state)) d.posts.set(post.thread.id, post);
  assert.equal(child.stdout.length, 0);
  assert.equal([...d.posts.values()].reduce((n, p) => n + p.messages.length, 0), stop + (source ? 3 : 1));
  return null;
}

function report(d: Trial, source: string, loseResponse = false) {
  const cmd = [process.execPath,'--no-env-file','--preload',join(import.meta.dir,'../../test/fixtures/forum-plan.ts'),
    join(import.meta.dir,'../../src/cli.ts'),'agent','report','--from',owner,'--via',publisher,'--post',source];
  if (assembly) cmd.push('--base',d.base,...d.repo);
  const env = { PATH:process.env.PATH, DISWARM_AGENT_TOKEN_FILE:join(d.dir,'fixture-token'),
    DISWARM_AGENT_FORUM_ID:forum, DISWARM_AGENT_BOT_ID:inboxBot };
  const log = join(d.dir,'posts.json');
  const original = JSON.stringify([...d.posts.values()]);
  writeFileSync(log,original);
  const files = [...d.files].map(([id,bytes]) => [id,bytes.toString('base64')]);
  writeFileSync(join(d.dir,'files.json'),JSON.stringify(Object.fromEntries(files)));
  const child = Bun.spawnSync(cmd,{ cwd:d.dir,env,timeout:30000 });
  assert.equal(child.exitCode,loseResponse ? 77 : 0,child.stderr.toString());
  const state = readFileSync(log,'utf8');
  if (!loseResponse) {
    assert.equal(state,original);
    return JSON.parse(child.stdout.toString());
  }
  for (const post of JSON.parse(state)) d.posts.set(post.thread.id,post);
  return null;
}

function reproduce(d: Trial, result: { plan:string; release:string; combined:string }, code: string) {
  const { plan, release, combined } = result;
  const cmd = [process.execPath,'--no-env-file','--preload',join(import.meta.dir,'../../test/fixtures/forum-plan.ts'),
    join(import.meta.dir,'../../src/cli.ts'),'agent','checkout','--plan',plan,'--after',release,'--from',inboxBot,
    '--base',d.base,'--repo',d.second,'--output',d.output,'--version',combined];
  const env = { PATH:process.env.PATH, DISWARM_AGENT_TOKEN_FILE:join(d.dir,'fixture-token'),
    DISWARM_AGENT_FORUM_ID:forum, DISWARM_AGENT_BOT_ID:bob };
  const child = Bun.spawnSync(cmd,{ cwd:d.dir,env,timeout:30000 });
  assert.equal(child.exitCode,0,child.stderr.toString());
  const checkout = JSON.parse(child.stdout.toString());
  assert.equal(checkout.combined,combined);
  assert.equal(git(checkout.cwd,'rev-parse','HEAD').toString().trim(),combined);
  assert.equal(git(checkout.cwd,'status','--porcelain').length,0);
  for (const name of ['receipt.txt','copy.txt']) assert.equal(readFileSync(join(checkout.cwd,name),'utf8'),code+'\n');
  return { combined, patches:checkout.patches, clean:true, filesChecked:2 };
}

async function reported(d: Trial, source: string, code: string) {
  report(d,source,true);
  const result = report(d,source);
  const messages = d.posts.get(source)!.messages;
  assert.equal(messages.length,4);
  assert.equal(result.report,messages.at(-1)?.id);
  assert.equal(result.phase,'completed');
  assert.equal(result.approved,2);
  assert(messages.at(-1)?.content.includes('Patch 1') && messages.at(-1)?.content.includes('Patch 2'));
  await using ui = phone(d,{ bot:publisher, channelId:source, forumQuestionOwners:{ [inboxBot]:owner }, forumPlanPublishers:[inboxBot] });
  const outcome = await ui.interact('plan');
  assert(outcome.content.includes('Completed') && outcome.content.includes('2/2 done'));
  assert.equal(outcome.buttons.filter(b => b.label.startsWith('Open ')).length,3);
  if (!assembly) return undefined;
  assert(result.combined && messages.at(-1)?.content.includes(result.combined));
  assert(outcome.content.includes(result.combined) && outcome.content.includes('tests not run'));
  assert(outcome.buttons.find(b => b.label === 'View report')?.url?.endsWith('/' + source + '/' + result.report));
  return reproduce(d,result,code);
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

async function interrupted(d: Trial, post: string, command: 'work' | 'review', input: { actor: string; args: string[] }) {
  const prompts: string[] = [];
  const messages = d.posts.get(post)!.messages;
  const before = messages.length;
  const result = await forumCommand(await d.open(input.actor), [command, ...input.args, '--retry-format'], async (...args) => {
    prompts.push(args[1]);
    assert.equal(prompts[0], args[1]);
    assert.equal(messages.length, before + (command === 'work' ? 1 : 0));
    const answer = await nativeReply(...args);
    if (prompts.length === 2) return answer;
    if (args[0] === 'claude') {
      if (!afterPreface(answer.trim())) return 'I checked the provided text.\n\n' + answer;
      nativePrefaces++;
      return answer;
    }
    if (command === 'review') {
      const choice = answer.trim().split(/\r?\n/)[0];
      assert.equal(choice, 'APPROVE');
      return choice;
    }
    const opening = /\{\s*"files"\s*:\s*\[/.exec(answer);
    assert(opening);
    return opening[0];
  });
  assert.equal(prompts.length, 2);
  assert(result && typeof result === 'object' && 'formatRetried' in result && result.formatRetried);
  assert.equal(messages.length, before + (command === 'work' ? 2 : 1));
  return d.run(input.actor, 'show', post);
}

type Step = { post: string; path: string; related: string[]; budget?: { release: string; decisions: string[] } };

async function pair(d: Trial, item: Step, author: Harness, reviewer: Harness) {
  const { post, path, related } = item;
  const target = scoped ? ['--plan', related[0]!] : ['--post', post];
  const scope = ['--ready', ...target, '--from', inboxBot, '--base', d.base];
  if (scoped && !malformed) scope.push('--retry-format');
  const run = malformed ? interrupted : forumProcess;
  const work = await run(d, post, 'work', { actor: alice, related,
    args: [author, ...scope, '--path', path, '--reviewer', bob, '--request', 'work-' + post, ...d.repo] });
  assert(work.review && work.holder === alice && work.review.reviewer === bob);
  const refresh = scoped ? await reviewOnPhone(d,post,work.review.message) : undefined;
  const args = [reviewer, ...scope, '--by', alice, '--repo', d.second];
  const review = item.budget
    ? await checkpointReview(d,post,{ args, related, release:item.budget.release },item.budget.decisions)
    : await run(d, post, 'review', { actor:bob, related, args });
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
    const body = JSON.stringify([
      { key: 'copy', title: 'Copy', text: 'Set copy.txt to the exact contents of receipt.txt from the approved prerequisite.', for: alice, needs: ['write'] },
      { key: 'write', title: 'Write', text: 'Replace all of receipt.txt with the literal code ' + code + ' and one trailing newline.', for: alice }
    ]);
    const source = mobile ? await propose(d,body) : undefined;
    if (!mobile) writeFileSync(join(d.dir, 'plan.json'), body);
    publish(d, source, 5);
    const first = [...d.posts.values()].find(p => p.thread.name === 'Write')?.thread.id;
    assert(first);
    await assert.rejects(d.run(alice,'claim',first), /unavailable/);
    publish(d, source, 7);
    await assert.rejects(d.run(alice,'claim',first), /unavailable/);
    publish(d, source, 8);
    const receipt = publish(d, source);
    if (malformed) d.advance(Date.now() - d.now() + 1);
    const gate = receipt.plan; const copy = [...d.posts.values()].find(p => p.thread.name === 'Copy')?.thread.id;
    assert(copy);
    if (!source) assert.deepEqual(receipt.tasks.map((t: { id:string }) => t.id),[copy,first]);
    await assert.rejects(d.run(alice,'claim',copy), /unavailable/);
    const budget = checkpoint ? { release:receipt.release, decisions:[] } : undefined;
    if (source) assert.equal(report(d,source).phase,'ready');
    const parent = await pair(d, { post:first, path:'receipt.txt', related:scoped ? [gate, copy] : [gate], budget }, 'codex', 'claude');
    if (source) assert.equal(report(d,source).terminal,false);
    if (budget) d.posts.get(first)!.thread.thread_metadata.archived = true;
    const child = await pair(d, { post:copy, path:'copy.txt', related:[gate, first], budget }, 'claude', 'codex');
    const before = JSON.stringify([...d.posts.values()]);
    assert.deepEqual(publish(d, source), receipt);
    assert.equal(JSON.stringify([...d.posts.values()]),before);
    d.advance(Date.now() - d.now() + 1000);
    const aggregate = source && await reported(d,source,code);
    const checkout = await d.checkout(alice, await d.code(copy));
    assert.deepEqual(checkout.prerequisites.map(item => item.sha256), [parent, child]);
    if (assembly) {
      assert(aggregate);
      assert.equal(aggregate.combined,checkout.base);
      assert.deepEqual(aggregate.patches,checkout.prerequisites);
    }
    for (const name of ['receipt.txt', 'copy.txt']) assert.equal(readFileSync(join(checkout.cwd, name), 'utf8'), code + '\n');
    assert(!d.reads.has(neighbor) && d.posts.get(neighbor)?.messages.length === 1);
    console.log(JSON.stringify({ discord:'simulated', scope: scoped ? 'plan' : 'post', creatorProcesses:5,
      ...(controlled || mobile) && { operator:owner },
      ...mobile && { phonePublication:true, publicRequests:1, releaseLinks:1, outcomeReplies:1, verifiedDownloads:2, lostOutcomeReplies:1, earlyReports:0 },
      ...budget && { ...budget, reviewerProcesses:5, lostReviewReceipts:2, spentRestarts:3, archivedParent:true },
      ...malformed && { injectedPrefaces:2-nativePrefaces, nativePrefaces, truncatedNativeReplies:2, freshNativeReplies:4, duplicateControls:0 },
      ...scoped && { phoneReviews:2, phoneApprovals:2, phoneRestarts:2 }, interruptedWrites:[5,7,8], prematureClaimsDenied:3,
      parent:{ author:'codex', reviewer:'claude', sha256:parent }, child:{ author:'claude', reviewer:'codex', sha256:child },
      ...aggregate && { aggregate }, replayWrites:0, dependentMatched:true, unrelatedReads:0 }));
  } finally { d.cleanup(); }
}

await verify();
