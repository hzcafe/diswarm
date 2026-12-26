import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { Routes } from 'discord.js';
import { ForumAgent } from '../src/forum-agent.js';
import { forumCommand } from '../src/forum-cli.js';
import type { Respond } from '../src/forum-native.js';
import { reviewFixture } from './fixtures/forum-review.js';
import { alice, bob, forum, guild, other, publisher } from './fixtures/forum.js';

const stop: Respond = async () => { throw new Error('Unexpected inference'); };
const approve = async () => 'APPROVE\nMatches the brief.';

async function fixture() {
  const d = reviewFixture();
  try {
    const creator = await d.open(publisher);
    const file = join(d.dir, 'plan.json');
    const publish = async (request: string, needs: string[] = []) => {
      await Bun.write(file, JSON.stringify([{ text: 'First', needs }, { text: 'Second' }]));
      const result = await creator.plan(file, { base: d.base, request });
      if (!('plan' in result)) throw new Error('Missing release');
      return result;
    };
    const { plan, release, tasks } = await publish('main');
    const first = tasks[0]!.id; const sibling = tasks[1]!.id;
    const messages = (post: string) => d.posts.get(post)!.messages;
    const last = (post: string) => messages(post).at(-1)!.id;
    const submit = async (post: string, reviewer = bob) => {
      await d.run(alice, 'claim', post);
      const { cwd } = await d.checkout(alice, post);
      const path = d.patch(cwd, 'receipt.txt', 'teal\n');
      return (await d.run(alice, 'submit', post, reviewer, '--file', path, ...d.repo)).revision;
    };
    const args = (limit: number, after = release) => ['review', 'claude', '--ready', '--from', publisher, '--by', alice,
      '--base', d.base, '--repo', d.second, '--plan', plan, '--after', after, '--limit', String(limit)];
    const review = async (n: number, answer: Respond = stop) => forumCommand(await d.open(bob), args(n), answer);
    return { ...d, plan, release, first, sibling, submitHere:submit, publish, messages, last, args, review, [Symbol.dispose]: d.cleanup };
  } catch (error) { d.cleanup(); throw error; }
}

test('a plan limits review decisions across siblings, fresh hosts and archived posts in decision order', async () => {
  using d = await fixture();
  const neighbor = await d.publish('neighbor');
  await d.submitHere(neighbor.tasks[0]!.id);
  const b = await d.submitHere(d.sibling);
  d.reads.clear();
  expect(await d.review(1, approve)).toMatchObject({ used:1, reason:'limit', receipts:[{ post:d.sibling, review:b }] });
  const approved = d.last(d.sibling);
  d.posts.get(d.sibling)!.thread.thread_metadata.archived = true;
  const first = await d.submitHere(d.first);
  expect(await d.review(1)).toEqual({ used:1, reason:'limit', decisions:[approved], receipts:[] });
  expect(await d.review(2, async () => 'CHANGES\nFix spacing')).toMatchObject({ used:2, receipts:[{ post:d.first, review:first, state:'claimed' }] });
  const rejected = d.last(d.first);
  await d.run(alice,'release',d.first);
  await d.submitHere(d.first);
  expect(await d.review(2)).toEqual({ used:2, decisions:[approved,rejected], receipts:[], reason:'limit' });
  const result = await d.review(4, approve);
  expect(result).toMatchObject({ used:3, decisions:[approved,rejected,d.last(d.first)], reason:'closed', receipts:[{post:d.first,state:'done'}] });
  expect(await d.review(1)).toEqual({ used:3, decisions:[approved,rejected,d.last(d.first)], reason:'limit', receipts:[] });
  expect([...d.reads].toSorted()).toEqual([d.first,d.sibling,d.plan].toSorted());
}, 30000);

test('a lost question receipt spends one decision and stale, edited and foreign replies spend none', async () => {
  using d = await fixture();
  const submitted = await d.submitHere(d.first);
  await d.submitHere(d.sibling, publisher);
  await d.run(publisher,'reject',d.sibling,d.last(d.sibling),'Fix');
  const api = d.api(bob); const send = api.post;
  api.post = async (route, options) => {
    await send(route, options);
    d.beforeRead.set(d.first, () => { throw new Error('Offline before confirmation'); });
    throw new Error('Disconnected');
  };
  const worker = await ForumAgent.connect(api, forum, d.now);
  await expect(forumCommand(worker,d.args(1),async () => 'QUESTION\nWhich color?')).rejects.toThrow('Offline');
  d.beforeRead.clear();
  const question = d.last(d.first);
  await d.run(publisher,'clarify',d.first,question,'Teal');
  const reply = { message_reference:{message_id:d.last(d.first)} };
  d.send(d.first,bob,'!ask Stale',{ message_reference:{message_id:submitted} });
  d.send(d.first,bob,'!ask Edited',{ ...reply, edited_timestamp:'edited' });
  d.send(d.first,bob,'!ask Webhook',{ ...reply, webhook_id:other });
  expect(await d.review(1)).toEqual({ used:1, decisions:[question], receipts:[], reason:'limit' });
  expect(await d.review(2,approve)).toMatchObject({ used:2, decisions:[question,d.last(d.first)], reason:'limit' });
}, 30000);

test('the exact plan release is mandatory before scanning members, with no fallback enumeration', async () => {
  using d = await fixture();
  const otherPlan = await d.publish('other');
  const note = d.send(d.plan,publisher,'Go').id;
  const api = d.api(bob); const get = api.get;
  api.get = async (path, options) => {
    expect([Routes.guildActiveThreads(guild),Routes.channelThreads(forum,'public')]).not.toContain(path);
    return get(path, options);
  };
  const worker = await ForumAgent.connect(api,forum,d.now);
  d.reads.clear();
  for (const id of [otherPlan.release,note,d.first,d.last(d.first)]) {
    await expect(forumCommand(worker,d.args(1,id),stop)).rejects.toThrow(/release/);
  }
  expect([...d.reads]).toEqual([d.plan]);
  await expect(forumCommand(worker,d.args(1).slice(0,-2),stop)).rejects.toThrow('diswarm agent');
  const untrusted = d.args(1).map(arg => arg === publisher ? other : arg);
  d.reads.clear();
  await expect(forumCommand(worker,untrusted,stop)).rejects.toThrow('publisher');
  expect(d.reads.size).toBe(0);
  expect(await forumCommand(worker,d.args(1),stop)).toEqual({ used:0, decisions:[], receipts:[], reason:'idle' });
});

test.each(['accept', 'withdraw', 'revoke', 'gate', 'retry'])('a sibling or publisher change during inference fences publication on %s', async event => {
  using d = await fixture();
  const first = await d.submitHere(d.first);
  const second = await d.submitHere(d.sibling);
  if (event === 'withdraw') await d.accept(d.sibling,second);
  let calls = 0;
  const run = forumCommand(await d.open(bob),[...d.args(2),'--retry-format'],async () => {
    calls++;
    if (event === 'accept' || event === 'retry') await d.accept(d.sibling,second);
    if (event === 'withdraw') d.messages(d.sibling).pop();
    if (event === 'revoke') d.beforeRead.set(d.sibling, () => { throw Object.assign(new Error('Denied'),{status:403}); });
    if (event === 'gate') d.messages(d.plan).pop();
    return event === 'retry' ? 'APPROVE' : approve();
  });
  await expect(run).rejects.toThrow(/decision|plan|unavailable|Denied|history|scope|changed/i);
  expect(calls).toBe(1);
  expect(d.last(d.first)).toBe(first);
}, 30000);

test('a new process refuses unavailable historical dependencies even for a different pending task', async () => {
  using d = await fixture();
  const parent = d.create('Outside','!task',publisher);
  await d.run(publisher,'claim',parent);
  await d.run(publisher,'done',parent,'Ready');
  const release = await d.publish('external',[parent]);
  const [one,two] = release.tasks;
  await d.submitHere(one!.id);
  await d.accept(one!.id,d.last(one!.id));
  const next = await d.submitHere(two!.id);
  d.posts.delete(parent);
  const args = d.args(1,release.release).map(arg => arg === d.plan ? release.plan : arg);
  await expect(forumCommand(await d.open(bob),args,approve)).rejects.toThrow('Plan review history is unavailable');
  expect(d.last(two!.id)).toBe(next);
}, 30000);

test('a sibling spending the last slot during checkout prevents even the first inference', async () => {
  using d = await fixture();
  const first = await d.submitHere(d.first);
  const second = await d.submitHere(d.sibling);
  const approval = await d.accept(d.sibling,second);
  const log = d.messages(d.sibling);
  const receipt = log.pop()!;
  let reads = 0;
  d.beforeRead.set(d.sibling, () => { if (++reads === 2) log.push(receipt); });
  await expect(d.review(1)).rejects.toThrow('Previous review decisions changed');
  expect(d.last(d.first)).toBe(first);
  expect(await d.review(1)).toEqual({ reason:'limit', decisions:[approval.revision], used:1, receipts:[] });
}, 30000);

test('an uninterrupted reviewer adds both receipts, while another reviewer has its own window', async () => {
  using d = await fixture();
  const a = await d.submitHere(d.first); const b = await d.submitHere(d.sibling);
  const result = await d.review(2,approve);
  expect(result).toEqual({ reason:'limit', used:2, decisions:[d.last(d.first), d.last(d.sibling)], receipts:[
    { post:d.first, review:a, revision:d.last(d.first), state:'done' },
    { post:d.sibling, review:b, revision:d.last(d.sibling), state:'done' }
  ] });
  expect(await forumCommand(await d.open(publisher),d.args(1),stop)).toEqual({ reason:'closed', used:0, decisions:[], receipts:[] });
}, 30000);
