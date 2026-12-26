import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha256Hex } from '../../src/digest.js';
import { alice, bob, forum, publisher, type Result } from '../../test/fixtures/forum.js';
import type { reviewFixture } from '../../test/fixtures/forum-review.js';
import { workerProcess } from './forum-cutover.js';

type Fixture = ReturnType<typeof reviewFixture>;

export function receiptGoal(word:string) {
  return 'One code task. Replace receipt.txt with exactly ' + word + ' followed by one LF.';
}

export function receiptProgress(d:Fixture, proposal:string) {
  const posts = [...d.posts.values()].filter(p => p.thread.id === proposal || p.thread.owner_id === publisher);
  return JSON.stringify(posts.map(({ thread, messages }) => ({
    post:thread.id, events:messages.map(m => m.content.split(/\s/,1)[0]), last:messages.at(-1)?.content.slice(0,512)
  })));
}

function prepare(d: Fixture, post: string, extra: object) {
  const token = join(d.dir, 'fixture-token');
  const remote = join(d.dir, 'discord.json');
  const neighbors = [...d.posts.values()].map(p => p.thread).filter(t => t.id !== post);
  const files = Object.fromEntries([...d.files].map(([id, bytes]) => [id, bytes.toString('base64')]));
  const current = d.posts.get(post);
  assert(current);
  writeFileSync(token, 'fixture-worker', { mode: 0o600 });
  writeFileSync(remote, JSON.stringify({ ...current, bot: alice, neighbors, files, confirm: true, ...extra }));
}

function invocation(d: Fixture, args: string[], actor?: string) {
  const preload = join(import.meta.dir, '../../test/fixtures/forum-restart.ts');
  const cli = join(import.meta.dir, '../../src/cli.ts');
  const env = { ...process.env, DISWARM_AGENT_FORUM_ID: forum, DISWARM_AGENT_TOKEN_FILE: join(d.dir, 'fixture-token'),
    FORUM_FIXTURE_ACTOR: actor ?? (args[0] === 'review' || args[0] === 'file' ? bob : alice) };
  return { cmd: [process.execPath, '--preload', preload, cli, 'agent', ...args], cwd: d.dir, env, timeout: 140000 };
}

function invoke(d: Fixture, post: string, args: string[], extra: object = {}) {
  prepare(d, post, extra);
  return Bun.spawnSync(invocation(d, args));
}

function restore(d: Fixture, post: string, added: number) {
  const current = d.posts.get(post);
  assert(current);
  const remote = join(d.dir, 'discord.json');
  const { messages, thread, files: attachments } = JSON.parse(readFileSync(remote, 'utf8'));
  const controls = messages.slice(current.messages.length).map((m: { content: string }) => m.content.split(/\s+/, 1)[0]);
  assert.equal(messages.length, current.messages.length + added, 'Expected ' + added + ' new messages, received ' + JSON.stringify(controls));
  for (const [id, bytes] of Object.entries(attachments)) {
    assert(typeof bytes === 'string');
    d.files.set(id, Buffer.from(bytes, 'base64'));
  }
  d.posts.set(post, { messages, thread });
  d.advance(1);
}

export function simulatedWorker(d: Fixture, neighbor: string, selected: () => string | undefined) {
  const preload = join(import.meta.dir, '../../test/fixtures/forum-restart.ts');
  const invokeWorker = workerProcess(d.dir, { forum, bot: alice, file: join(d.dir, 'fixture-token'), preload });
  let started = false;
  return async (args: string[]) => {
    const post = selected();
    prepare(d, post ?? neighbor, { scope: post ? 'post' : 'identity' });
    const result = await invokeWorker(args);
    if (post) {
      restore(d, post, started ? 0 : 2);
      started = true;
    }
    return result;
  };
}

async function run(d: Fixture, args: string[], expected = 0, actor?: string) {
  const child = Bun.spawn({ ...invocation(d, args, actor), stdout: 'pipe', stderr: 'pipe' });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  assert.equal(code, expected, stderr);
  if (expected) {
    assert.equal(stdout, '');
    return null;
  }
  return JSON.parse(stdout);
}

export async function recoverDraft(d: Fixture, post: string, actor: string, args: string[]) {
  prepare(d, post, { scope:'proposal', confirm:false });
  await run(d,args,77,actor);
  assert.deepEqual(await run(d,args,0,actor),{ published:false });
  restore(d, post, 1);
  const message = d.posts.get(post)!.messages.at(-1)!;
  assert.equal(message.author.id,actor);
  assert(message.content.startsWith('**Plan draft**'),message.content);
  return message.id;
}

export async function recoverCreation(d: Fixture, creator: string, args: string[]) {
  const post = d.create(args[1]!, '', creator);
  d.posts.get(post)!.messages.length = 0;
  prepare(d, post, { creating: true, confirm: false });
  await run(d, args, 77, creator);
  const draft = JSON.parse(readFileSync(join(d.dir, 'discord.json'), 'utf8'));
  assert.equal(draft.messages.length, 1);
  assert(draft.messages[0].content.startsWith('-# Task request'));
  await run(d, args, 77, creator);
  const result = await run(d, args, 0, creator);
  assert.equal(result.id, post);
  assert.equal(result.state, 'ready');
  assert.equal(result.adoption.message, result.messages[1].id);
  restore(d, post, 2);
  return post;
}

async function restartReviewer(d: Fixture, args: string[]) {
  await run(d, args, 77);
  const review = await run(d, args);
  const replay = await run(d, args);
  return { review, replay };
}

export async function pair(d: Fixture, post: string, author: string[], reviewer: string[]) {
  prepare(d, post, { loseHandoffResponses: true, scope: 'post' });
  const [work, review] = await Promise.allSettled([run(d, ['work', ...author]), restartReviewer(d, ['review', ...reviewer])]);
  if (work.status === 'rejected') throw work.reason;
  if (review.status === 'rejected') throw review.reason;
  restore(d, post, 4);
  return { work: work.value, ...review.value };
}

export async function joinProcess(d:Fixture, post:string, related:string[], input:{ actor:string; args:string[]; writes:number }) {
  const scope = input.args[0]==='check-plan' || input.args.includes('--plan-chat') ? 'proposal' : 'post';
  prepare(d,post,{ scope, related:relatedPosts(d,related) });
  const result = await run(d,input.args,0,input.actor);
  restore(d,post,input.writes);
  return result;
}

export async function forumProcess(d: Fixture, post: string, command: 'review' | 'work', input: string[] | { actor: string; args: string[]; related?: string[] }) {
  const { actor, args, related } = Array.isArray(input) ? { actor: undefined, args: input } : input;
  prepare(d, post, args.includes('--post') || args.includes('--plan') ? { scope: 'post', related: relatedPosts(d, related ?? []) } : {});
  const result = Bun.spawnSync(invocation(d, [command, ...args], actor));
  assert.equal(result.exitCode, 0, result.stderr.toString());
  restore(d, post, command === 'work' ? 2 : 1);
  const saved = await d.run(alice, 'show', post);
  assert.equal(JSON.parse(result.stdout.toString()).revision, saved.revision);
  return saved;
}

export async function checkpointReview(d: Fixture, post: string, input: { args: string[]; related: string[]; release: string }, decisions: string[]) {
  const args = ['review', ...input.args, '--after', input.release, '--limit'];
  prepare(d, post, { scope:'post', related:relatedPosts(d, input.related), confirm:false });
  const spent = () => ({ reason:'limit', receipts:[], decisions, used:decisions.length });
  if (decisions.length) {
    assert.deepEqual(await run(d,[...args,String(decisions.length)]),spent());
    restore(d,post,0);
  }
  const next = [...args,String(decisions.length + 1)];
  await run(d,next,77);
  restore(d,post,1);
  const saved = await d.run(alice,'show',post);
  assert.equal(saved.state,'done');
  decisions.push(saved.revision);
  assert.deepEqual(await run(d,next),spent());
  restore(d,post,0);
  return saved;
}

function recoverWrite(d: Fixture, post: string, args: string[], report: string) {
  const count = d.files.size;
  const interrupted = invoke(d, post, args, { scope: args[0] === 'answer' ? 'post' : 'upload', confirm: false });
  assert.equal(interrupted.exitCode, 77, interrupted.stderr.toString());
  assert.equal(interrupted.stdout.length, 0);
  const retry = Bun.spawnSync(invocation(d, args));
  assert.equal(retry.exitCode, 0, retry.stderr.toString());
  const receipt = JSON.parse(retry.stdout.toString());
  restore(d, post, 1);
  const posted = d.posts.get(post)?.messages.at(-1);
  assert(posted && posted.author.id === alice && posted.id === receipt.id);
  assert.equal(d.files.size, count + 1);
  assert.equal(receipt.sha256, sha256Hex(report));
  return posted;
}

export function recoverUpload(d: Fixture, post: string, report: string) {
  const path = join(d.dir, 'checks.txt');
  writeFileSync(path, report);
  const args = ['post', post, 'Boundary checks', '--file', path, '--request', 'boundary-results'];
  const posted = recoverWrite(d, post, args, report);
  return recoverFile(d, post, posted.id, sha256Hex(report));
}

export function recoverAnswer(d: Fixture, post: string, report: string) {
  const reply = recoverWrite(d, post, ['answer', post, post, report], report);
  assert.equal(reply.message_reference?.message_id, post);
  assert.equal(d.files.get(reply.attachments[0]!.id)?.toString(), report);
  const preload = join(import.meta.dir, '../../test/fixtures/forum-restart.ts');
  const invokeWorker = workerProcess(d.dir, { forum, bot: alice, file: join(d.dir, 'fixture-token'), preload });
  const listen = async (harness: string, owner: string, added: number) => {
    prepare(d, post, { scope: 'post' });
    const result = await invokeWorker(['listen', harness, '--post', post, '--from', owner, '--limit', '1']);
    restore(d, post, added);
    return result;
  };
  return { reply, listen };
}

export function recoverFile(d: Fixture, post: string, message: string, hash: string) {
  const file = d.posts.get(post)?.messages.find(m => m.id === message)?.attachments[0];
  assert(file);
  const output = join(d.output, 'reviewed.patch');
  const args = ['file', post, message, file.id, '--output', output, '--sha256', hash];
  const before = readdirSync(d.output);
  const denied = invoke(d, post, args, { fileMessage: message, loseHistoryOnDownload: true });
  assert.equal(denied.exitCode, 1);
  assert.match(denied.stderr.toString(), /Unknown message/);
  assert.equal(denied.stdout.length, 0);
  assert.deepEqual(readdirSync(d.output), before);
  const fresh = invoke(d, post, args, { fileMessage: message });
  assert.equal(fresh.exitCode, 0, fresh.stderr.toString());
  assert.deepEqual(JSON.parse(fresh.stdout.toString()), { path: output, sha256: hash, bytes: file.size });
  assert.equal(sha256Hex(readFileSync(output)), hash);
  return { withheldOnHistoryLoss: true, retrySha256: hash, bytes: file.size };
}

function relatedPosts(d: Fixture, posts: string[]) {
  return posts.map(id => {
    const post = d.posts.get(id);
    assert(post);
    return post;
  });
}

export function dependentCheckout(d: Fixture, post: string, child: string, parents: string[] = []): Result<'checkout'> {
  const related = relatedPosts(d, [child, ...parents]);
  const args = ['checkout', child, '--output', d.output, ...d.repo];
  const before = readdirSync(d.output);
  const denied = invoke(d, post, args, { related, loseHistoryOnDownload: true });
  assert.equal(denied.exitCode, 1);
  assert.match(denied.stderr.toString(), /evidence changed/);
  assert.equal(denied.stdout.length, 0);
  assert.deepEqual(readdirSync(d.output), before);
  const fresh = invoke(d, post, args, { related });
  assert.equal(fresh.exitCode, 0, fresh.stderr.toString());
  return JSON.parse(fresh.stdout.toString());
}

export async function restartBrief(d: Fixture & { post: string; gate?: string; instruction?: string }, author: string[], reviewer: string[]) {
  const { post, gate } = d;
  const work = ['work', ...author]; const review = ['review', ...reviewer];
  const reset = (confirm = true) => prepare(d, post, { scope: 'post', related: relatedPosts(d, gate ? [gate] : []), confirm });
  reset(false);
  await run(d, work, 77);
  restore(d, post, 1);
  const claim = d.posts.get(post)!.messages.at(-1)!;
  assert(claim.content.startsWith('!claim ') && claim.author.id === alice);
  reset();
  const result = await run(d, work);
  restore(d, post, 1);
  const submission = d.posts.get(post)!.messages.at(-1)!;
  assert(submission.content.startsWith('!submit ') && submission.content.includes('Brief SHA-256'));
  assert.deepEqual(result, { reason: 'limit', used: 1, receipts: [{ post, claim: claim.id, turn: 1, revision: submission.id, state: 'review' }] });
  if (d.instruction) {
    const messages = structuredClone(d.posts.get(post)!.messages);
    const note = messages.find(m => m.id === d.instruction);
    assert(note && !submission.content.includes(note.content));
    note.content = 'Replace the receipt with a different code.';
    note.edited_timestamp = new Date().toISOString();
    const denied = invoke(d, post, review, { scope:'post', messages });
    assert.equal(denied.exitCode, 1);
    assert.match(denied.stderr.toString(), /guidance differs/);
    assert.equal(denied.stdout.length, 0);
    assert.deepEqual(JSON.parse(readFileSync(join(d.dir,'discord.json'),'utf8')).messages, messages);
  }
  reset(false);
  await run(d, review, 77);
  restore(d, post, 1);
  const decision = d.posts.get(post)!.messages.at(-1)!;
  assert(decision.author.id === bob && decision.content.startsWith('!accept '), 'Reviewer did not accept the result');
  reset();
  const spent = { used: 1, reason: 'limit', receipts: [] };
  assert.deepEqual(await run(d, review), { ...spent, decisions: [decision.id] });
  assert.deepEqual(await run(d, work), spent);
  restore(d, post, 0);
  return submission.id;
}

export async function restartNotes(d: Fixture, post: string, opening: string) {
  const body = 'Scratch draft. Write outdated instead of the verification code.\n';
  const path = join(d.dir, 'working.md');
  writeFileSync(path, body);
  const start = d.send(post, d.posts.get(post)!.thread.owner_id, '!notes\nInitial draft', { message_reference: { message_id: opening } });
  const args = ['notes', post, '--version', start.id, '--file', path];
  prepare(d, post, { scope: 'post', confirm: false });
  await run(d, args, 77, alice);
  restore(d, post, 1);
  const sent = d.posts.get(post)!.messages.at(-1)!;
  assert.equal(sent.message_reference?.message_id, start.id);
  prepare(d, post, { scope: 'post' });
  const receipt = await run(d, args, 0, alice);
  assert.equal(receipt.version, sent.id);
  assert.equal(receipt.body, body);
  assert.equal(receipt.digest, sha256Hex(body));
  assert.deepEqual(await run(d, ['notes', post], 0, bob), receipt);
  const { versions } = await run(d, ['notes', post, '--history'], 0, bob);
  assert.deepEqual(versions.map((v: {version:string}) => v.version), [sent.id, start.id]);
  restore(d, post, 0);
  return sent.id;
}
