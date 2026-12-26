import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { ForumAgent } from '../src/forum-agent.js';
import { forumCommand } from '../src/forum-cli.js';
import { alice, bob, discord, forum, owner } from '../test/fixtures/forum.js';

const requestMs = 5;
const base = 'f'.repeat(40);

// Each worker is waiting for the creator. Both filters see an empty queue in this fixture.
async function measure(count: number, focused: boolean) {
  const d = discord();
  let post = '';
  for (let i = 0; i < count; i++) {
    post = d.create('Receipt ' + i, '!task at ' + base);
    d.send(post, owner, '!claim');
    d.send(post, owner, '!block Which color?');
  }
  const api = d.api(alice); const { get } = api;
  const agent = await ForumAgent.connect(api, forum, d.now);
  let requests = 0;
  api.get = async (route, options) => {
    requests++;
    await sleep(requestMs);
    return get(route, options);
  };
  api.post = async () => { throw new Error('Unexpected claim'); };
  const args = ['work', 'codex', '--ready', '--from', owner, '--base', base, '--request', 'follow',
    '--reviewer', bob, '--path', 'receipt.txt', '--limit', '2'];
  if (focused) args.push('--post', post);
  const start = performance.now();
  const outcome = await forumCommand(agent, args, async () => { throw new Error('Unexpected model call'); });
  const ms = performance.now() - start;
  assert.deepEqual(outcome, { used: 0, reason: 'idle', receipts: [] });
  assert.equal(d.reads.size, focused ? 1 : count);
  assert(d.reads.has(post));
  assert.equal(requests, focused ? 2 : count + 2);
  return { ms, requests, histories: d.reads.size };
}

type Sample = Awaited<ReturnType<typeof measure>>;
const median = (samples: Sample[]) => samples.toSorted((a, b) => a.ms - b.ms)[Math.floor(samples.length / 2)]!;

await measure(1, true);
for (const posts of [1, 243]) {
  const all: Sample[] = []; const one: Sample[] = [];
  for (let i = 0; i < 11; i++) {
    if (i % 2 === 0) all.push(await measure(posts, false));
    one.push(await measure(posts, true));
    if (i % 2 !== 0) all.push(await measure(posts, false));
  }
  const queue = median(all); const focused = median(one);
  console.log(JSON.stringify({ posts, pairs: all.length, requestMs, queue, focused, ratio: queue.ms / focused.ms }));
}
