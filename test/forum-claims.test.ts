import { expect, test } from 'bun:test';
import { Routes } from 'discord.js';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ForumAgent } from '../src/forum-agent.js';
import { forumCommand } from '../src/forum-cli.js';
import { temporaryDirectory } from '../src/temporary-directory.js';
import { alice, bob, discord, forum, guild, other, owner } from './fixtures/forum.js';

const pickup = ['--ready', '--from', owner];
const short = ['--lease-seconds', '30'];

test('automatic claims opt into exact creators before reading work, prefer assignments, and keep a stable lease through renewals', async () => {
  const d = discord();
  const foreign = d.create('Untrusted', '!task <@' + alice + '>', other);
  const open = d.create('Open', '!task');
  const assigned = d.create('Assigned', '!task <@' + alice + '>');
  const own = d.create('My task', '!task', alice);
  const auto = await d.run(alice, 'claim', '--ready');
  expect(auto.id).toBe(own);
  expect([...d.reads]).toEqual([own]);
  expect(auto.lease).toEqual({ id: auto.revision, seconds: 900, expiresAt: d.now() + 900000 });
  const first = await d.run(alice, 'claim', ...pickup, ...short);
  expect(first.id).toBe(assigned);
  expect(first.lease).toEqual({ id: first.revision, seconds: 30, expiresAt: d.now() + 30000 });
  expect(d.reads.has(foreign)).toBe(false);
  const proof = ['--claim', first.revision];
  d.advance(29000);
  const renewal = await d.run(alice, 'renew', assigned, ...proof);
  expect(renewal.revision).not.toBe(first.revision);
  expect(renewal.lease).toEqual({ ...first.lease!, expiresAt: d.now() + 30000 });
  d.advance(2000);
  expect((await d.run(bob, 'show', assigned)).holder).toBe(alice);
  const renewed = await d.run(alice, 'renew', assigned, ...proof, '--lease-seconds', '3600');
  expect(renewed.lease).toEqual({ id: first.revision, seconds: 3600, expiresAt: d.now() + 3600000 });
  expect((await d.run(alice, 'claim', ...pickup)).id).toBe(open);
  expect((await d.run(alice, 'done', assigned, 'Finished', ...proof)).state).toBe('done');
  d.advance(3600000);
  expect(await d.run(bob, 'show', assigned)).toMatchObject({ state: 'done', result: 'Finished' });
});

test('an expired claim can be taken on another host, and late writes and same-account reclaims are fenced', async () => {
  const d = discord();
  const post = d.create('First', '!task');
  const held = await d.run(alice, 'claim', post, ...short);
  const old = ['--claim', held.revision];
  await expect(d.run(alice, 'done', post)).rejects.toThrow('--claim');
  await expect(d.run(bob, 'renew', post, ...old)).rejects.toThrow('stale');
  await expect(d.run(bob, 'claim', ...pickup)).rejects.toThrow('No ready');
  d.advance(30000);
  expect(await d.run(alice, 'show', post)).toMatchObject({ state: 'ready', expired: { id: held.revision, holder: alice, at: d.now() } });
  await expect(d.run(alice, 'renew', post, ...old)).rejects.toThrow('stale');
  d.send(post, alice, '!done late', { message_reference: { message_id: held.revision } });
  const next = await d.run(bob, 'claim', ...pickup);
  expect(next.holder).toBe(bob);
  const fresh = ['--claim', next.revision];
  for (const command of ['done', 'release', 'renew']) await expect(d.run(alice, command, post, ...old)).rejects.toThrow('stale');
  expect((await d.run(bob, 'release', post, ...fresh)).state).toBe('ready');
  const third = await d.run(alice, 'claim', post, ...short);
  expect(third.lease!.id).not.toBe(held.revision);
  await expect(d.run(alice, 'handoff', post, bob, ...old)).rejects.toThrow('stale');
  await expect(d.run(alice, 'block', post, 'Late', ...old)).rejects.toThrow('stale');
  await expect(d.run(alice, 'done', post, 'Late', ...old)).rejects.toThrow('stale');
  const view = await d.run(bob, 'show', post);
  expect(view.messages.find(m => m.text === '!done late')?.applied).toBe(false);
  expect(view.revision).toBe(third.revision);
});

test('the timestamp of a Discord receipt decides deadline races and old manual claims retain their lifetime', async () => {
  const d = discord();
  const post = d.create('Timed', '!task');
  const held = await d.run(alice, 'claim', post, ...short);
  const api = d.api(alice); const send = api.post;
  api.post = async (route, options) => {
    d.advance(30000);
    return send(route, options);
  };
  const delayed = await ForumAgent.connect(api, forum, d.now);
  await expect(forumCommand(delayed, ['done', post, 'Late', '--claim', held.revision])).rejects.toThrow('unconfirmed');
  const view = await d.run(bob, 'show', post);
  expect(view.messages.at(-1)?.applied).toBe(false);
  expect(view.state).toBe('ready');
  const legacy = await d.run(bob, 'claim', post);
  expect(legacy.lease).toBeUndefined();
  d.advance(86400000);
  expect((await d.run(alice, 'show', post)).holder).toBe(bob);
  await expect(d.run(alice, 'claim', ...pickup)).rejects.toThrow('No ready');
  await d.run(bob, 'done', post, 'Settled');
  expect((await d.run(alice, 'show', post)).state).toBe('done');
});

test('a hold, handoff, failure and owner reopen leave a dependent waiting until a valid completion', async () => {
  const d = discord();
  const post = d.create('First', '!task', bob);
  const child = d.create('Second', '!task after <#' + post + '>', bob);
  const first = await d.run(alice, 'claim', post, ...short);
  const blocked = await d.run(alice, 'block', post, 'Which color?', '--claim', first.revision);
  expect(blocked.holder).toBeUndefined();
  d.advance(60000);
  expect((await d.run(bob, 'inbox')).items[0]).toMatchObject({ id: post, state: 'blocked', question: 'Which color?' });
  await expect(d.run(alice, 'resume', post)).rejects.toThrow('unavailable');
  d.send(post, bob, 'Aqua');
  expect((await d.run(bob, 'resume', post)).state).toBe('ready');
  const again = await d.run(alice, 'claim', post, ...short);
  await d.run(alice, 'handoff', post, bob, '--claim', again.revision);
  const byOwner = await d.run(bob, 'claim', '--ready');
  const failure = await d.run(bob, 'fail', post, 'Missing color', '--claim', byOwner.revision);
  expect(failure).toMatchObject({ state: 'failed', result: 'Missing color' });
  expect((await d.run(bob, 'show', child)).state).toBe('waiting');
  await expect(d.run(alice, 'reopen', post)).rejects.toThrow('unavailable');
  await expect(d.run(bob, 'assign', post, alice)).rejects.toThrow('unavailable');
  expect((await d.run(bob, 'reopen', post)).state).toBe('ready');
  const last = await d.run(bob, 'claim', '--ready');
  await d.run(bob, 'done', post, 'Aqua', '--claim', last.revision);
  expect((await d.run(bob, 'claim', '--ready')).id).toBe(child);
});

test('competing workers take distinct tasks, and an ambiguous lost claim is recovered on a new host by request key', async () => {
  const d = discord();
  const posts = [d.create('One', '!task'), d.create('Two', '!task')];
  const results = await Promise.all([d.run(alice, 'claim', ...pickup), d.run(bob, 'claim', ...pickup)]);
  expect(new Set(results.map(r => r.id))).toEqual(new Set(posts));
  expect(results.map(r => r.holder)).toEqual([alice, bob]);
  const third = d.create('Three', '!task');
  const fourth = d.create('Four', '!task');
  const args = [...pickup, '--request', 'worker-attempt-3', ...short];
  const api = d.api(alice); const send = api.post;
  api.post = async (route, options) => {
    await send(route, options);
    d.beforeRead.set(third, () => { throw new Error('Offline after sending'); });
    throw new Error('Lost response');
  };
  await expect(forumCommand(await ForumAgent.connect(api, forum, d.now), ['claim', ...args])).rejects.toThrow('Offline');
  d.beforeRead.clear();
  const retried = await d.run(alice, 'claim', ...args);
  expect(retried.id).toBe(third);
  expect(d.posts.get(third)!.messages).toHaveLength(2);
  expect(JSON.stringify(d.posts.get(third))).not.toContain('worker-attempt-3');
  const renewed = await d.run(alice, 'renew', third, '--claim', retried.revision, '--lease-seconds', '60');
  expect(await d.run(alice, 'claim', ...args)).toEqual(renewed);
  await expect(d.run(alice, 'claim', ...args.slice(0, -2))).rejects.toThrow('already ran');
  d.advance(60000);
  await expect(d.run(alice, 'claim', ...args)).rejects.toThrow('already ran');
  d.posts.get(third)!.thread.thread_metadata.archived = true;
  await expect(d.run(alice, 'claim', ...args)).rejects.toThrow('already ran');
  d.beforeRead.set(third, () => { throw Object.assign(new Error('Lost access'), { status: 403 }); });
  await expect(d.run(alice, 'claim', ...args)).rejects.toThrow('unavailable');
  expect(d.posts.get(fourth)!.messages).toHaveLength(1);
});

test('activity reports a lease expiring with no new messages once per observer including the original holder', async () => {
  const d = discord();
  await using dir = await temporaryDirectory(join(tmpdir(), 'claim-observers-'));
  const state = (id: string) => ['--state', join(dir.path, id)];
  const post = d.create('Work', '!task', bob);
  const claim = await d.run(alice, 'claim', post, ...short);
  const original = await d.run(bob, 'activity', ...state(bob));
  expect(original.items[0]?.task?.state).toBe('claimed');
  await d.run(bob, 'ack', original.receipt!, ...state(bob));
  expect((await d.run(alice, 'activity', ...state(alice))).items).toHaveLength(0);
  d.advance(30000);
  for (const actor of [alice, bob]) {
    const expired = await d.run(actor, 'activity', ...state(actor));
    expect(expired.items).toMatchObject([{ reason: 'task', post, task: { state: 'ready', expired: { id: claim.revision } } }]);
    await d.run(actor, 'ack', expired.receipt!, ...state(actor));
    expect((await d.run(actor, 'activity', ...state(actor))).items).toHaveLength(0);
  }
  expect(d.posts.get(post)!.messages).toHaveLength(2);
  expect((await d.run(alice, 'inbox')).items[0]?.id).toBe(post);
});

test('a waiting worker wakes on expiry without a new Discord head and on the completion of a prerequisite by another author', async () => {
  const d = discord();
  const post = d.create('Work', '!task');
  await d.run(alice, 'claim', post, ...short);
  d.advance(29950);
  let lists = 0;
  const api = d.api(bob); const get = api.get;
  api.get = async (route, options) => {
    if (route === Routes.guildActiveThreads(guild) && ++lists === 2) d.advance(50);
    return get(route, options);
  };
  const worker = await ForumAgent.connect(api, forum, d.now);
  const args = ['claim', ...pickup, '--wait-seconds', '5'];
  expect(await forumCommand(worker, args)).toMatchObject({ id: post, holder: bob });
  expect(lists).toBe(2);
  const parent = d.create('Prerequisite', '!task', other);
  const child = d.create('Next', '!task after <#' + parent + '>');
  d.send(parent, other, '!claim');
  api.get = async (route, options) => {
    if (route === Routes.guildActiveThreads(guild) && ++lists === 4) d.send(parent, other, '!done');
    return get(route, options);
  };
  expect(await forumCommand(worker, ['claim', ...pickup, '--wait-seconds', '1'])).toMatchObject({ id: child, holder: bob });
  expect(lists).toBe(4);
});

test('lease syntax, deleted receipts, author changes and failed writes cannot transfer work silently', async () => {
  const d = discord();
  const post = d.create('One', '!task'); const otherTask = d.create('Two', '!task');
  for (const value of ['0', '-1', '29', '3601', '123.4', '0x20', ' 900', '3e2'])
    {await expect(d.run(alice, 'claim', post, '--lease-seconds', value)).rejects.toThrow();}
  for (const options of [['--from', owner], ['--wait-seconds', '3'], ['--request', 'one']])
    {await expect(d.run(alice, 'claim', post, ...options)).rejects.toThrow();}
  for (const content of ['!claim 29', '!claim 30 forged', '!renew 60', '!fail Bad', '!reopen'])
    {d.send(post, owner, content);}
  expect((await d.run(alice, 'show', post)).state).toBe('ready');
  const api = d.api(alice);
  api.post = async () => { throw new Error('Discord offline'); };
  await expect(forumCommand(await ForumAgent.connect(api, forum, d.now), ['claim', ...pickup])).rejects.toThrow('Discord offline');
  expect(d.posts.get(otherTask)!.messages).toHaveLength(1);
  const view = d.posts.get(post)!;
  let reads = 0;
  d.beforeRead.set(post, () => {
    if (++reads === 2) {
      view.thread.owner_id = other;
      view.messages[0]!.author.id = other;
    }
  });
  await expect(d.run(alice, 'claim', ...pickup)).rejects.toThrow();
  expect(d.posts.get(otherTask)!.messages).toHaveLength(1);
  const claim = await d.run(alice, 'claim', otherTask, ...short);
  d.posts.get(otherTask)!.messages.pop();
  await expect(d.run(alice, 'done', otherTask, 'Stale', '--claim', claim.revision)).rejects.toThrow('stale');
});

test('activity wakes at a claim deadline even while the latest Discord message stays unchanged', async () => {
  const d = discord();
  await using dir = await temporaryDirectory(join(tmpdir(), 'claim-wake-'));
  const post = d.create('Work', '!task');
  await d.run(alice, 'claim', post, ...short);
  d.advance(29950);
  let lists = 0;
  const api = d.api(alice); const get = api.get;
  api.get = async (route, options) => {
    if (route === Routes.guildActiveThreads(guild) && ++lists === 2) d.advance(50);
    return get(route, options);
  };
  const worker = await ForumAgent.connect(api, forum, d.now);
  const page = await forumCommand(worker, ['activity', '--state', join(dir.path, 'wake'), '--wait-seconds', '5']);
  expect(page).toMatchObject({ items: [{ reason: 'task', post, task: { state: 'ready', expired: { holder: alice } } }] });
  expect(lists).toBe(2);
});

test('a missing final history also blocks retries when an earlier trusted post is free', async () => {
  const d = discord();
  const open = d.create('Open', '!task');
  const pending = d.create('Last', '!task <@' + alice + '>');
  const args = [...pickup, '--request', 'last'];
  expect((await d.run(alice, 'claim', ...args)).id).toBe(pending);
  d.beforeRead.set(pending, () => { throw Object.assign(new Error('Lost access'), { status: 403 }); });
  await expect(d.run(alice, 'claim', ...args)).rejects.toThrow('unavailable');
  expect(d.posts.get(open)!.messages).toHaveLength(1);
});
