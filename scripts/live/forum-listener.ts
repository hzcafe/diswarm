import assert from 'node:assert/strict';
import { ForumAgent } from '../../src/forum-agent.js';
import { nativeReply, type Respond } from '../../src/forum-native.js';
import { forumCommand } from '../../src/forum-cli.js';
import { alice, bob, discord, forum, guild, other, owner } from '../../test/fixtures/forum.js';
import { conversation } from '../forum-conversation.js';

async function run(harness: string) {
  const d = discord();
  const after = d.create('Old chat', 'Excluded by the start position', bob);
  d.create('Separate forum', 'Unrelated', bob, { parent: other });
  d.create('Member post', 'Unrelated', owner);
  const resolved = Array.from({ length: 242 }, () => {
    const id = d.create('Answered', 'Previous question', bob);
    d.send(id, alice, 'Closed', { message_reference: { message_id: id } });
    return id;
  });
  const member = d.api(bob); const worker = d.api(alice);
  const ask = member.post; const send = worker.post;
  const timings: Array<{ beforeHarnessMs: number; harnessMs: number; totalMs: number }> = [];
  let start = 0; let ready = 0; let finished = 0;
  member.post = (route, options) => {
    start = performance.now();
    return ask(route, options);
  };
  const timed: Respond = async (...args) => {
    ready = performance.now();
    const text = await nativeReply(...args);
    finished = performance.now();
    return text;
  };
  worker.post = async (route, options) => {
    const receipt = await send(route, options);
    timings.push({ beforeHarnessMs: Math.round(ready - start), harnessMs: Math.round(finished - ready),
      totalMs: Math.round(performance.now() - start) });
    return receipt;
  };
  const site = { rest: member, actor: bob, forum, guild };
  const trial = { mode: 'automatic' as const, worker: alice, timeoutMs: 100000, settleMs: 100, pollMs: 50 };
  const args = ['listen', harness, '--from-bot', bob, '--after', after, '--limit', '4', '--wait-seconds', '30'];
  const fetch = globalThis.fetch;
  globalThis.fetch = Object.assign(async (input: string | Request | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin !== 'https://cdn.discordapp.com') return fetch(input, init);
    const bytes = d.files.get(url.pathname.split('/')[3] ?? '');
    assert(bytes && !init?.headers);
    return new Response(new Uint8Array(bytes));
  }, fetch);
  try {
    const agent = await ForumAgent.connect(worker, forum);
    const [result, listener] = await Promise.all([
      conversation(site, trial, () => {}), forumCommand(agent, args, timed)
    ]);
    const { post, ids, turns } = result;
    const receipts = Array.from({ length: turns }, (_, i) => ({ post, input: ids[i * 2], reply: ids[i * 2 + 1] }));
    assert.deepEqual(listener, { me: alice, harness, receipts });
    const restart = await forumCommand(await d.open(alice), args.slice(0, -2));
    assert.deepEqual(restart, { me: alice, harness, receipts: [] });
    assert.deepEqual(d.reads, new Set([...resolved, post]));
    assert(resolved.every(id => d.posts.get(id)?.messages.length === 2));
    assert.equal(timings.length, turns);
    console.log(JSON.stringify({ harness, turns, timings, resolved: resolved.length, messages: ids.length, discord: 'simulated', restartReplies: 0, unrelatedReads: 0 }));
  } finally { globalThis.fetch = fetch; }
}

for (const harness of ['codex', 'claude']) await run(harness);
