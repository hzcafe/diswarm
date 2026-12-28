import { afterEach, expect, test } from 'bun:test';
import { ChannelType, Routes } from 'discord.js';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ForumAgent } from '../src/forum-agent.js';
import { forumCommand } from '../src/forum-cli.js';
import { alice, bob, discord, forum, guild, other, owner } from './fixtures/forum.js';

const dirs: string[] = [];
afterEach(() => { for (const path of dirs.splice(0)) rmSync(path, { recursive: true, force: true }); });

function fixture() {
  const d = discord();
  const dir = mkdtempSync(join(tmpdir(), 'activity-'));
  dirs.push(dir);
  const path = join(dir, 'worker.sqlite');
  const state = ['--state', path];
  const read = (...args: string[]) => d.run(alice, 'activity', ...state, ...args);
  const ack = (receipt: string | null) => d.run(alice, 'ack', receipt!, ...state);
  const watch = (post: string, mode: string) => d.run(alice, 'watch', post, mode, ...state);
  return { ...d, dir, path, state, read, ack, watch };
}

test('each acknowledged page survives a restart, late arrivals and a lost acknowledgement', async () => {
  const d = fixture();
  const post = d.create('Work', 'Hello <@' + alice + '>');
  d.create('Unrelated', 'for someone else');
  const second = d.send(post, owner, 'Another question', { mentions: [{ id: alice }] });
  const one = await d.read('--limit', '1');
  expect(one).toMatchObject({ more: true, items: [{ post, reason: 'mention', id: post }] });
  expect(one.receipt).toBeTruthy();
  expect(await d.read('--limit', '1')).toEqual(one);
  const late = d.send(post, owner, 'Third <@!' + alice + '>');
  await expect(d.ack('incorrect')).rejects.toThrow('stale');
  await d.ack(one.receipt);
  const two = await d.read();
  expect(two.items.map(i => i.id)).toEqual([second.id, late.id]);
  expect(await d.ack(one.receipt)).toMatchObject({ acknowledged: true });
  expect(await d.read()).toEqual(two);
  await d.ack(two.receipt);
  await expect(d.ack(one.receipt)).rejects.toThrow('stale');
  expect(await d.read()).toMatchObject({ receipt: null, more: false, items: [] });
});

test('assignment, a prerequisite completed elsewhere, a question and a reassignment reach the right worker', async () => {
  const d = fixture();
  const first = d.create('Build', '!task');
  const post = d.create('Publish', '!task <@' + alice + '> after <#' + first + '>\nCheck mobile');
  const waiting = await d.read();
  expect(waiting.items).toMatchObject([{ reason: 'task', post, task: { state: 'waiting', waitingFor: [first] } }]);
  await d.ack(waiting.receipt);
  await d.run(bob, 'claim', first);
  await d.run(bob, 'done', first, 'OK');
  const ready = await d.read();
  expect(ready.items).toMatchObject([{ reason: 'task', post, task: { state: 'ready' } }]);
  await d.ack(ready.receipt);
  await d.run(alice, 'claim', post);
  await d.run(alice, 'block', post, 'Which color?');
  expect((await d.read()).items).toEqual([]);
  const reply = d.send(post, owner, 'Aqua please');
  d.send(post, owner, '!resume');
  const decision = await d.read();
  expect(decision.items).toMatchObject([{ id: reply.id, reason: 'following' }, { reason: 'task', task: { state: 'claimed' } }]);
  await d.ack(decision.receipt);
  d.send(post, owner, '!assign <@' + bob + '>');
  const moved = await d.read();
  expect(moved.items).toMatchObject([{ post, task: { assignee: bob } }]);
  await d.ack(moved.receipt);
  expect((await d.read()).items).toEqual([]);
  await expect(d.run(alice, 'claim', post)).rejects.toThrow('unavailable');
});

test('following starts at a captured post boundary, survives retries and preserves direct attention during mute', async () => {
  const d = fixture();
  const post = d.create('Design', 'Banner');
  const old = d.send(post, owner, 'Old reply');
  const start = await d.watch(post, 'follow');
  expect(start.after).toBe(old.id);
  const first = d.send(post, owner, 'New reply');
  expect(await d.watch(post, 'follow')).toEqual(start);
  const page = await d.read();
  expect(page.items).toMatchObject([{ id: first.id, reason: 'following' }]);
  await d.ack(page.receipt);
  await d.watch(post, 'mute');
  const own = await d.run(alice, 'post', post, 'I joined');
  d.send(post, owner, 'Background');
  const mention = d.send(post, owner, 'Hey <@' + alice + '>');
  const quoted = d.send(post, owner, 'Thoughts?', { message_reference: { message_id: own.id } });
  const direct = await d.read();
  expect(direct.items.map(m => [m.id, m.reason])).toEqual([[mention.id, 'mention'], [quoted.id, 'reply']]);
  await d.ack(direct.receipt);
  await d.watch(post, 'auto');
  const next = d.send(post, owner, 'More');
  expect((await d.read()).items.map(i => i.id)).toEqual([next.id]);
});

test('forwards and foreign references neither bypass mute nor enter the direct reply Inbox', async () => {
  const d = fixture();
  const post = d.create('Design', 'Banner');
  const own = await d.run(alice, 'post', post, 'Ready');
  await d.watch(post, 'mute');
  for (const invalid of [{ type: 1 }, { guild_id: other }, { channel_id: other }])
    {d.send(post, owner, 'Forward', { message_reference: { message_id: own.id, ...invalid } });}
  const history = await d.run(alice, 'history', post, own.id);
  expect(history.messages.map(m => m.replyTo)).toEqual([undefined, undefined, undefined]);
  d.send(post, owner, 'Webhook', { webhook_id: other, message_reference: { message_id: own.id } });
  expect((await d.read()).items).toEqual([]);
  expect((await d.run(alice, 'inbox')).items).toEqual([]);
  const direct = d.send(post, owner, 'Reply', { message_reference: { message_id: own.id, guild_id: guild, channel_id: post } });
  expect((await d.read()).items.map(m => m.id)).toEqual([direct.id]);
  expect((await d.run(alice, 'inbox')).items[0]!.messages.map(m => m.id)).toEqual([direct.id]);
});

test('a forward or wrong guild cannot confirm a sent answer or recover one on restart', async () => {
  for (const invalid of [{ type: 1 }, { guild_id: other }, { channel_id: other }]) {
    const d = discord(); const api = d.api(alice);
    const post = d.create('Design', 'Color?');
    const send = api.post;
    api.post = async (route, opts) => {
      const message = await send(route, opts);
      Object.assign(d.posts.get(post)!.messages.at(-1)!.message_reference!, invalid);
      return message;
    };
    const worker = await ForumAgent.connect(api, forum);
    await expect(worker.answer(post, post, 'Aqua')).rejects.toThrow('confirm');
    const answer = await d.run(alice, 'answer', post, post, 'Aqua');
    expect(answer.id).not.toBe(d.posts.get(post)!.messages[1]!.id);
    expect(await d.run(alice, 'answer', post, post, 'Aqua')).toEqual(answer);
  }
});

test('a stale scan cannot commit after a second local reader advances the checkpoint', async () => {
  const d = fixture();
  const post = d.create('Chat', 'Hello <@' + alice + '>');
  const page = await d.read();
  const api = d.api(alice);
  const get = api.get;
  api.get = async (route, options) => {
    if (route === Routes.channelMessages(post)) await d.ack(page.receipt);
    return get(route, options);
  };
  await expect(forumCommand(await ForumAgent.connect(api, forum), ['activity', ...d.state])).rejects.toThrow('changed during this read');
  expect((await d.read()).items).toEqual([]);
});

test('an edit or deletion stays visible after acknowledgement, while refreshed attachment signatures are ignored', async () => {
  const d = fixture();
  const post = d.create('Design', 'Start');
  const url = 'https://cdn.discordapp.com/attachments/' + post + '/' + owner + '/receipt.patch?hm=secret';
  const file = { type: 13, size: 1, name: 'receipt.patch', file: { attachment_id: owner, url } };
  const reply = d.send(post, owner, 'Sensitive draft <@' + alice + '>', { components: [file] });
  const first = await d.read();
  expect(first.items[0]!.message!.files[0]!.name).toBe('receipt.patch');
  file.file.url = url.replace('secret', 'renewed');
  expect((await d.read()).receipt).toBe(first.receipt);
  await d.ack(first.receipt);
  expect((await d.read()).items).toEqual([]);
  reply.content = 'Corrected with no mention';
  reply.edited_timestamp = new Date().toISOString();
  const changed = await d.read();
  expect(changed.items).toMatchObject([{ reason: 'edited', message: { text: reply.content } }]);
  await d.ack(changed.receipt);
  d.posts.get(post)!.messages.pop();
  const deleted = await d.read();
  expect(deleted.items).toEqual([{ reason: 'deleted', post, id: reply.id, version: null }]);
  await d.ack(deleted.receipt);
  expect((await d.read()).items).toEqual([]);
  const bytes = readFileSync(d.path);
  for (const text of ['Sensitive draft', 'Corrected', 'receipt.patch', 'cdn.discordapp.com', 'renewed'])
    {expect(bytes.includes(text)).toBe(false);}
});

test('an unreadable post retains its place, even when a newer post is acknowledged first', async () => {
  const d = fixture();
  const hidden = d.create('Lost permission', 'Secret <@' + alice + '>');
  const offered = await d.read();
  const newer = d.create('Public', 'Question <@' + alice + '>');
  expect((await d.read()).receipt).toBe(offered.receipt);
  d.beforeRead.set(hidden, () => { throw Object.assign(new Error('denied'), { status: 403 }); });
  const page = await d.read();
  expect(page.unavailable).toEqual([hidden]);
  expect(page.items.map(i => i.id)).toEqual([newer]);
  expect(JSON.stringify(page)).not.toContain('Secret');
  await expect(d.ack(offered.receipt)).rejects.toThrow('stale');
  await d.ack(page.receipt);
  d.beforeRead.set(hidden, () => { throw Object.assign(new Error('busy'), { status: 503 }); });
  await expect(d.read()).rejects.toThrow('busy');
  d.beforeRead.clear();
  const again = await d.read();
  expect(again.items.map(i => i.id)).toEqual([hidden]);
  expect(again.receipt).not.toBe(offered.receipt);
  await d.ack(again.receipt);
  expect((await d.read()).items).toEqual([]);
});

test('checkpoints bind the audience, filters and bot, and reject shared files, links and invalid commands', async () => {
  const d = fixture();
  const post = d.create('Archived', 'Hello', owner, { archived: true });
  const page = await d.read('--archived', '--all');
  expect(page.items.map(i => i.post)).toEqual([post]);
  expect(statSync(d.path).mode & 0o777).toBe(0o600);
  await expect(d.read('--all')).rejects.toThrow('filter');
  await expect(d.read('--archived')).rejects.toThrow('filter');
  await expect(d.run(bob, 'ack', page.receipt!, ...d.state)).rejects.toThrow('another bot or forum');
  await expect(d.run(bob, 'activity', ...d.state)).rejects.toThrow('another bot or forum');
  await expect(d.watch(post, 'unknown')).rejects.toThrow('diswarm agent');
  await expect(d.read('--limit', '0')).rejects.toThrow('diswarm agent');
  await expect(d.read('--wait-seconds', '-1')).rejects.toThrow();
  await expect(d.run(alice, 'activity')).rejects.toThrow('diswarm agent');
  const link = join(d.dir, 'link');
  symlinkSync(d.path, link);
  await expect(d.run(alice, 'activity', '--state', link)).rejects.toThrow();
  chmodSync(d.path, 0o644);
  await expect(d.ack(page.receipt)).rejects.toThrow('private');
  chmodSync(d.path, 0o600);
  await d.ack(page.receipt);
  const token = join(d.dir, 'token');
  writeFileSync(token, 'unchanged private token', { mode: 0o600 });
  await expect(d.run(alice, 'activity', '--state', token)).rejects.toThrow();
  expect(readFileSync(token, 'utf8')).toBe('unchanged private token');
});

test('a restarted worker recovers an exact answer after losing the write receipt and refuses a second answer', async () => {
  const d = fixture();
  const post = d.create('Preview', 'What color? <@' + alice + '>');
  const page = await d.read();
  const api = d.api(alice);
  const send = api.post;
  let sent = 0;
  api.post = async (route, options) => {
    expect(options?.body).toMatchObject({ enforce_nonce: true,
      message_reference: { channel_id: post, message_id: post, fail_if_not_exists: true } });
    await send(route, options);
    sent++;
    throw new Error('Lost Discord response');
  };
  const args = [post, post, 'Aqua', '--version', page.items[0]!.version!];
  const receipt = await forumCommand(await ForumAgent.connect(api, forum), ['answer', ...args]);
  expect(sent).toBe(1);
  expect(await d.read()).toEqual(page);
  expect(receipt).toEqual(await d.run(alice, 'answer', ...args));
  await expect(d.run(alice, 'answer', post, post, 'White')).rejects.toThrow('already answered');
  await expect(d.run(alice, 'answer', post, post, '!claim')).rejects.toThrow('task command');
  const messages = d.posts.get(post)!.messages;
  expect(messages).toHaveLength(2);
  await expect(d.run(alice, 'answer', post, messages[1]!.id, 'Echo')).rejects.toThrow('incoming');
  await d.ack(page.receipt);
  expect((await d.read()).items).toEqual([]);
});

test('an edit before the reply invalidates the input version and pending page without losing the new request', async () => {
  const d = fixture();
  const post = d.create('Preview', 'What color? <@' + alice + '>');
  const page = await d.read();
  const rows = d.posts.get(post)!.messages;
  rows[0]!.content = 'Wrong question, how wide? <@' + alice + '>';
  await expect(d.run(alice, 'answer', post, post, 'Aqua', '--version', page.items[0]!.version!)).rejects.toThrow('changed');
  const updated = await d.read();
  expect(updated.items[0]!.message!.text).toBe(rows[0]!.content);
  await expect(d.ack(page.receipt)).rejects.toThrow('stale');
  expect(rows).toHaveLength(1);
  d.send(post, bob, 'Webhook', { webhook_id: other });
  await expect(d.run(alice, 'answer', post, rows[1]!.id, 'ignore')).rejects.toThrow('incoming');
  await d.ack(updated.receipt);
  expect((await d.read()).items).toEqual([]);
});

test('an idle wait checks thread heads cheaply and reconciles an edit before returning', async () => {
  const d = fixture();
  const post = d.create('Preview', 'Unaddressed discussion');
  const api = d.api(alice);
  const get = api.get;
  let pages = 0; let lists = 0;
  api.get = async (route, options) => {
    if (route === Routes.guildActiveThreads(guild)) lists++;
    const response = await get(route, options);
    if (route === Routes.channelMessages(post) && ++pages === 1) {
      const original = structuredClone(response);
      const starter = d.posts.get(post)!.messages[0]!;
      starter.content += ' <@' + alice + '>';
      starter.edited_timestamp = new Date().toISOString();
      return original;
    }
    return response;
  };
  const worker = await ForumAgent.connect(api, forum);
  const page = await forumCommand(worker, ['activity', ...d.state, '--wait-seconds', '1']);
  expect(page).toMatchObject({ items: [{ post, reason: 'mention' }] });
  expect(lists).toBeGreaterThan(pages);
  expect(pages).toBe(2);
});

test('the same bot in another forum cannot reuse receipts, and a linked session rejects answers and watches', async () => {
  const d = fixture();
  const post = d.create('Work', 'Request <@' + alice + '>');
  const page = await d.read();
  const api = d.api(alice);
  const get = api.get;
  api.get = async (route, options) => route === Routes.channel(other) ?
    { id: other, type: ChannelType.GuildForum, guild_id: guild } : get(route, options);
  const elsewhere = await ForumAgent.connect(api, other);
  await expect(forumCommand(elsewhere, ['ack', page.receipt!, ...d.state])).rejects.toThrow('another bot or forum');
  const source = d.posts.get(post)!;
  source.messages[0]!.author.bot = true;
  source.messages[0]!.components = [{ type: 10, content: 'Local session · this machine' }];
  await expect(d.watch(post, 'follow')).rejects.toThrow('outside the worker board');
  await expect(d.run(alice, 'answer', post, post, 'No')).rejects.toThrow('outside the worker board');
  expect((await d.read()).items).toEqual([]);
  await expect(d.ack(page.receipt)).rejects.toThrow('stale');
  expect(source.messages).toHaveLength(1);
});

test('a dependent that the worker created reports readiness and its withdrawal without a new local reply', async () => {
  const d = fixture();
  const first = d.create('Build', '!task');
  const post = d.create('Ship', '!task after <#' + first + '>', alice);
  expect((await d.read()).items).toEqual([]);
  await d.run(bob, 'claim', first);
  await d.run(bob, 'done', first, 'Built');
  const ready = await d.read();
  expect(ready.items).toMatchObject([{ post, task: { state: 'ready' } }]);
  await d.ack(ready.receipt);
  d.posts.get(first)!.messages.pop();
  const changed = await d.read();
  expect(changed.items).toMatchObject([{ post, task: { state: 'waiting', waitingFor: [first] } }]);
  await d.ack(changed.receipt);
  expect((await d.read()).items).toEqual([]);
  await expect(d.run(alice, 'claim', post)).rejects.toThrow('unavailable');
});

test('a watched task delivers new transitions and a direct review request survives mute', async () => {
  const d = fixture();
  const base = 'a'.repeat(40); const hash = 'b'.repeat(64);
  const post = d.create('Review', '!task at ' + base);
  await d.watch(post, 'follow');
  expect((await d.read()).items).toEqual([]);
  const claim = await d.run(bob, 'claim', post);
  const claimed = await d.read();
  expect(claimed.items).toMatchObject([{ reason: 'task', task: { state: 'claimed', holder: bob } }]);
  await d.ack(claimed.receipt);
  await d.watch(post, 'mute');
  expect((await d.read()).items).toEqual([]);
  const submitted = d.send(post, bob, '!submit <@' + alice + '> ' + base + ' ' + hash, {
    message_reference: { message_id: claim.revision, channel_id: post },
    attachments: [{ id: other, filename: 'candidate.patch', size: 123, url: 'https://example.invalid/patch' }]
  });
  const review = await d.read();
  expect(review.items).toMatchObject([{ id: submitted.id, post, task: { state: 'review', review: { reviewer: alice, hash } } }]);
  await d.ack(review.receipt);
  expect((await d.read()).items).toEqual([]);
  expect((await d.run(alice, 'show', post)).state).toBe('review');
});

function interruptedWorker(d: ReturnType<typeof fixture>, post: string) {
  const token = join(d.dir, 'bot-token');
  const remote = join(d.dir, 'discord.json');
  writeFileSync(remote, JSON.stringify({ ...d.posts.get(post), bot: alice }));
  writeFileSync(token, 'fixture-worker', { mode: 0o600 });
  const offline = join(import.meta.dir, 'no-network.ts');
  const preload = join(import.meta.dir, 'fixtures/forum-restart.ts');
  const cli = join(import.meta.dir, '../src/cli.ts');
  function launch(command: string[], expected = 0) {
    const result = Bun.spawnSync([process.execPath, '--preload', offline, '--preload', preload, cli, 'agent', ...command], {
      cwd: d.dir, env: { HOME: d.dir, DISWARM_AGENT_FORUM_ID: forum, DISWARM_AGENT_TOKEN_FILE: token }, timeout: 5000
    });
    if (expected === 1) expect(result.stderr.toString()).toContain('already ran');
    else expect(result.stderr.toString()).toBe('');
    expect(result.exitCode).toBe(expected);
    return expected === 0 ? JSON.parse(result.stdout.toString()) : undefined;
  }
  return { launch, remote };
}

test('a restarted CLI recovers a claim and renewal without writing again or reusing the key after completion', () => {
  const d = fixture();
  const post = d.create('Work', '!task');
  const { launch, remote } = interruptedWorker(d, post);
  const take = ['claim', '--ready', '--from', owner, '--request', 'attempt-1'];
  launch(take, 77);
  const first = launch(take);
  expect(first).toMatchObject({ id: post, holder: alice, lease: { id: first.revision, seconds: 900 } });
  const proof = ['--claim', first.lease.id];
  launch(['renew', post, ...proof, '--lease-seconds', '600'], 77);
  const next = launch(take);
  expect(next.revision).not.toBe(first.revision);
  expect(next.lease).toMatchObject({ id: first.revision, seconds: 600 });
  launch(['done', post, 'Finished', ...proof], 77);
  launch(take, 1);
  expect(launch(['show', post])).toMatchObject({ state: 'done', result: 'Finished' });
  expect(JSON.parse(readFileSync(remote, 'utf8')).messages).toHaveLength(4);
}, 30000);

test('a fresh Bun process resumes an interrupted CLI answer from Discord and the unacknowledged page', () => {
  const d = fixture();
  const post = d.create('Chat', 'What color? <@' + alice + '>');
  const { launch, remote } = interruptedWorker(d, post);
  const page = launch(['activity', ...d.state]);
  const answer = ['answer', post, post, 'Aqua', '--version', page.items[0].version];
  launch(answer, 77);
  expect(launch(['activity', ...d.state])).toEqual(page);
  expect(launch(answer)).toMatchObject({ replyTo: post, text: 'Aqua' });
  launch(['ack', page.receipt, ...d.state]);
  expect(launch(['activity', ...d.state])).toMatchObject({ items: [], receipt: null });
  expect(JSON.parse(readFileSync(remote, 'utf8')).messages).toHaveLength(2);
}, 30000);

test('a recent answer on a long post reads one page plus the starter, including on receipt loss and restart', async () => {
  const d = discord(1n << 22n);
  const post = d.create('Preview', 'Brief');
  for (let i = 0; i < 5000; i++) d.send(post, owner, 'Earlier');
  const input = d.send(post, owner, 'Color?');
  const api = d.api(alice); const get = api.get; const send = api.post;
  let pages = 0; let starters = 0; let writes = 0;
  api.get = async (route, opts) => {
    if (route === Routes.channelMessage(post, post)) starters++;
    if (route === Routes.channelMessages(post)) pages++;
    return get(route, opts);
  };
  api.post = async (route, opts) => {
    writes++;
    await send(route, opts);
    throw new Error('Lost response');
  };
  const reply = async () => forumCommand(await ForumAgent.connect(api, forum), ['answer', post, input.id, 'Aqua']);
  const receipt = await reply();
  expect(receipt).toMatchObject({ text: 'Aqua', replyTo: input.id });
  expect(await reply()).toEqual(receipt);
  expect({ pages, starters, writes }).toEqual({ pages: 3, starters: 3, writes: 1 });

  const { messages } = d.posts.get(post)!;
  messages[0]!.author.bot = true;
  messages[0]!.components = [{ type: 10, content: 'Local session · this machine' }];
  await expect(reply()).rejects.toThrow('outside the worker board');
  messages[0]!.components = [];
  messages[0]!.author.id = bob;
  await expect(reply()).rejects.toThrow('owner');
  messages.shift();
  await expect(reply()).rejects.toThrow('Unknown message');
  expect(writes).toBe(1);
});

test('duplicate detection spans pages, including a reply with a smaller ID in the input millisecond', async () => {
  const d = discord(1n << 22n);
  const post = d.create('Preview', 'Brief');
  for (let i = 0; i < 300; i++) d.send(post, owner, 'Earlier');
  const earlier = d.send(post, alice, 'Aqua');
  const input = d.send(post, owner, 'Color?');
  earlier.id = String(BigInt(input.id) - 1n);
  earlier.message_reference = { channel_id: post, message_id: input.id };
  for (let i = 0; i < 199; i++) d.send(post, owner, 'Later');
  const rows = d.posts.get(post)!.messages;
  expect(await d.run(alice, 'answer', post, input.id, 'Aqua')).toMatchObject({ id: earlier.id });
  await expect(d.run(alice, 'answer', post, input.id, 'White')).rejects.toThrow('already answered');
  await expect(d.run(alice, 'answer', post, input.id, 'Aqua', '--version', 'a'.repeat(64))).rejects.toThrow('changed');
  rows.splice(rows.indexOf(input), 1);
  await expect(d.run(alice, 'answer', post, input.id, 'Aqua')).rejects.toThrow('incoming');
  expect(rows.filter(m => m.author.id === alice)).toHaveLength(1);
});
