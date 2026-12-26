import assert from 'node:assert/strict';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { ApplicationFlags, ChannelType, DefaultRestOptions, Routes, type ResponseLike } from 'discord.js';
import type { ForumMessage, ForumThread } from '../../src/forum-api.js';

type State = {
  thread: ForumThread; messages: ForumMessage[]; bot: string;
  related?: Array<{ thread: ForumThread; messages: ForumMessage[] }>;
  creating?: boolean;
  loseHistoryOnDownload?: boolean;
  fileMessage?: string;
  loseHandoffResponses?: boolean;
  scope?: 'identity' | 'post' | 'upload' | 'proposal';
  tags?: Array<{ id: string; name: string }>;
  replyOffset?: number;
  neighbors?: ForumThread[]; files?: Record<string, string>; confirm?: boolean;
};
const readState = (): State => JSON.parse(readFileSync('discord.json', 'utf8'));
function save(state: State) {
  const temp = 'discord.json.' + process.pid;
  writeFileSync(temp, JSON.stringify(state));
  renameSync(temp, 'discord.json');
}
const json = (value: unknown, status = 200) => Response.json(value, { status }) as unknown as ResponseLike;

async function dropAfterReply(id: string, kind: string) {
  const end = Date.now() + 100000;
  while (Date.now() < end) {
    const next = readState().messages.find(m => m.message_reference?.message_id === id);
    if (next) {
      writeFileSync('lost-' + kind, JSON.stringify([id, next.id]), { flag: 'wx' });
      if (kind === 'rejection') return process.exit(77);
      throw new Error('Lost Discord response after a successor replied');
    }
    await sleep(50);
  }
  return process.exit(78);
}

if (readState().files) {
  const original = globalThis.fetch;
  globalThis.fetch = Object.assign(async (input: string | Request | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin !== 'https://cdn.discordapp.com') return original(input, init);
    assert.equal(init?.headers, undefined);
    const state = readState();
    const [, , post, file] = url.pathname.split('/');
    assert(post && file);
    if (post !== state.thread.id) {
      const parent = state.related?.find(p => p.thread.id === post);
      assert(parent?.messages.some(m => m.attachments.some(a => a.id === file && a.url === url.href)));
    }
    const bytes = state.files?.[file];
    assert(bytes);
    if (state.loseHistoryOnDownload) save({ ...state, messages: [] });
    return new Response(new Uint8Array(Buffer.from(bytes, 'base64')));
  }, original);
}

const makeRequest: typeof DefaultRestOptions.makeRequest = async (url, init) => {
  const state = readState();
  const { thread, messages } = state;
  const bot = process.env.FORUM_FIXTURE_ACTOR ?? state.bot;
  const target = new URL(url);
  assert.equal(target.origin, 'https://discord.com');
  assert.equal(new Headers(init.headers as HeadersInit).get('authorization'), 'Bot fixture-worker');
  const path = target.pathname.replace('/api/v10', '');
  if (path === Routes.user('@me')) return json({ id: bot, bot: true });
  if (path === Routes.currentApplication()) return json({ id: bot, flags: ApplicationFlags.GatewayMessageContentLimited });
  if (path === Routes.channel(thread.parent_id!)) {return json({ id: thread.parent_id, guild_id: thread.guild_id,
    type: ChannelType.GuildForum, available_tags: state.tags });}
  if (state.creating && path === Routes.threads(thread.parent_id!)) {
    assert(init.method === 'POST' && typeof init.body === 'string' && !messages.length);
    const { name, message, applied_tags } = JSON.parse(init.body);
    assert.deepEqual(message.allowed_mentions, { parse: [], replied_user: false });
    assert(thread.owner_id === bot && name === thread.name);
    thread.applied_tags = applied_tags;
    thread.last_message_id = thread.id;
    messages.push({ ...message, id: thread.id, channel_id: thread.id, author: { id: bot, bot: true }, attachments: [] });
    save(state);
    return process.exit(77);
  }
  if (state.creating && path === Routes.channelMessage(thread.id, thread.id)) return json(messages[0]);
  if (state.fileMessage) {
    assert.equal(init.method, 'GET');
    if (path === Routes.channel(thread.id)) return json(thread);
    const id = path === Routes.channelMessage(thread.id, thread.id) ? thread.id : state.fileMessage;
    assert.equal(path, Routes.channelMessage(thread.id, id));
    const message = messages.find(m => m.id === id);
    return message ? json(message) : json({ message: 'Unknown message', code: 10008 }, 404);
  }
  if (init.method === 'GET') {for (const related of state.related ?? []) {
    if (path === Routes.channelMessage(related.thread.id,related.thread.id)) return json(related.messages[0]);
    if (path === Routes.channel(related.thread.id)) return json(related.thread);
    if (path === Routes.channelMessages(related.thread.id)) return json(related.messages.toReversed());
  }}
  if (state.scope) {
    if ((state.scope === 'upload' || state.scope === 'proposal') && path === Routes.channelMessage(thread.id, thread.id)) return json(messages[0]);
    assert(state.scope === 'post' || state.scope === 'upload' || state.scope === 'proposal');
    assert(path === Routes.channel(thread.id) || path === Routes.channelMessages(thread.id));
  }
  if (path === Routes.channelThreads(thread.parent_id!, 'public')) return json({ threads: [], has_more: false });
  if (path === Routes.guildActiveThreads(thread.guild_id)) return json({ threads: [...state.creating && !messages.length ? [] : [thread], ...state.neighbors ?? []] });
  if (path === Routes.channel(thread.id)) return json(thread);
  assert.equal(path, Routes.channelMessages(thread.id));
  if (init.method === 'GET') return json(messages.toReversed());
  assert(init.method === 'POST');
  const form = init.body instanceof FormData ? init.body : undefined;
  const payload = form ? form.get('payload_json') : init.body;
  assert(typeof payload === 'string');
  const body = JSON.parse(payload);
  assert.deepEqual(body.allowed_mentions, { parse: [], replied_user: false });
  if (state.scope === 'upload') {
    assert(form && !body.message_reference && body.enforce_nonce);
    assert.match(body.nonce, /^[a-f0-9]{24}$/);
    assert(body.content.endsWith(body.nonce + '`'));
  } else if (body.content.startsWith('!notes\n')) {
    assert.equal(state.scope, 'post');
    assert(body.enforce_nonce && body.message_reference.fail_if_not_exists);
    assert.equal(body.message_reference.message_id, messages.at(-1)!.id);
  } else assert.equal(body.message_reference.channel_id, thread.id);
  const high = (state.neighbors ?? []).reduce((n, t) => {
    const last = BigInt(t.last_message_id ?? t.id);
    return last > n ? last : n;
  }, BigInt(messages.at(-1)!.id));
  const id = String(high + BigInt(state.replyOffset ?? 1));
  const attachments = [];
  if (form) {
    const file = form.get('files[0]');
    assert(file instanceof File && state.files);
    if (state.scope === 'upload') assert.equal(file.name, 'checks.txt');
    else if (file.name === 'notes.md') assert(body.content.startsWith('!notes\n-# notes.md · SHA-256 '));
    else if (file.name === 'reply.md') {
      assert.equal(state.scope, 'post');
      assert(body.enforce_nonce && body.message_reference.fail_if_not_exists);
      assert.match(body.nonce, /^[a-f0-9]{24}$/);
      assert(body.content.length <= 2000);
    }
    else assert(file.name === 'candidate.patch' && body.content.startsWith('!submit '));
    const key = String(high + 100000n);
    state.files[key] = Buffer.from(await file.arrayBuffer()).toString('base64');
    attachments.push({ id: key, filename: file.name, size: file.size, url: 'https://cdn.discordapp.com/attachments/' + thread.id + '/' + key + '/' + file.name });
  }
  messages.push({ ...body, channel_id: thread.id, author: { id: bot, bot: true }, id, attachments });
  thread.last_message_id = id;
  save(state);
  if (state.loseHandoffResponses && body.content.startsWith('!reject ')) return dropAfterReply(id, 'rejection');
  if (state.loseHandoffResponses && form) return dropAfterReply(id, 'submission');
  if (state.confirm) return json(messages.at(-1));
  return process.exit(77);
};

Object.assign(DefaultRestOptions, { makeRequest });
