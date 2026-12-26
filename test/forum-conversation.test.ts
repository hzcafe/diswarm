import { expect, spyOn, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { DefaultRestOptions, type ResponseLike } from 'discord.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { conversation, scriptedRelay, type Trial } from '../scripts/forum-conversation.js';
import { restartTrial } from '../scripts/live/forum-cutover.js';
import { prepareDiscordPayload } from '../src/components.js';
import { responseDelivery } from '../src/render.js';
import { forumCli } from '../src/forum-cli.js';
import { sessionStarter } from '../src/session-post.js';
import { alice, bob, discord, forum, guild, other, owner, type Result } from './fixtures/forum.js';

function fixture() {
  const d = discord();
  const site = (actor: string) => ({ actor, rest: d.api(actor), guild, forum });
  const automatic: Trial = { mode: 'automatic', worker: alice, timeoutMs: 0, settleMs: 0 };
  return { ...d, site, automatic };
}

test('a member chats without task commands, corrects the agent and asks about a file after a cold restart', async () => {
  const d = fixture();
  const elsewhere = d.create('Neighbor', 'Ignore this other project', owner, { parent: other });
  const neighbor = d.create('Same title', 'This project has its own conversation');
  const dir = await mkdtemp(join(tmpdir(), 'forum-dialog-'));
  const fetcher = spyOn(globalThis, 'fetch').mockImplementation((async (url: string, init?: RequestInit) => {
    const location = new URL(url);
    expect(location.origin).toBe('https://cdn.discordapp.com');
    expect(init?.headers).toBeUndefined();
    return new Response(new Uint8Array(d.files.get(location.pathname.split('/')[3]!)!));
  }) as typeof fetch);
  try {
    const agent = scriptedRelay(d.site(alice), dir, async transcript => {
      const project = transcript.match(/Firefly-\w+/)?.[0];
      const color = transcript.match(/aqua-\w+/)?.[0];
      const request = transcript.split('User — ').at(-1)!;
      if (request.startsWith('Hello')) return project!;
      if (request.startsWith('Can you name')) return project + '/' + color;
      if (request.startsWith('Actually')) return project + '/white';
      return color!;
    });
    const result = await conversation(d.site(owner), agent, () => {});
    expect(result.turns).toBe(4);
    expect(result.ids).toHaveLength(8);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect([...d.reads]).toEqual([result.post]);
    expect(d.posts.get(neighbor)!.messages).toHaveLength(1);
    expect(d.posts.get(elsewhere)!.messages).toHaveLength(1);
    const after = await d.run(alice, 'history', result.post, result.ids.at(-1)!);
    expect(after.messages).toEqual([]);
    expect(after.state).toBe('discussion');
    expect((await d.run(alice, 'inbox')).items).toEqual([]);
  } finally {
    fetcher.mockRestore();
    await rm(dir, { recursive: true, force: true });
  }
});

test('an automatic check times out without a responder and rejects its own bot as evidence', async () => {
  const d = fixture();
  await expect(conversation(d.site(alice), d.automatic, () => {})).rejects.toThrow('distinct responder');
  expect(d.posts.size).toBe(0);
  await expect(conversation(d.site(owner), d.automatic, () => {})).rejects.toThrow('no answer');
  expect(d.posts.size).toBe(1);
});

test('a second member joins mid-turn and a fresh worker recovers plain corrections and a quoted follow-up in order', async () => {
  const d = fixture();
  const friend = '100000000000000007';
  const post = d.create('Preview', 'Can you make the banner aqua?');
  const { checkpoint } = await d.run(alice, 'list');
  const correction = d.send(post, owner, 'Actually, make it white.');
  const addition = d.send(post, friend, 'Can we keep the aqua outline?');
  const batch = await d.run(alice, 'follow', checkpoint);
  expect(batch.items[0]!.messages.map(m => [m.id, m.author, m.text])).toEqual([
    [correction.id, owner, correction.content], [addition.id, friend, addition.content]
  ]);
  const answer = await d.run(alice, 'post', post, 'White banner with an aqua outline.');
  const question = d.send(post, friend, 'Can you show me?', { message_reference: { message_id: answer.id } });
  const inbox = await d.run(alice, 'inbox');
  expect(inbox.items).toMatchObject([{ id: post, state: 'discussion',
    messages: [{ id: question.id, author: friend, replyTo: answer.id }] }]);
  const more = await d.run(alice, 'follow', batch.checkpoint);
  expect(more.items[0]!.messages.map(m => m.id)).toEqual([answer.id, question.id]);
  expect((await d.run(alice, 'follow', more.checkpoint)).items).toEqual([]);
});

function card(text: string, status: 'complete' | 'working' | 'failed') {
  const delivery = responseDelivery({ label: 'Demo', cwd: '/work', threadId: 'demo', channelId: 'forum',
    parentThreadId: null, initialTurnId: null, checkpoint: null }, { text, status });
  return JSON.parse(JSON.stringify(prepareDiscordPayload(delivery).payload.components));
}

test('the automatic probe accepts one edited card per turn across plain messages and direct replies', async () => {
  const d = fixture();
  const site = d.site(owner);
  const send = site.rest.post;
  let cursor = '0'; let project = ''; let shade = '';
  const references: boolean[] = [];
  site.rest.post = async (route, options) => {
    const receipt = await send(route, options);
    const changes = await d.run(alice, 'follow', cursor);
    const thread = changes.items[0]!;
    const input = thread.messages.at(-1)!;
    expect(input.author).toBe(owner);
    references.push(!!input.replyTo);
    let answer: string;
    if (input.text.startsWith('Hello')) {
      project = input.text.match(/Firefly-\w+/)![0]!;
      answer = project;
    } else if (input.files.length) {
      shade = d.files.get(input.files[0]!.id)!.toString();
      answer = project + '/' + shade;
    } else answer = input.text.startsWith('Actually') ? project + '/white' : shade;
    const message = d.send(thread.id, alice, '', { components: card('Working…', 'working'), message_reference: { message_id: input.id } });
    cursor = message.id;
    let polls = 0;
    d.beforeRead.set(thread.id, () => {
      if (++polls === 2) {
        Object.assign(message, { components: card(answer, 'complete'), edited_timestamp: new Date().toISOString() });
        d.beforeRead.delete(thread.id);
      }
    });
    return receipt;
  };
  const result = await conversation(site, { ...d.automatic, timeoutMs: 1000, pollMs: 1 }, () => {});
  expect(references).toEqual([false, true, false, false]);
  expect(result.ids).toHaveLength(8);
  expect((await d.run(alice, 'follow', cursor)).items).toEqual([]);
});

for (const failure of ['duplicate', 'wrong bot', 'webhook', 'missing input', 'incorrect', 'failed card', 'unquoted', 'forward', 'wrong input']) {
  test('automatic chat rejects ' + failure, async () => {
    const d = fixture();
    await expect(conversation(d.site(owner), d.automatic, post => {
      const { messages } = d.posts.get(post)!;
      const answer = messages[0]!.content.match(/Firefly-\w+/)![0];
      if (failure === 'failed card') d.send(post, alice, '', { components: card(answer, 'failed') });
      else if (failure === 'forward' || failure === 'wrong input') {d.send(post, alice, answer,
        { message_reference: failure === 'forward' ? { message_id: post, type: 1 } : { message_id: other } });}
      else {d.send(post, failure === 'wrong bot' ? bob : alice, failure === 'incorrect' ? 'wrong' : answer,
        failure === 'webhook' ? { webhook_id: 'fake' } : {});}
      if (failure === 'duplicate') d.send(post, alice, answer);
      if (failure === 'missing input') messages.shift();
    })).rejects.toThrow({
      duplicate: 'Duplicate', 'wrong bot': 'Unexpected responder', webhook: 'webhook',
      'missing input': 'lost', incorrect: 'expected answer', 'failed card': 'expected answer',
      unquoted: 'reply directly', forward: 'reply directly', 'wrong input': 'reply directly'
    }[failure]!);
  });
}

test('the restart probe checks both identities and the destination before opening a post', async () => {
  const d = fixture(); const site = d.site(bob);
  expect(await d.run(alice, 'whoami')).toEqual({ me: alice, guild, forum });
  expect(d.reads.size).toBe(0);
  await expect(restartTrial(site, bob, 'codex', async () => {})).rejects.toThrow('distinct responder');
  d.tags.push({ name: 'Diswarm chat', id: other });
  const tagged = await d.run(alice, 'whoami');
  expect(tagged).toEqual({ me: alice, guild, forum, chatTags: [other] });
  expect((await restartTrial(site, alice, 'codex', async () => tagged)).worker).toBe(alice);
  for (const invalid of [{ me: bob }, { guild: other }, { forum: other }, { chatTags: ['wrong'] }])
    {await expect(restartTrial(site, alice, 'codex', async () => ({ ...tagged, ...invalid })))
      .rejects.toThrow('Wrong worker');}
  expect(d.posts.size).toBe(0);
});

for (const failure of ['none', 'stale reference', 'mismatched receipt', 'replayed']) {
  test('fresh workers confirm the exact transcript across restarts with failure set to ' + failure, async () => {
    const d = fixture(); const site = d.site(bob);
    let project = ''; let color = ''; let starts = 0;
    const trial = await restartTrial(site, alice, 'claude', async args => {
      if (args[0] === 'whoami') return d.run(alice, 'whoami');
      const [post] = d.posts.keys();
      if (!post) throw new Error('Listener started before the post opened');
      const messages = d.posts.get(post)!.messages;
      const last = messages.at(-1)!;
      const idle = ++starts === 5;
      expect(args).toEqual(['listen', 'claude', '--from-bot', bob, '--post', post, '--limit', '1', '--wait-seconds', idle ? '0' : '35']);
      if (idle && failure !== 'replayed') return { me: alice, harness: 'claude', receipts: [] };
      if (starts === 1) project = last.content.match(/Firefly-\w+/)![0]!;
      if (starts === 2) color = d.files.get(last.attachments[0]!.id)!.toString();
      if (starts === 3 && failure === 'stale reference') messages[1]!.message_reference!.channel_id = other;
      const text = [project, project + '/' + color, project + '/white', color][starts - 1] ?? 'again';
      const input = last.id;
      const reply = d.send(post, alice, text, { message_reference: { message_id: input } });
      return { me: alice, harness: 'claude', receipts: [{ post, input, reply: failure === 'mismatched receipt' ? other : reply.id }] };
    });
    const result = conversation(site, { ...trial, timeoutMs: 0, settleMs: 0 }, () => {});
    if (failure === 'none') {
      expect((await result).ids).toHaveLength(8);
      expect(starts).toBe(5);
    } else {await expect(result).rejects.toThrow({
      'stale reference': 'reply directly', 'mismatched receipt': 'receipt disagrees', replayed: 'replayed'
    }[failure]!);}
  });
}

function workerCli(dir: string) {
  const env = { DISWARM_AGENT_TOKEN_FILE: join(dir, 'bot-token'), DISWARM_AGENT_FORUM_ID: forum };
  return async <C extends string>(command: C, ...args: string[]) => JSON.parse(await forumCli([command, ...args], env)) as Result<C>;
}

async function chatWorker(dir: string) {
  const run = workerCli(dir);
  const state = ['--state', join(dir, 'activity.sqlite')];
  const read = () => run('activity', '--all', '--limit', '1', ...state);
  const deadline = Date.now() + 5000;
  const answered: string[] = [];
  while (answered.length < 4 && Date.now() < deadline) {
    const page = await read();
    const [input] = page.items;
    if (!input) { await Bun.sleep(5); continue; }
    const { post, id, version, message } = input;
    expect(message!.author).toBe(owner);
    const { messages } = await run('show', post);
    const project = messages[0]!.text.match(/Firefly-\w+/)![0];
    const [file] = message!.files;
    let text = project;
    if (file) {
      const path = join(dir, 'color.txt');
      await run('file', post, id, file.id, '--output', path);
      text += '/' + await readFile(path, 'utf8');
    } else if (message!.text.startsWith('Actually')) text += '/white';
    else if (message!.text.startsWith('What was')) text = messages[3]!.text.split('/')[1]!;
    const args = [post, id, text, '--version', version!];
    const answer = await run('answer', ...args);
    expect(answer.replyTo).toBe(id);
    expect((await read()).receipt).toBe(page.receipt);
    expect(await run('answer', ...args)).toEqual(answer);
    await run('ack', page.receipt!, ...state);
    answered.push(answer.id);
  }
  expect((await read()).items).toEqual([]);
  return answered;
}

test('an independent CLI worker discovers four turns, downloads evidence and restarts between each reply and acknowledgement', async () => {
  const d = fixture();
  const linked = d.create('Private', '', bob);
  const starter = prepareDiscordPayload(sessionStarter({ name: 'Private', cwd: '/private' }));
  d.posts.get(linked)!.messages[0]!.components = JSON.parse(JSON.stringify(starter.payload.components));
  d.send(linked, owner, 'Secret <@' + alice + '>');
  const outside = d.create('Other audience', 'Secret', owner, { parent: other });
  const dir = await mkdtemp(join(tmpdir(), 'worker-conversation-'));
  const api = d.api(alice);
  const network = spyOn(DefaultRestOptions, 'makeRequest').mockImplementation(async (url, init) => {
    const target = new URL(url);
    expect(target.origin).toBe('https://discord.com');
    expect(new Headers(init.headers as HeadersInit).get('authorization')).toBe('Bot fixture-worker');
    const route = target.pathname.replace('/api/v10', '') as `/${string}`;
    if (init.method === 'GET') return Response.json(await api.get(route, { query: target.searchParams })) as unknown as ResponseLike;
    if (init.method !== 'POST' || typeof init.body !== 'string') throw new Error('Expected a JSON reply');
    const reply = await api.post(route, { body: JSON.parse(init.body) });
    return Response.json(reply) as unknown as ResponseLike;
  });
  const cdn = spyOn(globalThis, 'fetch').mockImplementation((async (url: string, init?: RequestInit) => {
    const target = new URL(url);
    expect(target.origin).toBe('https://cdn.discordapp.com');
    expect(init?.headers).toBeUndefined();
    return new Response(new Uint8Array(d.files.get(target.pathname.split('/')[3]!)!));
  }) as typeof fetch);
  try {
    await writeFile(join(dir, 'bot-token'), 'fixture-worker', { mode: 0o600 });
    const env = { DISWARM_AGENT_TOKEN_FILE: join(dir, 'bot-token'), DISWARM_AGENT_FORUM_ID: forum, DISWARM_AGENT_BOT_ID: alice };
    expect(JSON.parse(await forumCli(['whoami'], env))).toEqual({ me: alice, forum, guild });
    await expect(forumCli(['list'], { ...env, DISWARM_AGENT_BOT_ID: bob })).rejects.toThrow('Unexpected worker bot identity');
    expect(d.reads.size).toBe(0);
    const trial = { ...d.automatic, timeoutMs: 5000, settleMs: 20, pollMs: 5 };
    const [worker, user] = await Promise.allSettled([chatWorker(dir), conversation(d.site(owner), trial, () => {})]);
    if (worker.status === 'rejected') throw worker.reason;
    if (user.status === 'rejected') throw user.reason;
    expect(worker.value).toEqual(user.value.ids.filter((_, i) => i % 2 === 1));
    expect(user.value.turns).toBe(4);
    expect(cdn).toHaveBeenCalledTimes(1);
    expect(d.posts.get(linked)!.messages).toHaveLength(2);
    expect(d.reads.has(outside)).toBe(false);
  } finally {
    cdn.mockRestore();
    network.mockRestore();
    await rm(dir, { recursive: true, force: true });
  }
}, 15000);
