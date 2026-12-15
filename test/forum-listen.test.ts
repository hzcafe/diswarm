import { expect, test } from 'bun:test';
import { Routes } from 'discord.js';
import { EventEmitter } from 'node:events';
import { ForumAgent } from '../src/forum-agent.js';
import { listenForum } from '../src/forum-listen.js';
import { forumCommand } from '../src/forum-cli.js';
import { codexReply, type Respond } from '../src/forum-native.js';
import { fileLimit } from '../src/forum-task.js';
import type { CodexPort, JsonObject } from '../src/types.js';
import { alice, bob, discord, forum, guild, other, owner } from './fixtures/forum.js';

const stop: Respond = async () => { throw Error('Unexpected model call'); };
const listen = ['listen', 'codex', '--from', owner];
const empty = { me: alice, harness: 'codex', receipts: [] };

test('listening requires an explicit harness, author and post scope', async () => {
  const d = discord();
  const worker = await d.open(alice);
  const post = d.create('Chat', 'Hello');
  const scope = ['--post', post];
  for (const args of [
    ['codex', ...scope], ['unknown', '--from', owner, ...scope], ['codex', '--from', owner],
    ['codex', '--from', owner, '--from-bot', bob, ...scope], ['codex', '--from-bot', alice, ...scope],
    ['codex', '--from', owner, ...scope, '--after', post], ['codex', '--from', owner, '--after', '0'],
    ['codex', '--from', owner, ...scope, '--limit', '0'], ['codex', '--from', owner, ...scope, '--archived']
  ]) await expect(forumCommand(worker, ['listen', ...args], stop)).rejects.toThrow();
  expect(d.reads.size).toBe(0);
});

test('a restart reconstructs just this conversation for two trusted members without replay or lookahead', async () => {
  const d = discord();
  const after = d.create('Old', 'Ignore');
  d.create('Other parent', 'Ignore', owner, { parent: other });
  d.create('Closed', 'Ignore', owner, { archived: true });
  d.create('Bot', 'Ignore', bob);
  d.create('Outside', 'Ignore', guild);
  const post = d.create('Preview', 'Hello');
  d.send(post, bob, 'Ignore bot');
  d.send(post, guild, 'Ignore outsider');
  d.send(post, owner, 'Ignore webhook', { webhook_id: other });
  d.send(post, alice, 'Ignore unquoted output');
  const args = [...listen, '--after', after, '--from', other, '--limit', '1'];
  const turn = async (respond: Respond) => forumCommand(await d.open(alice), args, respond);
  const one = await turn(async (harness, prompt) => {
    expect(harness).toBe('codex');
    expect(prompt).toContain('User ' + owner + ' — Hello');
    expect(prompt).not.toContain('Ignore');
    return 'Hi!';
  });
  const rows = d.posts.get(post)!.messages;
  const receipt = rows.at(-1)!;
  expect(one).toEqual({ ...empty, receipts: [{ post, input: post, reply: receipt.id }] });
  expect(receipt.message_reference?.message_id).toBe(post);
  expect(await turn(stop)).toEqual(empty);
  const next = d.send(post, other, 'Aqua?', { message_reference: { message_id: receipt.id } });
  d.send(post, owner, 'Later question');
  const two = await turn(async (_, prompt) => {
    expect(prompt).toContain('Hello\nAssistant — Hi!\nUser ' + other + ' — Aqua?');
    expect(prompt).not.toContain('Ignore');
    expect(prompt).not.toContain('Later question');
    return 'White.';
  });
  expect(two).toEqual({ ...empty, receipts: [{ post, input: next.id, reply: rows.at(-1)!.id }] });
  expect([...d.reads]).toEqual([post]);
});

test('agents skip linked sessions, inaccessible posts, task controls and automated feedback', async () => {
  const d = discord();
  const after = d.create('Old', 'Old', bob);
  const linked = d.create('Session', 'Linked', bob);
  d.posts.get(linked)!.messages[0]!.components = [{ type: 10, content: 'Local session · example' }];
  const denied = d.create('Lost permissions', 'Hello', bob);
  d.beforeRead.set(denied, () => { throw Object.assign(Error('Denied'), { status: 403 }); });
  d.create('Task', '!task\nSomething', bob);
  const converted = d.create('Chat', 'Hello', bob);
  d.send(converted, bob, '\n!task');
  const chat = d.create('Pilot', 'Hello', bob);
  d.send(chat, owner, 'Ignore member');
  const worker = await d.open(alice);
  expect(await forumCommand(worker, ['listen', 'codex', '--from', bob, '--after', after], stop)).toEqual(empty);
  const args = ['listen', 'claude', '--from-bot', bob, '--after', after];
  const result = await forumCommand(worker, args, async (harness, prompt) => {
    expect(harness).toBe('claude');
    expect(prompt).not.toContain('Ignore member');
    return 'Hello';
  });
  expect(result).toMatchObject({ harness: 'claude', receipts: [{ post: chat, input: chat }] });
  expect(await forumCommand(worker, args, stop)).toEqual({ ...empty, harness: 'claude' });
  expect(await forumCommand(await d.open(bob), ['listen', 'codex', '--from-bot', alice, '--after', after], stop))
    .toEqual({ ...empty, me: bob });
});

test('the listener rechecks the post, the prompt and the reply before publishing', async () => {
  for (const race of ['edit', 'prior edit', 'archive', 'task', 'reply', 'delete', 'webhook', 'wrong forum', 'control', 'oversize']) {
    const d = discord();
    const post = d.create('Chat', 'First question');
    d.send(post, alice, 'First answer', { message_reference: { message_id: post } });
    const question = d.send(post, owner, 'Follow-up');
    const { thread, messages } = d.posts.get(post)!;
    const answer = forumCommand(await d.open(alice), [...listen, '--post', post], async () => {
      if (race === 'edit') question.content = 'Actually, wait';
      if (race === 'prior edit') messages[0]!.content = 'Different question';
      if (race === 'archive') thread.thread_metadata.archived = true;
      if (race === 'task') d.send(post, owner, '!task');
      if (race === 'reply') d.send(post, alice, 'Already answered', { message_reference: { message_id: question.id } });
      if (race === 'delete') messages.pop();
      if (race === 'webhook') question.webhook_id = bob;
      if (race === 'wrong forum') thread.parent_id = other;
      if (race === 'control') return '\n!claim';
      if (race === 'oversize') return 'x'.repeat(fileLimit + 1);
      return 'Stale answer';
    });
    await expect(answer).rejects.toThrow();
    expect(messages.filter(m => m.author.id === alice).map(m => m.content))
      .toEqual(race === 'reply' ? ['First answer', 'Already answered'] : ['First answer']);
  }
});

test('a single-post listener polls only that post and recovers a lost acknowledgement', async () => {
  const d = discord();
  const post = d.create('Chat', 'First');
  const api = d.api(alice), send = api.post, get = api.get;
  const args = [...listen, '--post', post];
  api.post = async (route, opts) => { await send(route, opts); throw Error('Lost receipt'); };
  const worker = await ForumAgent.connect(api, forum);
  expect(await forumCommand(worker, args, async () => 'One')).toMatchObject({ receipts: [{ input: post }] });
  let pages = 0, heads = 0;
  api.get = async (route, opts) => {
    if (route === Routes.channel(post)) {
      if (++heads === 3) d.send(post, owner, 'Second');
    } else if (route === Routes.channelMessages(post)) pages++;
    else throw Error('Unexpected request ' + route);
    return get(route, opts);
  };
  const output = await forumCommand(worker, [...args, '--limit', '1', '--wait-seconds', '1'], async () => 'Two');
  expect(output).toMatchObject({ receipts: [{ post }] });
  expect({ heads, pages }).toEqual({ heads: 5, pages: 4 });
  expect(d.posts.get(post)!.messages.map(m => m.content)).toEqual(['First', 'One', 'Second', 'Two']);
  expect(await forumCommand(worker, args, stop)).toEqual(empty);
});

test('unsupported attachments and model errors leave the input unanswered for recovery', async () => {
  const d = discord();
  const post = d.create('Chat', 'Read my file');
  const m = d.posts.get(post)!.messages[0]!;
  const worker = await d.open(alice);
  const args = [...listen, '--post', post];
  for (const [filename, size] of [['file.png', 10], ['file.txt', 16385]] as const) {
    m.attachments = [{ id: bob, filename, size, url: 'https://example.invalid' }];
    await expect(forumCommand(worker, args, stop)).rejects.toThrow('16 KiB');
  }
  m.attachments = [];
  await expect(forumCommand(worker, args, async () => { throw Error('Offline'); })).rejects.toThrow('Offline');
  expect(d.posts.get(post)!.messages).toHaveLength(1);
  expect(await forumCommand(worker, args, async () => 'Back')).toMatchObject({ receipts: [{ post }] });
});

class ChatDaemon extends EventEmitter implements CodexPort {
  connected = true;
  epoch = 'fixture';
  methods: string[] = [];
  overrideReply: Record<string, unknown> = {};
  run = () => {};
  async respond() { throw Error('Unexpected permission decision'); }
  async request<T>(method: string, params: JsonObject = {}): Promise<T> {
    this.methods.push(method);
    if (method === 'thread/start') {
      expect(params).toMatchObject({ ephemeral: true, environments: [], runtimeWorkspaceRoots: [],
        config: { features: { apps: false, multi_agent: false, shell_tool: false }, web_search: 'disabled' } });
      expect(params).not.toHaveProperty('baseInstructions');
      expect(params).not.toHaveProperty('developerInstructions');
      const start = { ...params, activePermissionProfile: { id: params.permissions },
        thread: { id: 'isolated', ephemeral: true, cwd: params.cwd },
        sandbox: { type: 'readOnly', networkAccess: false }, ...this.overrideReply };
      return start as T;
    }
    if (method === 'turn/interrupt') {
      expect(params).toEqual({ threadId: 'isolated', turnId: 'one' });
      return undefined as T;
    }
    expect(method).toBe('turn/start');
    expect(params.input).toEqual([{ type: 'text', text: 'Hello', text_elements: [] }]);
    this.run();
    const result = { turn: { id: 'one' } };
    return result as T;
  }
  reply(text: string, threadId = 'isolated', turnId = 'one', phase = 'final_answer') {
    this.emit('notification', { method: 'item/completed', params: { threadId, turnId, item: { type: 'agentMessage', phase, text } } });
  }
  finish(status = 'completed') {
    this.emit('notification', { method: 'turn/completed', params: { threadId: 'isolated', turn: { id: 'one', status } } });
  }
}

test('the ephemeral Codex conversation returns only its matching final answer, including events before the start receipt', async () => {
  const daemon = new ChatDaemon();
  daemon.run = () => {
    daemon.reply('Hello!');
    daemon.reply('Different session', 'neighbor');
    daemon.reply('Different turn', 'isolated', 'two');
    for (const [threadId,turnId,totalTokens] of [['isolated','one',9],['isolated','one',40],['isolated','one',28],['neighbor','one',990],['isolated','two',999]])
      daemon.emit('notification',{ method:'thread/tokenUsage/updated', params:{threadId,turnId,tokenUsage:{total:{totalTokens}}} });
    daemon.reply('Progress', 'isolated', 'one', 'commentary');
    daemon.emit('serverRequest', { params: { threadId: 'neighbor' } });
    daemon.finish();
  };
  const counts:number[] = [];
  expect(await codexReply(daemon, '/tmp/example', { text:'Hello', pngs:[], observe:n=>counts.push(n) })).toBe('Hello!');
  expect(counts).toEqual([40]);
  expect(daemon.methods).toEqual(['thread/start', 'turn/start']);
  expect(daemon.eventNames()).toEqual([]);
});

test('no turn runs outside the requested read-only conversation and a refused turn is interrupted', async () => {
  for (const mismatch of [{ runtimeWorkspaceRoots: ['/tmp'] }, { activePermissionProfile: null },
    { sandbox: { type: 'readOnly', networkAccess: true } }, { approvalPolicy: 'on-request' }, { cwd: '/other' }]) {
    const daemon = new ChatDaemon();
    daemon.overrideReply = mismatch;
    await expect(codexReply(daemon, '/tmp/example', 'Hello')).rejects.toThrow('read-only');
    expect(daemon.methods).toEqual(['thread/start']);
  }
  for (const failure of ['request', 'failed', 'disconnected', 'no result']) {
    const daemon = new ChatDaemon();
    daemon.run = () => {
      if (failure === 'request') daemon.emit('serverRequest', { params: { threadId: 'isolated' } });
      if (failure === 'failed') { daemon.reply('Partial'); daemon.finish('failed'); }
      if (failure === 'disconnected') daemon.emit('disconnected');
      if (failure === 'no result') daemon.finish();
    };
    await expect(codexReply(daemon, '/tmp/example', 'Hello')).rejects.toThrow('no final answer');
    expect(daemon.methods.at(-1)).toBe('turn/interrupt');
    expect(daemon.eventNames()).toEqual([]);
  }
});

test('discovery reads histories in bounded groups and sends only fresh questions in forum order', async () => {
  const d = discord();
  const after = d.create('Outside', 'Outside');
  const skip = d.create('Untrusted', 'Outside', other);
  const first = d.create('Old', 'Already answered');
  d.send(first, alice, 'Done', { message_reference: { message_id: first } });
  const question = d.create('Waiting', 'First?');
  const revoked = d.create('Private', 'Sensitive');
  const edited = d.create('Revised', 'Stale');
  const settled = d.create('Settled', 'Answered elsewhere');
  for (let i = 0; i < 35; i++) d.create('Task', '!task');
  const last = d.create('Last', 'Third?');
  const api = d.api(alice), get = api.get;
  const metadata: string[] = [];
  let active = 0, peak = 0, calls = 0;
  api.get = async (route, options) => {
    if (!route.endsWith('/messages')) {
      if (route.startsWith('/channels/') && route !== Routes.channel(forum)) metadata.push(route);
      return get(route, options);
    }
    peak = Math.max(peak, ++active);
    try {
      if (route === Routes.channelMessages(question)) await Bun.sleep(5);
      return await get(route, options);
    } finally { active--; }
  };
  const args = [...listen, '--after', after, '--limit', '3'];
  const result = await forumCommand(await ForumAgent.connect(api, forum), args, async (_, prompt) => {
    expect(prompt.endsWith(['First?', 'Second?', 'Third?'][calls++]!)).toBe(true);
    if (calls === 1) {
      expect(d.reads.has(edited)).toBe(true);
      d.beforeRead.set(revoked, () => { throw Object.assign(Error('Denied'), { status: 403 }); });
      d.posts.get(edited)!.messages[0]!.content = 'Second?';
      d.send(settled, alice, 'Done', { message_reference: { message_id: settled } });
    }
    return 'Answer ' + calls;
  });
  expect(result).toMatchObject({ receipts: [{ post: question }, { post: edited }, { post: last }] });
  expect(peak).toBeGreaterThan(1);
  expect(peak).toBeLessThanOrEqual(16);
  expect(d.reads.has(skip)).toBe(false);
  expect(metadata).toEqual([first, question, question, revoked, edited, edited, settled, last, last].map(id => Routes.channel(id)));
  expect(d.posts.get(revoked)!.messages).toHaveLength(1);
});

test('the first answer needs no lookahead and a failed earlier read prevents jumping the queue', async () => {
  const d = discord();
  const after = d.create('Before', 'Ignore');
  const next = d.create('Next', 'Hello');
  const offline = d.create('Offline', 'Second');
  d.create('Later', 'Third');
  d.beforeRead.set(offline, () => { throw Error('Unavailable'); });
  const args = [...listen, '--after', after, '--limit', '1'];
  const agent = await d.open(alice);
  expect(await forumCommand(agent, args, async () => 'Hi')).toMatchObject({ receipts: [{ post: next }] });
  expect([...d.reads]).toEqual([next]);
  await expect(forumCommand(agent, args, stop)).rejects.toThrow('Unavailable');
});

test('the listener checks once for a quick follow-up then returns to idle polling', async () => {
  const d = discord();
  const post = d.create('Chat', 'Which color?');
  const delays: number[] = [];
  const pause = async (ms: number) => {
    delays.push(ms);
    if (delays.length === 1) d.send(post, owner, 'Lighter?');
    if (delays.length === 4) d.send(post, owner, 'Thanks');
    if (delays.length > 4) throw Error('Extra poll');
  };
  const options = { post, actors: new Set([owner]), bot: false, harness: 'codex' as const, limit: 3, seconds: 30 };
  const result = await listenForum(await d.open(alice), options, async () => 'Aqua', pause);
  expect(delays).toEqual([250, 250, 3000, 3000]);
  expect(result.receipts).toHaveLength(3);
});
