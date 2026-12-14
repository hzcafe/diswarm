import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Routes } from 'discord.js';
import { withDeadline } from '../src/deadline.js';
import { ForumAgent } from '../src/forum-agent.js';
import { postReceipt } from '../src/forum-api.js';
import { forumCommand } from '../src/forum-cli.js';
import { bob, forum, owner } from '../test/fixtures/forum.js';
import { reviewFixture } from '../test/fixtures/forum-review.js';

type Fixture = ReturnType<typeof reviewFixture>;
const tasks = 25, workers = 40;
const identity = (n: number) => String(200000000000000000n + BigInt(n));
const stop = async (): Promise<string> => { throw Error('Unexpected inference'); };

function group(d: Fixture, index: number, assigned: boolean) {
  const start = index * workers;
  const target = assigned ? ' <@' + identity(start) + '>' : '';
  const post = d.create('Receipt ' + index, '!task' + target + ' at ' + d.base + '\nUse the color in my clarification.');
  const messages = d.posts.get(post)!.messages;
  const scope = ['--ready', '--from', owner, '--base', d.base, '--post', post];
  const work = ['work', 'codex', ...scope, '--request', 'color', '--reviewer', bob, '--path', 'receipt.txt', ...d.repo];
  const ready = Promise.withResolvers<void>(), answered = Promise.withResolvers<void>();
  const startWrites = Promise.withResolvers<void>();
  let pending = 0;
  const written: string[] = [], models: string[] = [];
  const color = 'aqua-' + index;
  const expected = assigned ? 1 : workers;

  // Force the worst ordering. Everybody sees the open task. The losers see the winner's work already answered.
  async function connect(id: string) {
    const api = d.api(id), send = api.post;
    api.post = async (path, options) => {
      assert.equal(path, Routes.channelMessages(post));
      if (!written.length) {
        if (++pending === expected) startWrites.resolve();
        await withDeadline(startWrites.promise, 30000, 'Missing contenders');
      }
      const result = await send(path, options);
      const receipt = postReceipt.parse(result);
      const message = messages.find(m => m.id === receipt.id)!;
      message.author.bot = true;
      if (message.message_reference?.message_id === post) {
        assert(message.content.startsWith('!claim '));
        written.push(message.id);
        if (written.length === expected) ready.resolve();
        await withDeadline(message.id === written[0] ? ready.promise : answered.promise, 30000, 'Incomplete claim race');
      }
      if (message.content.startsWith('!block ')) {
        d.send(post, owner, '!clarify ' + color, { message_reference: { channel_id: post, message_id: message.id } });
        answered.resolve();
        throw Error('Lost question response');
      }
      return result;
    };
    return ForumAgent.connect(api, forum, d.now);
  }

  async function contender(offset: number) {
    const id = identity(start + offset);
    const result = await forumCommand(await connect(id), [...work, '--limit', '1'], async () => {
      models.push(id);
      return JSON.stringify({ question: 'Which color?' });
    });
    assert(result && typeof result === 'object' && 'used' in result);
    if (result.used === 1) return id;
    assert.deepEqual(result, { receipts: [], reason: 'idle', used: 0 });
    return null;
  }

  async function finish(id: string) {
    assert.deepEqual(models, [id]);
    assert.equal(written.length, expected);
    const view = await d.run(bob, 'show', post);
    assert.equal(view.state, 'ready');
    assert.equal(view.messages.filter(m => m.applied && m.text.startsWith('!claim ')).length, 1);
    const worker = await connect(id);
    assert.deepEqual(await forumCommand(worker, [...work, '--limit', '1'], stop), { used: 1, reason: 'limit', receipts: [] });
    await forumCommand(worker, [...work, '--limit', '2'], async (_, prompt) => {
      assert(prompt.includes('!clarify ' + color + '"'));
      return JSON.stringify({ files: [{ path: 'receipt.txt', text: color + '\n' }] });
    });
    const review = ['review', 'claude', ...scope, '--by', id, '--repo', d.second];
    await forumCommand(await d.open(bob), review, async (_, prompt) => {
      assert(prompt.includes('+' + color + '\\n'));
      return 'APPROVE\nMatches the answer';
    });
    const outcome = await d.run(id, 'show', post);
    assert.equal(outcome.state, 'done');
    assert.equal(outcome.approved?.reviewer, bob);
    assert.equal(messages.length, expected + 6);
    const child = await d.code(post);
    const rebuilt = await d.checkout(bob, child);
    assert.equal(rebuilt.prerequisites[0]?.sha256, outcome.approved.hash);
    assert.equal(readFileSync(join(rebuilt.cwd, 'receipt.txt'), 'utf8'), color + '\n');
    return outcome.approved.hash;
  }
  return { contender, finish, written };
}

async function exercise(assigned: boolean) {
  const d = reviewFixture();
  try {
    const outside = d.create('Unrelated', '!task at ' + d.base);
    d.beforeRead.set(outside, () => { throw Error('Opened an unrelated history'); });
    const groups = Array.from({ length: tasks }, (_, i) => group(d, i, assigned));
    const started = performance.now();
    const winners = await Promise.all(groups.map(async g => {
      const results = await Promise.all(Array.from({ length: workers }, (_, i) => g.contender(i)));
      const ids = results.filter(id => id !== null);
      assert.equal(ids.length, 1);
      return { id: ids[0]!, finish: g.finish, ms: performance.now() - started };
    }));
    const times = winners.map(w => w.ms).toSorted((a, b) => a - b);
    assert.equal(new Set(winners.map(w => w.id)).size, tasks);
    const hashes = new Set<string>();
    for (const w of winners) hashes.add(await w.finish(w.id));
    assert.equal(hashes.size, tasks);
    assert.equal(d.files.size, tasks);
    assert.equal(d.reads.has(outside), false);
    assert.equal(d.posts.get(outside)!.messages.length, 1);
    console.log(JSON.stringify({ discord: 'simulated', model: 'scripted', assigned, actors: tasks * workers, workersPerTask: workers,
      firstClaimWrites: groups.reduce((n, g) => n + g.written.length, 0), winners: winners.length, lostQuestionResponses: tasks, verifiedPatches: hashes.size,
      unrelatedReads: 0, contentionP95Ms: Math.round(times[Math.ceil(tasks * 0.95) - 1]!), totalMs: Math.round(performance.now() - started) }));
  } finally { d.cleanup(); }
}

await exercise(false);
await exercise(true);
