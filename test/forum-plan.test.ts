import { expect, test } from 'bun:test';
import { Routes } from 'discord.js';
import { join } from 'node:path';
import { z } from 'zod';
import { planTrial } from '../scripts/live/forum-plan.js';
import { ForumAgent } from '../src/forum-agent.js';
import { forumCommand } from '../src/forum-cli.js';
import { temporaryDirectory } from '../src/temporary-directory.js';
import { alice, bob, discord, forum, other, inboxBot as owner } from './fixtures/forum.js';

const input = [
  { key: 'test', title: 'Check', text: 'Verify it.', needs: ['fix'], for: bob },
  { key: 'fix', title: 'Fix', text: 'Fix it.', for: alice }
];
const result = z.object({
  plan: z.string(), release: z.string(), tasks: z.array(z.object({ id: z.string(), key: z.string().optional() }))
});

async function setup(document: unknown = input) {
  const dir = await temporaryDirectory(join(process.cwd(), 'forum-plan-'));
  const file = join(dir.path, 'plan.json');
  const replace = (value: unknown) => Bun.write(file, JSON.stringify(value));
  await replace(document);
  const d = discord(); const rest = d.api(owner);
  const run = async (...flags: string[]) => forumCommand(await ForumAgent.connect(rest, forum, d.now),
    ['plan', '--file', file, '--request', 'private-key', ...flags]);
  const publish = async (...flags: string[]) => result.parse(await run(...flags));
  return { ...d, rest, run, publish, replace, [Symbol.asyncDispose]: () => dir[Symbol.asyncDispose]() };
}

test('preview checks a forward reference, publication waits on prior tasks and receipts preserve input order', async () => {
  await using d = await setup();
  const outside = d.create('Another owner', '!task', other);
  const external = d.create('External', '!task', bob);
  await d.replace([input[0], input[1], { title: 'End', text: 'Report', needs: ['test', external] }]);
  expect(await d.run('--preview')).toMatchObject({ order: [2, 1, 3] });
  expect(d.posts.size).toBe(2);
  const receipt = await d.publish();
  const [check, fix, end] = receipt.tasks;
  expect(receipt.tasks.map(t => t.key)).toEqual(['test', 'fix', undefined]);
  expect(d.posts.size).toBe(6);
  expect(d.reads.has(outside)).toBe(false);
  expect(await (await d.open(bob)).inspect(receipt.plan)).toMatchObject({ state: 'done', revision: receipt.release });
  expect(await (await d.open(alice)).inspect(fix!.id)).toMatchObject({ state: 'ready', assignee: alice });
  await expect((await d.open(bob)).change(check!.id, '!claim')).rejects.toThrow();
  await (await d.open(alice)).change(fix!.id, '!claim');
  await (await d.open(alice)).change(fix!.id, '!done Verified');
  expect(await (await d.open(bob)).inspect(check!.id)).toMatchObject({ state: 'ready', assignee: bob });
  expect(await (await d.open(bob)).inspect(end!.id)).toMatchObject({ state: 'waiting', waitingFor: [check!.id, external] });
  for (const p of d.posts.values()) p.thread.thread_metadata.archived = true;
  d.rest.post = async () => { throw new Error('Unexpected replay write'); };
  expect(await d.publish()).toEqual(receipt);
  expect(JSON.stringify([...d.posts.values()])).not.toContain('private-key');
});

test.each([
  ['cycle', [{ key: 'a', text: 'A', needs: ['b'] }, { key: 'b', text: 'B', needs: ['a'] }]],
  ['missing key', [input[0]]],
  ['duplicate key', [input[1], input[1]]],
  ['unknown field', [input[1], { text: 'B', after: ['fix'] }]],
  ['bad ID', [input[1], { text: 'B', for: 'x' }]],
  ['oversize', [input[1], { text: 'x'.repeat(2000) }]],
  ['blank', [input[1], { text: ' ' }]]
] as const)('preflight rejects %s before posting any task', async (_, doc) => {
  await using d = await setup(doc);
  await expect(d.run()).rejects.toThrow();
  expect(d.posts.size).toBe(0);
});

test('a missing, cancelled or out-of-forum external prerequisite prevents all writes', async () => {
  await using d = await setup();
  const cancelled = d.create('C', '!task', alice);
  await (await d.open(alice)).change(cancelled, '!cancel');
  const elsewhere = d.create('D', '!task', alice, { parent: other });
  for (const id of [cancelled, elsewhere, other]) {
    await d.replace([input[1], { text: 'B', needs: [id] }]);
    await expect(d.run()).rejects.toThrow();
    expect(d.posts.size).toBe(2);
  }
});

test.each([1,2,3,4,5,6,7,8])('a process dies after write %d, no early pickup and restart uses every existing post', async cut => {
  await using d = await setup();
  const { get, post } = d.rest;
  let writes = 0;
  d.rest.get = async (...args) => {
    if (writes === cut) throw new Error('Connection lost');
    return get(...args);
  };
  d.rest.post = async (...args) => {
    const sent = await post(...args);
    if (++writes === cut) throw new Error('Connection lost');
    return sent;
  };
  await expect(d.run()).rejects.toThrow();
  expect(writes).toBe(cut);
  d.rest.get = get;
  d.rest.post = post;
  if (cut < 8) {
    for (const actor of [alice, bob]) {
      const agent = await d.open(actor);
      await expect(forumCommand(agent, ['claim','--ready','--from',owner])).rejects.toThrow('No ready');
    }
  }
  const first = await d.publish();
  expect(first.tasks).toHaveLength(2);
  expect(d.posts.size).toBe(3);
  expect([...d.posts.values()].map(p => p.messages.length)).toEqual([4,2,2]);
  expect(await d.publish()).toEqual(first);
});

test('a changed task, assignment, repository or tag conflicts before a retry writes anything', async () => {
  await using d = await setup();
  const published = await d.publish('--project','sample','--tag',other);
  let writes = 0;
  d.rest.post = async () => { writes++; throw new Error('Unexpected write'); };
  await expect(d.run('--project','sample')).rejects.toThrow();
  await expect(d.run('--project','foo','--tag',other)).rejects.toThrow();
  for (const change of [{ text: 'Different' }, { for: other }, { needs: [] }]) {
    await d.replace([{ ...input[0], ...change }, input[1]]);
    await expect(d.run('--project','sample','--tag',other)).rejects.toThrow();
  }
  await d.replace(input);
  d.posts.delete(published.tasks[0]!.id);
  await expect(d.run('--project','sample','--tag',other)).rejects.toThrow();
  expect(writes).toBe(0);
});

test('a changed earlier task prevents publication while the last draft is activating', async () => {
  await using d = await setup();
  const send = d.rest.post;
  d.rest.post = async (path, options) => {
    const value = await send(path, options);
    const [_, earlier, last] = d.posts.values();
    if (last && earlier && path === Routes.channelMessages(last.thread.id)) earlier.messages[0]!.edited_timestamp = 'changed';
    return value;
  };
  await expect(d.run()).rejects.toThrow();
  const [gate, first] = d.posts.keys();
  expect(await (await d.open(owner)).inspect(gate!)).toMatchObject({ state:'claimed' });
  await expect((await d.open(alice)).change(first!, '!claim')).rejects.toThrow();
});

test('a plan checks the directory in bulk without rereading every earlier starter per task', async () => {
  await using d = await setup(Array.from({ length: 16 }, (_, i) => ({ text: 'Step ' + i })));
  const earlier = d.create('Earlier', '!task', owner);
  const get = d.rest.get;
  let starts = 0;
  d.rest.get = async (path, options) => {
    if (path === Routes.channelMessage(earlier, earlier)) starts++;
    return get(path, options);
  };
  const done = await d.publish();
  expect(done.tasks.length).toBe(16);
  expect(starts).toBeLessThanOrEqual(3);
  expect(starts).toBeGreaterThanOrEqual(2);
});

test('a plan interrupted at 100 tasks recovers the same posts and releases all 101 together', async () => {
  await using d = await setup(Array.from({ length: 101 }, (_, i) => ({ text: 'Task ' + i })));
  const send = d.rest.post;
  d.rest.post = async (path, options) => {
    if (path === Routes.threads(forum) && d.posts.size === 101) throw new Error('Disconnected');
    return send(path, options);
  };
  await expect(d.run()).rejects.toThrow('Disconnected');
  const [plan, ...staged] = d.posts.keys();
  expect(staged.length).toBe(100);
  const worker = await d.open(alice);
  await expect(forumCommand(worker, ['claim', '--ready', '--from', owner])).rejects.toThrow('No ready');
  d.rest.post = send;
  const published = await d.publish();
  expect(published.plan).toBe(plan!);
  expect(published.tasks.slice(0, 100).map(t => t.id)).toEqual(staged);
  expect(published.tasks.length).toBe(101);
  expect(d.posts.size).toBe(102);
  expect(await worker.inspect(staged[0]!)).toMatchObject({ state: 'ready' });
  expect(await worker.inspect(published.tasks[100]!.id)).toMatchObject({ state: 'ready' });
  expect(await d.publish()).toEqual(published);
}, 20000);

test('concurrent publishers with the same key cannot both release a plan from the visible directory', async () => {
  await using d = await setup();
  const send = d.rest.post; const both = Promise.withResolvers<void>();
  let plans = 0;
  d.rest.post = async (path, options) => {
    const value = await send(path, options);
    if (path === Routes.threads(forum) && plans < 2) {
      if (++plans === 2) both.resolve();
      await both.promise;
    }
    return value;
  };
  const results = await Promise.allSettled([d.run(), d.run()]);
  expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(0);
  const worker = await d.open(alice);
  await expect(forumCommand(worker, ['claim', '--ready', '--from', owner])).rejects.toThrow('No ready');
  await expect(d.run()).rejects.toThrow('Conflicting');
});

test('a cancelled gate and a changed earlier assignment stop recovery without publishing', async () => {
  for (const stop of ['cancel', 'assign']) {
    await using d = await setup();
    const send = d.rest.post;
    d.rest.post = async (path, options) => {
      const last = [...d.posts.keys()][2];
      if (last && path === Routes.channelMessages(last)) throw new Error('Paused');
      return send(path, options);
    };
    await expect(d.run()).rejects.toThrow('Paused');
    const [gate, first] = d.posts.keys();
    const agent = await d.open(owner);
    if (stop === 'cancel') await agent.change(gate!, '!cancel');
    else await agent.change(first!, '!assign <@' + bob + '>');
    d.rest.post = send;
    await expect(d.run()).rejects.toThrow();
    expect(d.posts.size).toBe(3);
    await expect((await d.open(bob)).change(first!, '!claim')).rejects.toThrow();
  }
});

test('the plan pilot reads only its three created posts even when its bot owns linked sessions', async () => {
  const d = discord();
  d.create('Linked', 'Private session', owner);
  d.create('Old', 'Archived', owner, { archived: true });
  const created: string[] = [];
  const trial = await planTrial(d.api(owner), forum, owner, id => created.push(id));
  expect(trial).toMatchObject({ messages: 12, writes: 12, interruptions: [7, 8], prematureClaimsDenied: 2, replayWrites: 0 });
  expect(created).toHaveLength(3);
  expect([...d.reads]).toEqual(created);
  await expect(planTrial(d.api(owner), forum, alice, id => created.push(id))).rejects.toThrow();
  expect(d.posts.size).toBe(5);
});

test('a delayed publisher that missed the entire release cannot activate a second copy', async () => {
  await using d = await setup();
  const send = d.rest.post;
  let creates = 0;
  d.rest.post = async (path, options) => {
    if (path === Routes.threads(forum) && ++creates === 2) {
      d.rest.post = send;
      await d.publish();
    }
    return send(path, options);
  };
  await expect(d.run()).rejects.toThrow();
  const worker = await d.open(alice);
  const ready = [];
  for (const id of d.posts.keys()) if ((await worker.inspect(id)).state === 'ready') ready.push(id);
  expect(ready).toHaveLength(1);
});
