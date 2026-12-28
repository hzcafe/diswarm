import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { sha256Json } from '../src/digest.js';
import { ForumAgent } from '../src/forum-agent.js';
import { forumCommand } from '../src/forum-cli.js';
import { respondOnce } from '../src/forum-listen.js';
import type { Respond } from '../src/forum-native.js';
import { compareIds } from '../src/forum-task.js';
import { alice, discord, forum, owner } from '../test/fixtures/forum.js';

function backlog(count: number) {
  const d = discord();
  d.advance(Date.UTC(2026, 0) - d.now());
  const after = d.create('Outside', 'Older conversation');
  for (let i = 1; i < count; i++) {
    const post = d.create('Resolved', 'Earlier question ' + i);
    d.send(post, alice, 'Earlier answer', { message_reference: { message_id: post } });
  }
  const post = d.create('Preview', 'Which color?');
  return { d, after, post };
}

// The original --after loop opened every eligible conversation in order until one produced a reply.
async function sequential(agent: ForumAgent, after: string, respond: Respond) {
  const options = { after, actors: new Set([owner]), bot: false, harness: 'codex' as const, limit: 1, seconds: 0 };
  for (const t of await agent.threads(false)) {
    if (t.thread_metadata?.archived || !options.actors.has(t.owner_id) || compareIds(t.id, after) <= 0) continue;
    const receipt = await respondOnce(agent, t.id, options, respond);
    if (receipt) return { me: agent.me, harness: options.harness, receipts: [receipt] };
  }
  throw new Error('No answer');
}

async function measure(count: number, serial: boolean) {
  const { d, after, post } = backlog(count);
  const api = d.api(alice); const { get, post: send } = api;
  const agent = await ForumAgent.connect(api, forum, d.now);
  let peak = 0; let active = 0; let reads = 0; let writes = 0; let calls = 0; let promptMs = 0;
  api.get = async (route, options) => {
    reads++;
    peak = Math.max(peak, ++active);
    try { await sleep(5); return await get(route, options); }
    finally { active--; }
  };
  api.post = async (route, options) => {
    writes++;
    await sleep(5);
    return send(route, options);
  };
  const start = performance.now();
  const respond: Respond = async (_, prompt) => {
    promptMs = performance.now() - start;
    calls++;
    assert.equal(prompt, 'Reply to the last user message in this conversation.\nUser ' + owner + ' — Which color?');
    return 'Aqua';
  };
  const result = serial ? await sequential(agent, after, respond) :
    await forumCommand(agent, ['listen', 'codex', '--from', owner, '--after', after, '--limit', '1'], respond);
  const ms = performance.now() - start;
  assert.equal(calls, 1);
  assert.equal(writes, 1);
  const reply = d.posts.get(post)!.messages.at(-1)!;
  assert.equal(reply.content, 'Aqua');
  assert.equal(reply.message_reference?.message_id, post);
  assert.deepEqual(result, { me: alice, harness: 'codex', receipts: [{ post, input: post, reply: reply.id }] });
  return { promptMs, ms, peak, reads, writes, digest: sha256Json([result, reply]) };
}

type Sample = Awaited<ReturnType<typeof measure>>;
const median = (samples: Sample[]) => samples.toSorted((a, b) => a.ms - b.ms)[1]!;

await measure(1, false);
for (const posts of [1, 243]) {
  const before: Sample[] = []; const after: Sample[] = [];
  for (let i = 0; i < 3; i++) {
    if (i % 2 === 0) before.push(await measure(posts, true));
    after.push(await measure(posts, false));
    if (i % 2 !== 0) before.push(await measure(posts, true));
  }
  const serial = median(before); const concurrent = median(after);
  for (const sample of [...before, ...after]) assert.equal(sample.digest, serial.digest);
  assert(concurrent.reads <= serial.reads);
  const speedup = serial.ms / concurrent.ms;
  console.log(JSON.stringify({ posts, requestMs: 5, model: 'fixture', pairs: before.length, serial, concurrent, speedup }));
  console.log(`First reply (${posts} ${posts === 1 ? 'post' : 'posts'}, scripted model, median) ${serial.ms.toFixed(1)} ms → ${concurrent.ms.toFixed(1)} ms (${speedup.toFixed(2)}×)`);
}
