import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Routes } from 'discord.js';
import { ForumAgent } from '../src/forum-agent.js';
import { forumCommand } from '../src/forum-cli.js';
import type { Respond } from '../src/forum-native.js';
import { alice, bob, forum, guild, other, owner } from './fixtures/forum.js';
import { reviewFixture } from './fixtures/forum-review.js';

const patch = (color: string) => JSON.stringify({ files: [{ path: 'receipt.txt', text: color + '\n' }] });
const blocked = JSON.stringify({ question: 'What color?' });
const stop: Respond = async () => { throw new Error('Unexpected turn'); };

function team() {
  const d = reviewFixture();
  const args = ['--ready', '--from', owner, '--base', d.base];
  const work = ['work', 'codex', ...args, '--request', 'shift-1', '--path', 'receipt.txt', '--reviewer', bob, ...d.repo];
  const review = ['review', 'claude', ...args, '--by', alice, '--repo', d.second];
  const task = (creator = owner, assignee = '') => d.create('Receipt', '!task' + (assignee ? ' <@' + assignee + '>' : '') +
    ' at ' + d.base + '\nUpdate receipt.txt', creator);
  const actor = async (id: string, onPoll: () => void | Promise<void>) => {
    const api = d.api(id); const get = api.get;
    api.get = async (path, options) => {
      if (path === Routes.guildActiveThreads(guild) || path === Routes.channelThreads(forum, 'public')) throw new Error('Unexpected forum enumeration');
      return get(path, options);
    };
    const agent = await ForumAgent.connect(api, forum, d.now); const read = agent.threads.bind(agent);
    agent.threads = async (archived, post) => {
      await onPoll();
      return read(archived, post);
    };
    return agent;
  };
  return { ...d, actor, work, review, task, [Symbol.dispose]: d.cleanup };
}

test('a running author handles a phone clarification and a rejection, then a fresh host sees the spent limit', async () => {
  using d = team();
  const unrelated = d.task(owner, alice);
  const post = d.task(); const messages = d.posts.get(post)!.messages;
  const worker = await d.actor(alice, async () => {
    const last = messages.at(-1)!;
    if (last.content.startsWith('!block')) d.send(post, owner, '!clarify Aqua', { message_reference: { message_id: last.id } });
    if (last.content.startsWith('!submit')) await d.run(bob, 'reject', post, last.id, 'Lowercase only');
  });
  const args = [...d.work, '--post', post, '--limit', '3'];
  const prompts: string[] = [];
  const result = await forumCommand(worker, args, async (_, prompt) => {
    prompts.push(prompt);
    if (prompts.length === 1) return blocked;
    return patch(prompts.length === 2 ? 'Aqua' : 'aqua');
  });
  expect(result).toMatchObject({ used: 3, reason: 'limit', receipts: [
    { post, turn: 1, state: 'blocked' }, { post, turn: 2, state: 'review' }, { post, turn: 3, state: 'review' }
  ] });
  expect(prompts[1]).toContain('!clarify Aqua');
  expect(prompts[2]).toContain('Lowercase only');
  const claims = messages.filter(m => m.content.startsWith('!claim'));
  expect(new Set(claims.map(m => m.content)).size).toBe(3);
  expect(messages.some(m => m.content.includes('shift-1'))).toBe(false);
  expect(await forumCommand(await d.open(alice), args, stop)).toEqual({ used: 3, receipts: [], reason: 'limit' });
  expect(d.reads.has(unrelated)).toBe(false);
  const accepted = await d.accept(post, messages.at(-1)!.id);
  const checkout = await d.checkout(alice, await d.code(post));
  expect(checkout.prerequisites[0]?.sha256).toBe(accepted.approved?.hash);
  expect(readFileSync(join(checkout.cwd, 'receipt.txt'), 'utf8')).toBe('aqua\n');
}, 20000);

test('only ready mode accepts a post filter and a bounded turn count', async () => {
  using d = team();
  const post = d.task(); const worker = await d.open(alice);
  for (const args of [d.work, d.review]) {
    for (const bad of [['--limit', '0'], ['--limit', '101'], ['--limit', '1.5'], ['--post', 'missing']])
      {await expect(forumCommand(worker, [...args, ...bad], stop)).rejects.toThrow(/diswarm|Discord ID/);}
  }
  for (const extra of [['--post', post], ['--limit', '2']]) {
    await expect(forumCommand(worker, ['review', 'claude', post, post, ...extra], stop)).rejects.toThrow('diswarm');
    await expect(forumCommand(worker, ['work', 'codex', post, '--claim', post, '--from', owner, '--reviewer', bob,
      '--base', d.base, '--path', 'receipt.txt', ...extra], stop)).rejects.toThrow('diswarm');
  }
  expect(d.reads.size).toBe(0);
});

test('review recovery requires a bounded single post and an applied control from the trusted task', async () => {
  using d = team();
  const post = d.task(); const stranger = d.task(other); const neighbor = d.task();
  const worker = await d.actor(bob, () => {});
  const selected = ['--post', post, '--limit', '1'];
  for (const args of [
    [...d.review, '--post', post], [...d.review, '--limit', '1'], ['review', 'claude', post, post],
    [...d.work, ...selected]
  ]) await expect(forumCommand(worker, [...args, '--after', post], stop)).rejects.toThrow('diswarm');
  await expect(forumCommand(worker, [...d.review, ...selected, '--after', 'bad'], stop)).rejects.toThrow('Discord ID');
  const run = (id: string, after: string) => forumCommand(worker, [...d.review, '--post', id, '--limit', '1', '--after', after], stop);
  await expect(run(stranger, stranger)).rejects.toThrow('unavailable');
  expect(d.reads.size).toBe(0);
  const note = d.send(post, owner, 'Begin here');
  const stale = d.send(post, bob, '!ask Stale question', { message_reference: { message_id: post } });
  for (const id of [neighbor, note.id, stale.id]) await expect(run(post, id)).rejects.toThrow('applied task control');
  expect(await run(post, post)).toEqual({ used: 0, decisions: [], reason: 'idle', receipts: [] });
  expect([...d.reads]).toEqual([post]);
  d.beforeRead.set(post, () => { throw Object.assign(new Error('Denied'), { status: 403 }); });
  await expect(run(post, post)).rejects.toThrow('unavailable');
});

test('a fresh reviewer counts accepted questions, rejections and approvals even after a lost receipt', async () => {
  using d = team();
  const post = d.task(); const messages = d.posts.get(post)!.messages;
  const author = await d.open(alice);
  const work = [...d.work, '--post', post, '--limit', '2'];
  await forumCommand(author, work, async () => patch('blue'));
  const initial = messages.at(-1)!.id;
  const args = (limit: number, after = post) => [...d.review, '--post', post, '--limit', String(limit), '--after', after];
  const review = async (limit: number, respond = stop, after = post) =>
    forumCommand(await d.open(bob), args(limit, after), respond);
  const api = d.api(bob); const send = api.post;
  api.post = async (path, options) => {
    await send(path, options);
    d.beforeRead.set(post, () => { throw new Error('Offline before confirmation'); });
    throw new Error('Lost reply');
  };
  const offline = await ForumAgent.connect(api, forum, d.now);
  await expect(forumCommand(offline, args(1), async () => 'QUESTION\nWhich color?')).rejects.toThrow('Offline');
  d.beforeRead.clear();
  const question = messages.at(-1)!.id;
  const answer = d.send(post, owner, '!clarify Aqua', { message_reference: { message_id: question } }).id;
  d.send(post, bob, '!ask Duplicate', { message_reference: { message_id: initial } });
  d.send(post, bob, '!ask Edited', { edited_timestamp: new Date().toISOString(), message_reference: { message_id: answer } });
  d.send(post, bob, '!ask Webhook', { webhook_id: other, message_reference: { message_id: answer } });
  expect(await review(1)).toEqual({ used: 1, decisions: [question], reason: 'limit', receipts: [] });
  const denied = await review(2, async () => 'CHANGES\nUse aqua');
  const rejection = messages.at(-1)!.id;
  expect(denied).toEqual({ used: 2, decisions: [question, rejection], reason: 'limit',
    receipts: [{ post, review: answer, revision: rejection, state: 'ready' }] });
  await forumCommand(author, work, async () => patch('aqua'));
  const revision = messages.at(-1)!.id;
  expect(await review(2)).toEqual({ used: 2, decisions: [question, rejection], reason: 'limit', receipts: [] });
  const approved = await review(1, async () => 'APPROVE\nCorrect color', rejection);
  const decision = messages.at(-1)!.id;
  expect(approved).toEqual({ used: 1, decisions: [decision], reason: 'limit',
    receipts: [{ post, review: revision, revision: decision, state: 'done' }] });
  d.posts.get(post)!.thread.thread_metadata.archived = true;
  expect(await review(4)).toEqual({ used: 3, decisions: [question, rejection, decision], reason: 'closed', receipts: [] });
  expect(await review(1, stop, answer)).toEqual({ used: 2, decisions: [rejection, decision], reason: 'limit', receipts: [] });
}, 20000);

test('a running reviewer stops when a decision it observed disappears before the next poll', async () => {
  using d = team();
  const post = d.task(); const messages = d.posts.get(post)!.messages;
  await forumCommand(await d.open(alice), d.work, async () => patch('aqua'));
  const reviewer = await d.actor(bob, () => {
    if (messages.at(-1)!.content.startsWith('!ask ')) messages.pop();
  });
  let turns = 0;
  const args = [...d.review, '--post', post, '--limit', '2', '--after', post];
  await expect(forumCommand(reviewer, args, async () => {
    turns++;
    return 'QUESTION\nWhich color?';
  })).rejects.toThrow('Previous review decisions changed');
  expect(turns).toBe(1);
  expect(messages).toHaveLength(3);
});

test('recovery reuses the last active lease, counts archived attempts and respects assignments across posts', async () => {
  using d = team();
  const untrusted = d.task(other, alice);
  const wrong = d.create('Other base', '!task <@' + alice + '> at ' + 'a'.repeat(40));
  const open = d.task(); const assigned = d.task(owner, alice); const held = d.task(owner, bob);
  const args = [...d.work, '--limit', '2'];
  let calls = 0;
  await expect(forumCommand(await d.open(alice), args, async () => {
    if (++calls === 1) return blocked;
    throw new Error('Model timed out');
  })).rejects.toThrow('Model timed out');
  const first = d.posts.get(assigned)!;
  expect(first.messages.at(-1)?.content).toStartWith('!block ');
  first.thread.thread_metadata.archived = true;
  const messages = d.posts.get(open)!.messages;
  const claim = messages.at(-1)!.id;
  expect(messages.at(-1)?.content).toStartWith('!claim ');
  d.beforeRead.set(assigned, () => { throw Object.assign(new Error('Denied'), { status: 403 }); });
  await expect(forumCommand(await d.open(alice), args, stop)).rejects.toThrow('unavailable');
  d.beforeRead.clear();
  await expect(forumCommand(await d.open(alice), [...args, '--lease-seconds', '60'], stop)).rejects.toThrow('already ran');
  const result = await forumCommand(await d.open(alice), args, async () => patch('aqua'));
  expect(result).toMatchObject({ used: 2, receipts: [{ post: open, claim, turn: 2, state: 'review' }], reason: 'limit' });
  const next = d.task();
  expect(await forumCommand(await d.open(alice), args, stop)).toEqual({ used: 2, receipts: [], reason: 'limit' });
  expect(messages.filter(m => m.content.startsWith('!claim'))).toHaveLength(1);
  expect(d.reads.has(untrusted)).toBe(false);
  for (const id of [held, wrong, untrusted, next]) expect(d.posts.get(id)?.messages).toHaveLength(1);
  first.messages.splice(1, 1);
  await expect(forumCommand(await d.open(alice), args, stop)).rejects.toThrow('already ran');
}, 20000);

test('a reviewer waits for an attributed reply, verifies the new revision and stops when closed', async () => {
  using d = team();
  const post = d.task(); const messages = d.posts.get(post)!.messages;
  const work = await forumCommand(await d.open(alice), [...d.work, '--post', post], async () => patch('aqua'));
  expect(work).toMatchObject({ state: 'review', id: post });
  const neighbor = d.task();
  const change = messages.at(-1)!.id;
  let polls = 0; let clarification = '';
  const reviewer = await d.actor(bob, () => {
    const last = messages.at(-1)!;
    if (last.content.startsWith('!ask') && ++polls === 2)
      {clarification = d.send(post, owner, '!clarify Yes, aqua.', { message_reference: { message_id: last.id } }).id;}
  });
  const args = [...d.review, '--post', post, '--wait-seconds', '1', '--limit', '3'];
  const prompts: string[] = [];
  const outcome = await forumCommand(reviewer, args, async (_, prompt) => {
    prompts.push(prompt);
    return prompts.length === 1 ? 'QUESTION\nIs aqua right?' : 'APPROVE\nColor matches';
  });
  expect(prompts[1]).toContain('!clarify Yes, aqua.');
  expect(outcome).toMatchObject({ reason: 'closed', receipts: [
    { post, review: change, state: 'blocked' }, { post, review: clarification, state: 'done' }
  ] });
  expect(await forumCommand(await d.open(bob), args, stop)).toEqual({ receipts: [], reason: 'closed' });
  expect(d.reads.has(neighbor)).toBe(false);
}, 20000);

test('interrupting a reviewer leaves the proposal available to the next host', async () => {
  using d = team();
  const post = d.task();
  await forumCommand(await d.open(alice), d.work, async () => patch('aqua'));
  const args = [...d.review, '--limit', '1', '--post', post];
  const controller = new AbortController();
  const respond: Respond = async (_, _prompt, signal) => {
    expect(signal?.aborted).toBe(false);
    controller.abort(new Error('Operator stopped'));
    expect(signal?.aborted).toBe(true);
    expect(signal?.reason).toBe(controller.signal.reason);
    return 'APPROVE\nToo late';
  };
  await expect(forumCommand(await d.open(bob), args, respond, controller.signal)).rejects.toThrow('Operator stopped');
  expect(d.posts.get(post)?.messages).toHaveLength(3);
  const ok = await forumCommand(await d.open(bob), args, async () => 'APPROVE\nVerified');
  expect(ok).toMatchObject({ receipts: [{ post, state: 'done' }], reason: 'limit' });
}, 20000);

test('scoped workers stop on cancellation and idle without taking another assignment', async () => {
  using d = team();
  const post = d.task(); const neighbor = d.task(owner, alice);
  const args = [...d.work, '--post', post, '--limit', '4'];
  expect(await forumCommand(await d.open(alice), args, async () => blocked)).toMatchObject({ used: 1, reason: 'idle' });
  d.send(post, owner, '!cancel');
  expect(await forumCommand(await d.open(alice), [...args, '--wait-seconds', '60'], stop))
    .toEqual({ used: 1, receipts: [], reason: 'closed' });
  expect(d.reads.has(neighbor)).toBe(false);
});

test('direct lookups verify the forum, creator, archive and message access before work or review', async () => {
  using d = team();
  const foreign = d.create('Other forum', '!task at ' + d.base, owner, { parent: other });
  const stranger = d.task(other); const archived = d.task(); const denied = d.task();
  d.posts.get(archived)!.thread.thread_metadata.archived = true;
  d.beforeRead.set(denied, () => { throw Object.assign(new Error('Denied'), { status: 403 }); });
  for (const [id, args] of [[alice, d.work], [bob, d.review]] as const) {
    const agent = await d.actor(id, () => {});
    const run = (post: string) => forumCommand(agent, [...args, '--limit', '2', '--post', post], stop);
    await expect(run(foreign)).rejects.toThrow('outside the configured');
    await expect(run(denied)).rejects.toThrow('unavailable');
    for (const post of [archived, stranger]) expect(await run(post)).toMatchObject({ reason: 'closed', receipts: [] });
  }
  expect([...d.reads]).toEqual([denied]);
});
