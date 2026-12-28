import { expect, test } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ForumAgent } from '../src/forum-agent.js';
import { forumCommand } from '../src/forum-cli.js';
import type { Respond } from '../src/forum-native.js';
import { alice, bob, forum, other, owner } from './fixtures/forum.js';
import { offlineWorker, slowDaemon } from './fixtures/forum-host.js';
import { reviewFixture } from './fixtures/forum-review.js';

const patch = JSON.stringify({ files: [{ path: 'receipt.txt', text: 'aqua\n' }] });
const question = JSON.stringify({ question: 'Which color?' });
const pickup = ['--ready', '--request', 'receipt', '--lease-seconds', '30'];
const unexpected = async (): Promise<string> => { throw new Error('Unexpected model turn'); };

function fixture() {
  const d = reviewFixture();
  const post = d.create('Receipt', '!task at ' + d.base + '\nUpdate receipt.txt');
  const { thread, messages } = d.posts.get(post)!;
  const api = d.api(alice);
  const scope = ['work', 'codex', '--from', owner, '--base', d.base, '--reviewer', bob, '--path', 'receipt.txt', ...d.repo];
  const runWork = async (args: string[], respond: Respond, signal?: AbortSignal) =>
    forumCommand(await ForumAgent.connect(api, forum, d.now), [...scope, ...args], respond, signal);
  const claim = async () => {
    const held = await d.run(alice, 'claim', post, '--lease-seconds', '30');
    return [post, '--claim', held.revision];
  };
  const controls = () => messages.map(m => m.content.split(' ')[0]);
  return { ...d, post, thread, messages, api, scope, runWork, claim, controls, [Symbol.dispose]: d.cleanup };
}

test('renewal during inference keeps the original lease and drains before a patch or question', async () => {
  using d = fixture();
  const original = await d.claim();
  const renewing = Promise.withResolvers<void>(); const deliver = Promise.withResolvers<void>();
  const post = d.api.post;
  d.api.post = async (route, options) => {
    if ((options?.body as { content: string } | undefined)?.content === '!renew') {
      renewing.resolve();
      await deliver.promise;
    }
    return post(route, options);
  };
  d.advance(9500);
  const running = d.runWork(original, async () => {
    d.advance(550);
    await renewing.promise;
    return question;
  });
  await renewing.promise;
  try {
    await Bun.sleep(50);
    expect(d.controls()).toEqual(['!task', '!claim']);
  } finally { deliver.resolve(); }
  expect(await running).toMatchObject({ state: 'blocked', question: 'Which color?' });
  expect(d.controls()).toEqual(['!task', '!claim', '!renew', '!block']);
  expect(d.messages.at(-1)?.message_reference?.message_id).toBe(d.messages.at(-2)?.id);
  d.send(d.post, owner, 'Aqua');
  d.send(d.post, owner, '!resume');
  const second = await d.claim();
  d.advance(15000);
  expect(await d.runWork(second, async () => {
    const fresh = await d.run(bob, 'show', d.post);
    expect(fresh.lease?.id).toBe(second[2]);
    expect(fresh.revision).not.toBe(second[2]!);
    d.advance(16000);
    await expect(d.run(other, 'claim', d.post)).rejects.toThrow();
    return patch;
  })).toMatchObject({ state: 'review', review: { reviewer: bob } });
  expect(d.controls().slice(-3)).toEqual(['!claim', '!renew', '!submit']);
  expect(d.files.size).toBe(1);
}, 30000);

test('a controlled lease survives a lost renewal receipt and a worker restart', async () => {
  using d = fixture();
  const send = d.api.post;
  d.api.post = async (route, options) => {
    const result = await send(route, options);
    if (d.messages.at(-1)?.content === '!renew') throw new Error('Lost renewal receipt');
    return result;
  };
  await expect(d.runWork([...pickup.slice(0, -1), '29'], unexpected)).rejects.toThrow('30 to 3600');
  await expect(d.runWork(pickup, async () => { throw new Error('Crashed'); })).rejects.toThrow('Crashed');
  expect(d.messages[1]?.content).toStartWith('!claim 30 ');
  const id = d.messages[1]!.id;
  d.advance(11000);
  await expect(d.runWork(pickup, async () => { throw new Error('Crashed again'); })).rejects.toThrow('Crashed again');
  expect(d.controls()).toEqual(['!task', '!claim', '!renew']);
  d.advance(20000);
  await expect(d.runWork([d.post, '--claim', id, '--lease-seconds', '31'], unexpected)).rejects.toThrow('diswarm');
  const result = await d.runWork(pickup, async () => {
    const fresh = await d.run(alice, 'renew', d.post, '--claim', id, '--lease-seconds', '600');
    expect(fresh.lease).toMatchObject({ id, seconds: 600 });
    return patch;
  });
  expect(result).toMatchObject({ state: 'review', holder: alice });
  await expect(d.runWork(pickup, unexpected)).rejects.toThrow('already ran');
  expect(d.controls()).toEqual(['!task', '!claim', '!renew', '!renew', '!renew', '!submit']);
}, 30000);

test.each(['cancel', 'same bot', 'reassigned', 'archived', 'revoked', 'brief changed'])(
  'Discord stops the running model on %s and discards even a late success', async event => {
    using d = fixture();
    const held = await d.claim();
    d.advance(9700);
    let aborted = false;
    const run = d.runWork(held, async (_, __, signal) => {
      if (!signal) throw new Error('Missing turn signal');
      if (event === 'cancel') d.send(d.post, owner, '!cancel');
      if (event === 'same bot') {
        d.send(d.post, owner, '!release');
        await d.claim();
      }
      if (event === 'reassigned') d.send(d.post, owner, '!assign <@' + bob + '>');
      if (event === 'archived') d.thread.thread_metadata.archived = true;
      if (event === 'revoked') d.beforeRead.set(d.post, () => { throw Object.assign(new Error('Denied'), { status: 403 }); });
      if (event === 'brief changed') d.send(d.post, owner, 'Wait for a new spec.');
      await new Promise<void>(resolve => signal.addEventListener('abort', () => { aborted = true; resolve(); }, { once: true }));
      return patch;
    });
    await expect(run).rejects.toThrow(/stale|changed|scope|denied/i);
    expect(aborted).toBe(true);
    expect(d.files.size).toBe(0);
    expect(d.messages.filter(m => m.author.id === alice && !m.content.startsWith('!claim'))).toHaveLength(0);
  }, 10000);

test('an interrupted wait takes no work, and a stopped worker leaves a replacement lease untouched', async () => {
  using d = fixture();
  const stop = new AbortController();
  const fetching = Promise.withResolvers<void>();
  const get = d.api.get;
  d.api.get = async (path, options) => {
    if (path.includes('threads/active')) fetching.resolve();
    return get(path, options);
  };
  const waiting = d.runWork([...pickup, '--wait-seconds', '30'], unexpected, stop.signal);
  await fetching.promise;
  stop.abort(new Error('Interrupted'));
  await expect(waiting).rejects.toThrow('Interrupted');
  expect(d.controls()).toEqual(['!task']);
  const held = await d.claim();
  const quit = new AbortController();
  await expect(d.runWork(held, async () => {
    d.send(d.post, owner, '!release');
    await d.claim();
    quit.abort(new Error('Shutdown'));
    return patch;
  }, quit.signal)).rejects.toThrow('stale');
  expect(d.controls()).toEqual(['!task', '!claim', '!release', '!claim']);
});

test.each(['SIGINT', 'SIGTERM', '!cancel'] as const)('the actual work CLI handles %s by stopping only its own turn', async signal => {
  using d = fixture();
  await using daemon = slowDaemon(d.dir);
  const initial = { ...d.posts.get(d.post), bot: alice, confirm: true, files: {} };
  const { child, remote } = offlineWorker(d.dir, initial, [...d.scope, ...pickup]);
  try {
    await Promise.race([daemon.started, child.exited]);
    if (signal === '!cancel') {
      const state = JSON.parse(readFileSync(remote, 'utf8'));
      d.posts.set(d.post, state);
      d.advance(1);
      d.send(d.post, owner, '!cancel');
      writeFileSync(remote, JSON.stringify(state));
    } else if (child.exitCode === null) child.kill(signal);
    const code = await child.exited;
    const stderr = await new Response(child.stderr).text();
    if (signal === '!cancel') {
      expect(code).toBe(1);
      expect(stderr).toContain('stale');
    } else {
      expect(stderr).toBe('');
      expect(code).toBe(signal === 'SIGINT' ? 130 : 143);
      expect(await new Response(child.stdout).json()).toMatchObject({
        interrupted: signal, message: expect.stringContaining('Released task ' + d.post)
      });
    }
    expect(daemon.interrupts).toEqual([{ threadId: 'ephemeral', turnId: 'running' }]);
    const saved = JSON.parse(readFileSync(remote, 'utf8'));
    d.posts.set(d.post, saved);
    d.advance(1);
    const fresh = await d.run(bob, 'show', d.post);
    expect(saved.files).toEqual({});
    await expect(d.runWork(pickup, unexpected)).rejects.toThrow('already ran');
    if (signal === '!cancel') {
      expect(fresh.state).toBe('cancelled');
      expect(fresh.messages.map(m => m.text.split(' ')[0])).toEqual(['!task', '!claim', '!cancel']);
      await expect(d.run(bob, 'claim', d.post)).rejects.toThrow('unavailable');
    } else {
      expect(fresh.state).toBe('ready');
      expect(fresh.messages.map(m => m.text.split(' ')[0])).toEqual(['!task', '!claim', '!release']);
      expect(fresh.messages[2]?.replyTo).toBe(fresh.messages[1]!.id);
      expect((await d.run(bob, 'claim', d.post)).holder).toBe(bob);
    }
  } finally {
    if (child.exitCode === null) child.kill();
    await child.exited;
  }
}, 20000);

test('a renewal already due on arrival stops the worker without a loop of controls', async () => {
  using d = fixture();
  const held = await d.claim();
  const post = d.api.post;
  d.advance(12000);
  let sends = 0;
  d.api.post = async (route, options) => {
    if (++sends > 1) throw new Error('Unexpected second write');
    const reply = await post(route, options);
    d.advance(11000);
    return reply;
  };
  await expect(d.runWork(held, unexpected)).rejects.toThrow('overdue');
  expect(sends).toBe(1);
  expect(d.controls()).toEqual(['!task', '!claim', '!renew']);
});

test('local expiry interrupts a model while the renewal receipt is still in flight', async () => {
  using d = fixture();
  const held = await d.claim();
  const receipt = Promise.withResolvers<void>();
  const post = d.api.post;
  d.api.post = async (route, options) => {
    const result = await post(route, options);
    await receipt.promise;
    return result;
  };
  d.advance(28500);
  let stopped = false;
  const run = d.runWork(held, async (_, __, signal) => {
    if (!signal) throw new Error('Missing signal');
    await new Promise<void>(resolve => signal.addEventListener('abort', () => {
      stopped = true;
      receipt.resolve();
      resolve();
    }, { once: true }));
    return patch;
  });
  const timeout = setTimeout(() => receipt.resolve(), 5000);
  try {
    await expect(run).rejects.toThrow('lease expired');
    expect(stopped).toBe(true);
    expect(d.controls()).toEqual(['!task', '!claim', '!renew']);
    expect(d.files.size).toBe(0);
  } finally { clearTimeout(timeout); }
}, 10000);

test('a worker stop aborts the active Claude SDK query', () => {
  const offline = join(import.meta.dir, 'no-network.ts');
  const probe = join(import.meta.dir, 'fixtures/forum-abort.ts');
  const result = Bun.spawnSync([process.execPath, '--preload', offline, probe], {
    env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR }, timeout: 5000
  });
  expect(result.stderr.toString()).toBe('');
  expect(result.exitCode).toBe(0);
});
