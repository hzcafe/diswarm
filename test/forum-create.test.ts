import { expect, test } from 'bun:test';
import { Routes } from 'discord.js';
import { createTrial } from '../scripts/live/forum-create.js';
import { ForumAgent } from '../src/forum-agent.js';
import { forumCommand } from '../src/forum-cli.js';
import { taskBrief } from '../src/forum-brief.js';
import { alice, bob, discord, forum, other, owner } from './fixtures/forum.js';

const key = 'Release.3-first';
const args = ['Release', 'Prepare a preview', '--request', key, '--for', bob];
type Fixture = ReturnType<typeof discord>;

async function interrupt(d: Fixture) {
  const rest = d.api(alice); const send = rest.post;
  rest.post = async (path, options) => {
    if (path !== Routes.threads(forum)) throw new Error('Worker offline');
    return send(path, options);
  };
  await expect(forumCommand(await ForumAgent.connect(rest, forum, d.now), ['create', ...args])).rejects.toThrow('Worker offline');
  return [...d.posts.keys()].at(-1)!;
}

test('lost create and activation responses recover a single assigned task across processes and archive', async () => {
  const d = discord();
  const neighbor = d.create('Another creator', '!task', owner);
  const rest = d.api(alice); const send = rest.post;
  let writes = 0;
  rest.post = async (...request) => { await send(...request); writes++; throw new Error('Lost receipt'); };
  const run = async () => forumCommand(await ForumAgent.connect(rest, forum, d.now), ['create', ...args]);
  const result = await run() as Awaited<ReturnType<ForumAgent['inspect']>>;
  expect(result).toMatchObject({ title: 'Release', state: 'ready', assignee: bob, owner: alice });
  const post = result.id; const rows = d.posts.get(post)!;
  expect(rows.messages).toHaveLength(2);
  expect(rows.messages[0]!.content).not.toContain(key);
  expect(rows.messages[1]!.message_reference?.message_id).toBe(post);
  expect(result.adoption?.message).toBe(rows.messages[1]!.id);
  const claim = await d.run(bob, 'claim', post);
  expect(await run()).toMatchObject({ id: post, state: 'claimed', revision: claim.revision });
  await d.run(bob, 'done', post, 'Delivered');
  rows.thread.thread_metadata.archived = true;
  expect(await run()).toMatchObject({ id: post, archived: true, state: 'done', result: 'Delivered' });
  expect(writes).toBe(2);
  expect(d.posts.size).toBe(2);
  expect(d.reads.has(neighbor)).toBe(false);
});

test('a draft left by a crash is neither work nor chat and the same request can finish it on another machine', async () => {
  const d = discord();
  const post = await interrupt(d);
  expect((await d.run(bob, 'show', post)).state).toBe('discussion');
  await expect(d.run(bob, 'claim', '--ready', '--from', alice)).rejects.toThrow('No ready');
  const worker = await d.open(bob);
  const listen = () => forumCommand(worker, ['listen', 'codex', '--from-bot', alice, '--post', post], async () => 'Unexpected');
  expect(await listen()).toMatchObject({ receipts: [] });
  expect(d.posts.get(post)!.messages).toHaveLength(1);
  const resumed = await d.run(alice, 'create', ...args);
  expect(resumed).toMatchObject({ id: post, state: 'ready' });
  expect((await d.run(bob, 'claim', '--ready', '--from', alice)).id).toBe(post);
  const brief = await taskBrief(await worker.snapshot()(post));
  expect(brief.history[0]).toMatchObject({ author: alice, text: args[1] });
  expect(d.posts.size).toBe(1);
});

test('request identity covers the creator, forum, assignment, brief, title, project, ordered dependencies and set of tags', async () => {
  const d = discord();
  const a = d.create('A', '!task', owner); const b = d.create('B', '!task', owner);
  const flags = ['--project', 'project', '--needs', a, '--needs', b];
  const run = (...input: string[]) => d.run(alice, 'create', ...input);
  const first = await run(...args, ...flags, '--tag', owner, '--tag', other);
  const tags = ['--tag', other, '--tag', owner];
  expect(await run(...args, ...flags, ...tags)).toMatchObject({ id: first.id, state: 'waiting', needs: [a, b] });
  const all = [...args, ...flags, ...tags];
  for (const [old, replacement] of [['Release', 'Changed'], ['Prepare a preview', 'Another brief'], [bob, other], ['project', 'demo'], [other, bob]] as const)
    {await expect(run(...all.map(v => v === old ? replacement : v))).rejects.toThrow('Conflicting');}
  await expect(run(...all.map(v => v === a ? b : v === b ? a : v))).rejects.toThrow('Conflicting');
  expect(d.posts.size).toBe(3);
  const otherTask = await d.run(bob, 'create', ...args);
  expect(otherTask.id).not.toBe(first.id);
  expect(d.posts.get(first.id)!.messages).toHaveLength(2);
});

test('duplicate drafts from simultaneous requests never become competing runnable tasks', async () => {
  const d = discord(); const ready = Promise.withResolvers<void>();
  const rest = d.api(alice); const send = rest.post;
  let writes = 0;
  rest.post = async (path, options) => {
    expect(path).toBe(Routes.threads(forum));
    const response = await send(path, options);
    if (++writes === 2) ready.resolve();
    await ready.promise;
    return response;
  };
  const run = async () => forumCommand(await ForumAgent.connect(rest, forum, d.now), ['create', ...args]);
  const results = await Promise.allSettled([run(), run()]);
  expect(results.map(r => r.status)).toEqual(['rejected', 'rejected']);
  expect(writes).toBe(2);
  await expect(run()).rejects.toThrow('Conflicting');
  expect(d.posts.size).toBe(2);
  for (const post of d.posts.keys()) expect((await d.run(bob, 'show', post)).state).toBe('discussion');
});

test.each(['edited', 'archived', 'webhook', 'retitled', 'retagged', 'extra', 'wrong bot', 'missing', 'incomplete'])(
  'draft recovery stops before activation or replacement for %s', async issue => {
    const d = discord();
    const post = await interrupt(d);
    const { thread, messages } = d.posts.get(post)!;
    const root = messages[0]!;
    if (issue === 'edited') root.edited_timestamp = 'later';
    if (issue === 'archived') thread.thread_metadata.archived = true;
    if (issue === 'webhook') root.webhook_id = bob;
    if (issue === 'retitled') thread.name = 'Different';
    if (issue === 'retagged') thread.applied_tags = [other];
    if (issue === 'extra') d.send(post, owner, 'Changed');
    if (issue === 'wrong bot') root.author.id = bob;
    if (issue === 'missing') messages.length = 0;
    const rest = d.api(alice); const read = rest.get;
    if (issue === 'incomplete') {rest.get = async (path, options) => {
      if (path === Routes.channelThreads(forum, 'public')) throw new Error('Archive unavailable');
      return read(path, options);
    };}
    const before = messages.length;
    await expect(forumCommand(await ForumAgent.connect(rest, forum, d.now), ['create', ...args])).rejects.toThrow();
    expect(d.posts.size).toBe(1);
    expect(messages).toHaveLength(before);
  });

test('malformed keys, oversized receipts and ineligible prerequisites leave the forum unchanged', async () => {
  const d = discord();
  const id = d.create('Old', '!task');
  d.send(id, owner, '!cancel');
  for (const value of ['', 'x'.repeat(129), 'a b']) await expect(d.run(alice, 'create', 'A', 'B', '--request', value)).rejects.toThrow();
  await expect(d.run(alice, 'create', ...args, '--needs', id)).rejects.toThrow();
  await expect(d.run(alice, 'create', 'A', 'a'.repeat(1970), '--request', key)).rejects.toThrow();
  expect(d.posts.size).toBe(1);
  const old = await d.run(alice, 'create', 'A', 'B');
  expect(old.messages).toHaveLength(1);
  expect(old.messages[0]?.text).toBe('!task\nB');
});

test('the creation pilot scopes real directory reads to the disposable post and rejects an unexpected bot', async () => {
  const d = discord();
  const otherPost = d.create('Unrelated bot session', 'Private', alice);
  const archived = d.create('Other archive', 'Private', alice, { archived: true });
  let created = '';
  const result = await createTrial(d.api(alice), forum, alice, post => { created = post; });
  expect(result).toMatchObject({ post: created, messages: 4, lostResponses: 2, writes: 4, conflictDenied: true, replayWrites: 0 });
  expect([...d.reads]).toEqual([created]);
  for (const post of [archived, otherPost]) expect(d.posts.get(post)!.messages).toHaveLength(1);
  await expect(createTrial(d.api(alice), forum, bob, () => {})).rejects.toThrow();
  expect(d.posts.size).toBe(3);
});

test('manual adoption cannot replace the draft assignment and an edited activation cannot be silently reissued', async () => {
  const d = discord();
  const post = await interrupt(d);
  const view = await d.run(alice, 'show', post);
  expect(view.starterVersion).toBeDefined();
  await expect(d.run(alice, 'adopt', post, '--version', view.starterVersion!, '--for', other)).rejects.toThrow('request key');
  expect((await d.run(alice, 'create', ...args)).assignee).toBe(bob);
  const rows = d.posts.get(post)!.messages;
  rows[1]!.edited_timestamp = 'changed';
  await expect(d.run(alice, 'create', ...args)).rejects.toThrow('Conflicting');
  expect(rows).toHaveLength(2);
  expect((await d.run(bob, 'show', post)).state).toBe('discussion');
});

test('a renamed payload during activation invalidates the version and stops pickup', async () => {
  const d = discord();
  const post = await interrupt(d);
  const rest = d.api(alice); const send = rest.post;
  rest.post = async (...input) => {
    const first = d.posts.get(post)!.messages[0]!;
    first.content = first.content.replace('Prepare a preview', 'Changed');
    return send(...input);
  };
  await expect(forumCommand(await ForumAgent.connect(rest, forum, d.now), ['create', ...args])).rejects.toThrow('unconfirmed');
  await expect(d.run(alice, 'create', ...args)).rejects.toThrow('Conflicting');
  expect((await d.run(bob, 'show', post)).state).toBe('discussion');
  expect(d.posts.size).toBe(1);
});

test('a failed starter read stops the next batch before writing, with no thread history or other owners inspected', async () => {
  const d = discord();
  const mine = Array.from({ length: 64 }, () => d.create('Earlier work', '!task', alice));
  d.create('Another author', '!task', other);
  const rest = d.api(alice); const get = rest.get;
  let starts = 0; let writes = 0;
  rest.post = async () => { writes++; throw new Error('Unexpected write'); };
  rest.get = async (path, options) => {
    if (path.includes('/messages')) {
      expect(mine.some(post => path === Routes.channelMessage(post, post))).toBe(true);
      starts++;
      if (path === Routes.channelMessage(mine[0]!, mine[0]!)) throw new Error('Permission lost');
    }
    return get(path, options);
  };
  await expect(forumCommand(await ForumAgent.connect(rest, forum, d.now), ['create', ...args])).rejects.toThrow('Permission lost');
  await Bun.sleep(0);
  expect(starts).toBeLessThanOrEqual(16);
  expect(writes).toBe(0);
});
