import assert from 'node:assert/strict';
import { forumCommand } from '../../src/forum-cli.js';
import { nativeReply, type Harness, type Respond } from '../../src/forum-native.js';
import { alice, discord, owner } from '../../test/fixtures/forum.js';

async function exercise(harness: Harness) {
  const d = discord();
  const initial = 'List the first 100 prime numbers separated by commas. Double-check the list. Reply with just the numbers.';
  const post = d.create('Stopped request', initial);
  const adjacent = d.create('Another conversation', 'Unrelated');
  const code = crypto.randomUUID().slice(0, 8);
  const args = ['listen', harness, '--from', owner, '--post', post, '--limit', '1'];
  let started = 0; let followUp = ''; let abortMs: number | undefined;
  const run: Respond = async (model, text, signal, pngs) => {
    assert(signal);
    if (++started === 1) {
      assert(text.includes(initial));
      const start = performance.now();
      const active = nativeReply(model, text, signal, pngs);
      signal.addEventListener('abort', () => { abortMs = Math.round(performance.now() - start); }, { once: true });
      d.send(post, owner, '!stop', { message_reference: { channel_id: post, message_id: post } });
      followUp = d.send(post, owner, 'Reply with exactly ' + code + ' and no other text.').id;
      return active;
    }
    assert.equal(started, 2);
    assert(text.includes(code) && !text.includes(initial) && !text.includes('!stop'));
    return nativeReply(model, text, signal, pngs);
  };
  const result = await forumCommand(await d.open(alice), [...args, '--wait-seconds', '30'], run);
  const rows = d.posts.get(post)!.messages;
  assert.equal(started, 2);
  assert.equal(rows.length, 4);
  const answer = rows[3]!;
  assert.equal(answer.author.id, alice);
  assert.equal(answer.content, code);
  assert.equal(answer.message_reference?.message_id, followUp);
  assert.deepEqual(result, { me: alice, harness, receipts: [{ post, input: followUp, reply: answer.id }] });
  const restart = await forumCommand(await d.open(alice), args, async () => { throw new Error('Unexpected restart turn'); });
  assert.deepEqual(restart, { me: alice, harness, receipts: [] });
  assert.deepEqual(d.reads, new Set([post]));
  assert.equal(d.posts.get(adjacent)?.messages.length, 1);
  console.log(JSON.stringify({ harness, discord: 'simulated', abortMs: abortMs ?? null,
    stoppedReplies: 0, followUps: 1, restartReplies: 0, unrelatedReads: 0 }));
}

await exercise('codex');
await exercise('claude');
