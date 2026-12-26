import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ForumAgent } from '../src/forum-agent.js';
import { forumCommand } from '../src/forum-cli.js';
import type { Respond } from '../src/forum-native.js';
import { alice, bob, forum, inboxBot, other, owner } from './fixtures/forum.js';
import { git, reviewFixture } from './fixtures/forum-review.js';

const stop: Respond = async () => { throw new Error('Unexpected inference'); };
const patch = async () => JSON.stringify({ files: [{ path: 'receipt.txt', text: 'aqua\n' }] });
const approve = async () => 'APPROVE\nMatches the requested color.';
const claim = (base: string) => '!claim 30 in sample at ' + base + ' ' + 'c'.repeat(64);
const project = ['--project', 'sample'];
const idle = { receipts: [], reason: 'idle', used: 0 };

function team() {
  const d = reviewFixture();
  const task = (name = 'sample', by = owner) =>
    d.create('Phone', '!task <@' + alice + '> in ' + name + '\nWrite aqua into receipt.txt.', by);
  const nextCommit = () => {
    git(d.seed, '-c', 'user.name=Fixture', '-c', 'user.email=test@localhost', 'commit', '--allow-empty', '-qm', 'new tip');
    return git(d.seed, 'rev-parse', 'HEAD').toString().trim();
  };
  const scope = ['--ready', '--from', owner, '--base', d.base, '--limit', '1'];
  const author = ['work', 'codex', ...scope, '--request', 'shift', '--path', 'receipt.txt', '--reviewer', bob, ...d.repo];
  const reviewer = ['review', 'claude', ...scope, '--by', alice, '--repo', d.second];
  const work = async (respond: Respond, ...args: string[]) => forumCommand(await d.open(alice), [...author, ...args], respond);
  const review = async (respond: Respond, ...args: string[]) => forumCommand(await d.open(bob), [...reviewer, ...args], respond);
  return { ...d, nextCommit, task, author, reviewer, work, review, [Symbol.dispose]: d.cleanup };
}

test('a phone assignment binds the local project commit once and a fresh author and reviewer recover their limits', async () => {
  using d = team();
  const unrelated = d.task('sample', other); const neighbor = d.task('another'); const post = d.task();
  const messages = d.posts.get(post)!.messages;
  expect((await d.run(bob, 'show', post))).toMatchObject({ state: 'ready', project: 'sample', assignee: alice });
  expect(await d.work(stop)).toEqual(idle);
  await expect(d.run(alice, 'claim', post)).rejects.toThrow('unavailable');
  await expect(d.work(async () => { throw new Error('Interrupted'); }, ...project)).rejects.toThrow('Interrupted');
  const view = await d.run(alice, 'show', post);
  expect(view).toMatchObject({ state: 'claimed', commit: d.base, holder: alice, project: 'sample' });
  expect(messages[1]!.content).toContain('in sample at ' + d.base);
  expect(messages[1]!.message_reference?.message_id).toBe(post);
  expect(messages[1]!.content).not.toContain(d.seed);
  await expect(d.work(stop, '--project', 'another')).rejects.toThrow('already ran');
  await expect(d.work(stop)).rejects.toThrow('already ran');
  const result = await d.work(patch, ...project);
  expect(result).toMatchObject({ receipts: [{ post, claim: view.lease!.id, state: 'review' }], used: 1 });
  expect(await d.review(stop)).toMatchObject({ receipts: [], reason: 'idle' });
  expect(await d.review(stop, '--project', 'another')).toMatchObject({ receipts: [], reason: 'idle' });
  const args = [...project, '--post', post, '--after', post];
  expect(await d.review(approve, ...args)).toMatchObject({ receipts: [{ post, state: 'done' }] });
  expect(await d.work(stop, ...project)).toEqual({ ...idle, reason: 'limit', used: 1 });
  expect(await d.review(stop, ...args)).toMatchObject({ receipts: [], reason: 'limit', used: 1 });
  expect(messages).toHaveLength(4);
  for (const id of [unrelated, neighbor]) expect(d.posts.get(id)!.messages).toHaveLength(1);
});

test('a named project matches only its own tasks and keeps the established commit on rejection', async () => {
  using d = team();
  const ordinary = d.create('Manual', '!task');
  const exact = d.create('Existing', '!task at ' + d.base);
  const open = d.create('Shared', '!task in sample\nUpdate receipt.txt');
  const post = d.task();
  expect(await d.work(patch, ...project)).toMatchObject({ receipts: [{ post }] });
  expect(await d.review(async () => 'CHANGES\nAdd a newline.', ...project)).toMatchObject({ receipts: [{ state: 'ready' }] });
  const newer = d.nextCommit();
  d.author[d.author.indexOf(d.base)] = newer;
  d.author[d.author.indexOf('shift')] = 'new-shift';
  expect(await d.work(stop, ...project, '--post', post)).toEqual(idle);
  expect(await d.run(alice, 'show', post)).toMatchObject({ state: 'ready', commit: d.base });
  d.author[d.author.indexOf(newer)] = d.base;
  expect(await d.work(patch, ...project)).toMatchObject({ receipts: [{ post, state: 'review' }] });
  for (const id of [ordinary, exact, open]) expect(d.posts.get(id)!.messages).toHaveLength(1);
});

test('a dependent waits for review and cannot pin a different base through a non-code prerequisite', async () => {
  using d = team();
  const parent = d.task();
  const gate = d.create('Gate', '!task after <#' + parent + '>');
  const child = d.create('Next', '!task in sample after <#' + gate + '>\nNow use teal.');
  expect(await d.work(stop, ...project, '--post', child)).toEqual(idle);
  await d.work(patch, ...project);
  await d.review(approve, ...project);
  d.send(gate, owner, '!claim');
  d.send(gate, owner, '!done Verified');
  const newer = d.nextCommit();
  d.author[d.author.indexOf(d.base)] = newer;
  d.author[d.author.indexOf('shift')] = 'dependent';
  expect(await d.work(stop, ...project)).toEqual(idle);
  expect(d.posts.get(child)!.messages).toHaveLength(1);
  d.author[d.author.indexOf(newer)] = d.base;
  const result = await d.work(async (_, prompt) => {
    expect(JSON.parse(prompt.split('\n').at(-1)!).files).toEqual([{ path: 'receipt.txt', text: 'aqua\n' }]);
    return JSON.stringify({ files: [{ path: 'receipt.txt', text: 'teal\n' }] });
  }, ...project);
  expect(result).toMatchObject({ receipts: [{ post: child }] });
  await d.review(approve, ...project);
  const downstream = await d.code(child);
  const built = await d.checkout(bob, downstream);
  expect(built.prerequisites.map(p => p.task)).toEqual([parent, child]);
  expect(readFileSync(join(built.cwd, 'receipt.txt'), 'utf8')).toBe('teal\n');
});

test('a reviewer can start before project pickup and holds its own scope across restarts', async () => {
  using d = team();
  const post = d.task();
  const args = [...project, '--post', post, '--after', post];
  expect(await d.review(stop, ...args)).toMatchObject({ reason: 'idle', used: 0 });
  await d.work(patch, ...project);
  await expect(d.review(stop, '--project', 'neighbor', '--post', post, '--after', post)).rejects.toThrow('unavailable');
  expect(await d.review(approve, ...args)).toMatchObject({ used: 1, receipts: [{ post, state: 'done' }] });
});

test('a bad project name, ambiguous origin or missing local commit cannot consume a lease', async () => {
  using d = team();
  const post = d.task();
  for (const name of ['.', 'a/../b', 'origin/main', 'UPPER', 'bad name', 'a'.repeat(49)]) {
    await expect(d.work(stop, '--project', name)).rejects.toThrow('project');
    await expect(d.run(alice, 'create', 'Bad', 'Brief', '--project', name)).rejects.toThrow('project');
  }
  await expect(d.run(alice, 'create', 'Bad', 'Ambiguous', ...project, '--base', d.base)).rejects.toThrow('project');
  d.author[d.author.indexOf(d.base)] = 'a'.repeat(40);
  await expect(d.work(stop, ...project)).rejects.toThrow('local repository');
  await expect(d.run(alice, 'claim', '--ready', '--from', owner)).rejects.toThrow('No ready');
  expect(d.posts.get(post)!.messages).toHaveLength(1);
  const created = await d.run(alice, 'create', 'Project', 'Brief', ...project, '--for', bob, '--needs', post);
  expect(created).toMatchObject({ state: 'waiting', project: 'sample', assignee: bob, needs: [post] });
  expect(created.messages[0]!.text).toBe('!task <@' + bob + '> in sample after <#' + post + '>\nBrief');
});

test('competing machines propose different commits, only the winning claim can start work', async () => {
  using d = team();
  const post = d.create('Shared', '!task in sample\nSet receipt.txt to aqua.');
  const barrier = Promise.withResolvers<void>();
  const newer = d.nextCommit();
  const calls: string[] = [];
  let sent = 0;
  const start = async (actor: string, base: string, repo: string) => {
    const api = d.api(actor); const send = api.post;
    api.post = async (route, options) => {
      if (++sent === 2) barrier.resolve();
      await barrier.promise;
      return send(route, options);
    };
    const agent = await ForumAgent.connect(api, forum, d.now);
    return forumCommand(agent, ['work', 'codex', '--ready', '--request', 'race', '--from', owner, ...project, '--base', base,
      '--repo', repo, '--limit', '1', '--path', 'receipt.txt', '--reviewer', inboxBot], async () => {
      calls.push(actor);
      return patch();
    });
  };
  const results = await Promise.all([start(alice, d.base, d.second), start(bob, newer, d.seed)]);
  expect(results).toContainEqual(idle);
  const [, first, second, submission] = d.posts.get(post)!.messages;
  expect(first!.message_reference?.message_id).toBe(post);
  expect(second!.message_reference?.message_id).toBe(post);
  expect(submission!.message_reference?.message_id).toBe(first!.id);
  const winner = first!.author.id;
  expect(calls).toEqual([winner]);
  expect(await d.run(inboxBot, 'show', post)).toMatchObject({ state: 'review', holder: winner, commit: winner === alice ? d.base : newer });
});

test('only a valid bot claim pins a project and that pin survives expiry and reassignment', async () => {
  using d = team();
  const post = d.create('Shared', '!task in sample via <@' + inboxBot + '>\nSet receipt.txt to aqua.');
  const ref = { message_reference: { message_id: post } };
  const newer = d.nextCommit();
  d.send(post, owner, claim(newer), ref);
  d.send(post, bob, claim(newer), { ...ref, webhook_id: other });
  d.send(post, bob, claim(newer), { ...ref, edited_timestamp: new Date().toISOString() });
  d.send(post, bob, claim(newer));
  d.send(post, bob, claim(newer).replace('sample', 'different'), ref);
  const ready = await d.run(alice, 'show', post);
  expect(ready).toMatchObject({ state: 'ready', revision: post, inboxBot });
  await expect(d.work(async () => { throw new Error('Interrupted'); }, ...project, '--lease-seconds', '30')).rejects.toThrow('Interrupted');
  const { revision } = await d.run(alice, 'show', post);
  const resume = ['work', 'codex', post, '--claim', revision, '--from', owner, '--base', d.base, '--path', 'receipt.txt', '--reviewer', bob, ...d.repo];
  await expect(forumCommand(await d.open(alice), resume, stop)).rejects.toThrow('scope');
  await expect(d.run(alice, 'done', post, 'Skip review', '--claim', revision)).rejects.toThrow('unavailable');
  d.advance(30001);
  d.send(post, owner, '!assign <@' + bob + '>');
  const assigned = await d.run(bob, 'show', post);
  expect(assigned).toMatchObject({ state: 'ready', assignee: bob, commit: d.base });
  d.send(post, bob, claim(newer), { message_reference: { message_id: assigned.revision } });
  expect(await d.run(bob, 'show', post)).toMatchObject({ state: 'ready', revision: assigned.revision, commit: d.base });
  d.author[d.author.indexOf(bob)] = alice;
  expect(await forumCommand(await d.open(bob), [...d.author, ...project], patch)).toMatchObject({ receipts: [{ post, state: 'review' }] });
});
