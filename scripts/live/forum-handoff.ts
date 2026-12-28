import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha256Hex } from '../../src/digest.js';
import type { ForumAgent } from '../../src/forum-agent.js';
import { forumCommand } from '../../src/forum-cli.js';
import type { Harness, Respond } from '../../src/forum-native.js';
import { alice, bob } from '../../test/fixtures/forum.js';
import { git, reviewFixture } from '../../test/fixtures/forum-review.js';
import { verifyWorker, type Caller } from './forum-cutover.js';
import { simulatedWorker } from './forum-process.js';

type Options = {
  dir: string; worker: string; harness: Harness; run: Caller; created: (id: string) => void; respond?: Respond;
};
type View = Awaited<ReturnType<ForumAgent['inspect']>>;

function repositories(dir: string) {
  const seed = join(dir, 'pilot-seed'); const author = join(dir, 'pilot-author'); const reviewer = join(dir, 'pilot-reviewer');
  mkdirSync(seed);
  git(seed, 'init', '--quiet', '--template=');
  writeFileSync(join(seed, 'receipt.txt'), 'pending\n');
  git(seed, 'add', 'receipt.txt');
  git(seed, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '-qm', 'Seed');
  const base = git(seed, 'rev-parse', 'HEAD').toString().trim();
  for (const repo of [author, reviewer]) git(dir, 'clone', '-q', '--no-local', '--', seed, repo);
  return { seed, author, reviewer, base };
}

function transcript(view: View, worker: string, reviewer: string, done: boolean) {
  const { messages } = view;
  assert.equal(messages.length, done ? 4 : 3, 'Unexpected handoff transcript length');
  const actors = [reviewer, worker, worker, reviewer];
  for (const [i, message] of messages.entries()) {
    assert(message.bot && message.applied && !message.edited && message.author === actors[i], 'Unexpected task actor or control');
    assert.equal(message.replyTo, messages[i - 1]?.id, 'Task control references the wrong step');
  }
  const [starter, claim, submission, verdict] = messages;
  assert(starter?.id === view.id && claim && submission, 'Missing task, claim or submission');
  assert(claim.text.startsWith('!claim ') && submission.text.startsWith('!submit '));
  const file = submission.files[0];
  assert(file && file.name === 'candidate.patch' && file.size > 0 && submission.files.length === 1);
  if (done) assert(verdict?.text.startsWith('!accept '));
  return { claim: claim.id, submission: submission.id, file, verdict: verdict?.id };
}

export async function handoffTrial(agent: ForumAgent, options: Options) {
  const { dir, harness, run, worker } = options;
  const { me, guild, forum } = agent;
  await verifyWorker({ actor: me, guild, forum }, worker, run);
  const { seed, author, reviewer, base } = repositories(dir);
  const brief = 'Replace pending in receipt.txt with exactly aqua in lowercase and one trailing newline. Change nothing else.';
  const start = await agent.create('Scripted handoff · receipt.txt', brief, { for: worker, base });
  const post = start.id;
  options.created(post);
  assert(start.owner === me && start.assignee === worker && start.commit === base && start.state === 'ready');
  const scope = ['--ready', '--post', post, '--from', me, '--base', base, '--limit', '1'];
  const work = ['work', harness, ...scope, '--request', post, '--reviewer', me, '--path', 'receipt.txt', '--repo', author];
  const submitted = await run(work);
  const pending = await agent.inspect(post);
  const { claim, submission, file } = transcript(pending, worker, me, false);
  const candidate = pending.review;
  assert(candidate?.message === submission && candidate.reviewer === me && candidate.base === base);
  assert.deepEqual(submitted, { reason: 'limit', used: 1, receipts: [{ post, claim, turn: 1, revision: submission, state: 'review' }] });
  const patch = join(dir, 'pilot.patch');
  const saved = await forumCommand(agent, ['file', post, submission, file.id, '--output', patch, '--sha256', candidate.hash]);
  const hash = sha256Hex(readFileSync(patch));
  assert.equal(hash, candidate.hash);
  assert.deepEqual(saved, { path: patch, bytes: file.size, sha256: hash });
  git(seed, 'apply', '--index', '--', patch);
  assert.equal(git(seed, 'diff', '--cached', '--name-status').toString(), 'M\treceipt.txt\n');
  assert.match(git(seed, 'ls-files', '--stage', 'receipt.txt').toString(), /^100644 /);
  assert.equal(readFileSync(join(seed, 'receipt.txt'), 'utf8'), 'aqua\n');
  const judge = harness === 'claude' ? 'codex' : 'claude';
  const review = ['review', judge, ...scope, '--after', post, '--by', worker, '--repo', reviewer];
  const decision = await forumCommand(agent, review, options.respond);
  const outcome = await agent.inspect(post);
  const final = transcript(outcome, worker, me, true);
  assert(final.verdict && final.verdict === outcome.revision && outcome.state === 'done');
  assert.deepEqual(final, { claim, submission, file, verdict: final.verdict });
  assert.deepEqual(outcome.approved, { message: submission, hash, base, reviewer: me });
  const spent = { used: 1, decisions: [final.verdict], reason: 'limit' };
  assert.deepEqual(decision, { ...spent, receipts: [{ post, review: submission, state: 'done', revision: final.verdict }] });
  assert.deepEqual(await run(work), { used: 1, reason: 'limit', receipts: [] });
  assert.deepEqual(await forumCommand(agent, review, options.respond), { ...spent, receipts: [] });
  assert.deepEqual((await agent.inspect(post)).messages, outcome.messages);
  return { post, worker, reviewer: me, authorHarness: harness, reviewHarness: judge, base, claim, submission, attachment: file.id,
    bytes: file.size, sha256: hash, verdict: final.verdict, state: outcome.state, replayWrites: 0 };
}

async function rehearse(harness: Harness) {
  const d = reviewFixture();
  try {
    const neighbor = d.create('Unrelated', '!task <@' + alice + '>', bob);
    let selected: string | undefined;
    const run = simulatedWorker(d, neighbor, () => selected);
    const result = await handoffTrial(await d.open(bob), { dir: d.dir, worker: alice, harness, run,
      created: post => { selected = post; } });
    assert.deepEqual(d.reads, new Set([result.post]));
    assert.equal(d.posts.get(neighbor)?.messages.length, 1);
    assert.equal(d.files.size, 1);
    console.log(JSON.stringify({ ...result, discord: 'simulated', unrelatedReads: 0 }));
  } finally { d.cleanup(); }
}

if (import.meta.main) {
  await rehearse('codex');
  await rehearse('claude');
}
