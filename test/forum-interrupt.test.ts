import { expect, test } from 'bun:test';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { Routes } from 'discord.js';
import { ForumAgent } from '../src/forum-agent.js';
import { forumCommand } from '../src/forum-cli.js';
import type { Respond } from '../src/forum-native.js';
import { alice, bob, discord, forum, guild, other, owner } from './fixtures/forum.js';
import { offlineWorker, slowDaemon } from './fixtures/forum-host.js';
import { reviewFixture } from './fixtures/forum-review.js';

const listen = (post: string) => ['listen', 'codex', '--post', post, '--from', owner, '--from', other];
const quote = (message_id: string) => ({ message_reference: { message_id } });
const empty = { me: alice, harness: 'codex', receipts: [] };
const unexpected: Respond = async () => { throw new Error('Unexpected model turn'); };

test('the author and creator can stop a specific pending chat input without closing the conversation', async () => {
  const d = discord();
  const post = d.create('Chat', 'First question');
  d.send(post, alice, 'First answer', quote(post));
  d.send(post, owner, '!stop', quote(post));
  const a = d.send(post, other, 'Withdraw this');
  const b = d.send(post, other, 'Also withdraw');
  d.send(post, other, '!stop', quote(a.id));
  d.send(post, owner, '!stop', quote(b.id));
  const current = d.send(post, owner, 'Keep this');
  const ref = { message_id: current.id };
  d.send(post, other, '!stop', quote(current.id));
  d.send(post, bob, '!stop', quote(current.id));
  d.send(post, owner, '!stop');
  d.send(post, owner, '!stop', { ...quote(current.id), edited_timestamp: 'late' });
  d.send(post, owner, '!stop', { ...quote(current.id), webhook_id: other });
  for (const invalid of [{ channel_id: other }, { guild_id: other }, { type: 1 }])
    {d.send(post, owner, '!stop', { message_reference: { ...ref, ...invalid } });}
  const result = await forumCommand(await d.open(alice), listen(post), async (_, text) => {
    expect(text).toContain('First question\nAssistant — First answer');
    expect(text).toContain('Keep this');
    expect(text).not.toContain('withdraw');
    expect(text).not.toContain('Withdraw');
    expect(text).not.toContain('!stop');
    return 'Done';
  });
  expect(result).toMatchObject({ receipts: [{ input: current.id }] });
  expect(await forumCommand(await d.open(alice), listen(post), unexpected)).toEqual(empty);
});

test('a stop arriving at delivery suppresses the late answer and a fresh process handles the follow-up', async () => {
  const d = discord();
  const post = d.create('Chat', 'Discard the unfinished work');
  const reply = { message_reference: { message_id: post, channel_id: post, guild_id: guild } };
  const first = await forumCommand(await d.open(alice), listen(post), async () => {
    d.send(post, owner, '!stop', reply);
    d.send(post, owner, 'Replace with aqua');
    return 'Too late';
  });
  expect(first).toEqual(empty);
  expect(d.posts.get(post)?.messages.map(m => m.content)).toEqual(['Discard the unfinished work', '!stop', 'Replace with aqua']);
  const later = await forumCommand(await d.open(alice), listen(post), async (_, text) => {
    expect(text).toContain('Replace with aqua');
    expect(text).not.toContain('Discard');
    return 'Aqua';
  });
  expect(later).toMatchObject({ receipts: [{ post }] });
});

test('the model finishing during a pending stop check cannot overtake the result of that read', async () => {
  const d = discord(); const api = d.api(alice);
  const post = d.create('Chat', 'Cancel me');
  const read = api.get;
  const checking = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let active = false; let pending = false; let overlaps = 0;
  api.get = async (path, opts) => {
    if (pending) overlaps++;
    if (active && path === Routes.channelMessages(post)) {
      active = false;
      pending = true;
      checking.resolve();
      await resume.promise;
      d.send(post, owner, '!stop', quote(post));
      pending = false;
    }
    return read(path, opts);
  };
  const worker = await ForumAgent.connect(api, forum, d.now);
  const result = await forumCommand(worker, listen(post), async () => {
    active = true;
    await checking.promise;
    setImmediate(() => resume.resolve());
    return 'Too late';
  });
  expect(result).toEqual(empty);
  expect(overlaps).toBe(0);
  expect(d.posts.get(post)?.messages.map(m => m.content)).toEqual(['Cancel me', '!stop']);
}, 15000);

test('local shutdown prevents inference, suppresses late replies, and interrupts a pending idle poll', async () => {
  const d = discord();
  const post = d.create('Chat', 'What color?');
  const worker = await d.open(alice);
  const stop = new AbortController();
  const result = forumCommand(worker, listen(post), async (_, _text, signal) => {
    stop.abort(new Error('Shutdown'));
    expect(signal?.aborted).toBe(true);
    return 'Late answer';
  }, stop.signal);
  await expect(result).rejects.toThrow('Shutdown');
  await expect(forumCommand(worker, listen(post), unexpected, stop.signal)).rejects.toThrow('Shutdown');
  expect(d.posts.get(post)?.messages).toHaveLength(1);
  d.send(post, alice, 'Answered', quote(post));
  const idle = new AbortController();
  const waiting = forumCommand(worker, [...listen(post), '--wait-seconds', '60'], unexpected, idle.signal);
  await Bun.sleep(20);
  idle.abort();
  await expect(waiting).rejects.toThrow();
});

function reviewScenario() {
  const d = reviewFixture();
  const post = d.create('Patch', '!task at ' + d.base + '\nUpdate receipt.txt');
  async function prepare() {
    await d.run(alice, 'claim', post);
    const { cwd } = await d.checkout(alice, post);
    return d.submit(post, d.patch(cwd, 'receipt.txt', 'aqua\n'));
  }
  return { ...d, post, prepare, [Symbol.dispose]: d.cleanup };
}

test('a running review aborts on lost access, discards a late result and can be retried from the same evidence', async () => {
  using d = reviewScenario();
  const item = await d.prepare();
  const args = ['review', 'claude', '--ready', '--post', d.post, '--from', owner, '--by', alice, '--base', d.base, '--repo', d.second];
  const neighbor = d.create('Unrelated', '!task at ' + d.base);
  let checks = 0;
  const result = forumCommand(await d.open(bob), args, async (_, _prompt, signal) => {
    d.beforeRead.set(d.post, () => {
      checks++;
      throw Object.assign(new Error('Access revoked'), { status: 403 });
    });
    await new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), { once: true }));
    return 'APPROVE\nToo late';
  });
  await expect(result).rejects.toThrow('Access revoked');
  expect(checks).toBe(1);
  d.beforeRead.clear();
  expect(d.posts.get(d.post)?.messages).toHaveLength(3);
  const verified = await forumCommand(await d.open(bob), args, async () => 'APPROVE\nVerified');
  expect(verified).toMatchObject({ state: 'done', approved: { message: item.revision, hash: item.review?.hash } });
  expect(d.reads.has(neighbor)).toBe(false);
}, 20000);

test.each(['!cancel', '!stop', 'SIGTERM'] as const)('the CLI stops just its active Codex turn on %s and preserves the post', async action => {
  using d = reviewScenario();
  const review = action === '!cancel';
  const post = review ? d.post : d.create('Chat', 'Initial question');
  const args = review ? ['review', 'codex', post, (await d.prepare()).revision, '--repo', d.second] : listen(post);
  const bot = review ? bob : alice;
  const files = Object.fromEntries([...d.files].map(([id, bytes]) => [id, bytes.toString('base64')]));
  const neighbor = d.create('Another post', 'Leave me alone');
  const neighbors = [d.posts.get(neighbor)!.thread];
  const initial = { ...d.posts.get(post), bot, files, neighbors, confirm: true };
  await using daemon = slowDaemon(d.dir);
  const { child, remote } = offlineWorker(d.dir, initial, args);
  try {
    await Promise.race([daemon.started, child.exited]);
    if (action === 'SIGTERM') {
      if (child.exitCode === null) child.kill(action);
    } else {
      d.send(post, owner, action, review ? {} : { message_reference: { message_id: post } });
      writeFileSync(remote + '.new', JSON.stringify(initial));
      renameSync(remote + '.new', remote);
    }
    const exit = await child.exited;
    const stderr = await new Response(child.stderr).text();
    expect(daemon.interrupts).toEqual([{ threadId: 'ephemeral', turnId: 'running' }]);
    const after = JSON.parse(readFileSync(remote, 'utf8'));
    expect(after).toEqual(initial);
    expect(after.messages.some((m: { author: { id: string } }) => m.author.id === bot)).toBe(false);
    if (review) {
      expect(exit).toBe(1);
      expect(stderr).toContain('Review unavailable');
      expect((await d.run(alice, 'show', post)).state).toBe('cancelled');
    } else {
      expect(stderr).toBe('');
      expect(exit).toBe(action === 'SIGTERM' ? 143 : 0);
      expect(await new Response(child.stdout).json()).toMatchObject(action === 'SIGTERM' ? { interrupted: action } : empty);
    }
  } finally {
    if (child.exitCode === null) child.kill();
    await child.exited;
  }
}, 25000);
