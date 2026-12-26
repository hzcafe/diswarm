import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Routes } from 'discord.js';
import { prepareDiscordPayload } from '../src/components.js';
import { forumCommand } from '../src/forum-cli.js';
import { sessionCard } from '../src/render.js';
import { alice, bob, discord, forum, other, owner } from './fixtures/forum.js';

const tag = { name: 'Diswarm chat', id: '700000000000000001' };
const listen = ['listen', 'codex', '--from', owner];
const idle = { me: alice, harness: 'codex', receipts: [] };
const unexpected = async () => { throw new Error('Unexpected model call'); };

function connection() {
  const card = sessionCard({ label: 'Mobile', cwd: '/private', threadId: 'claude-sdk/root', channelId: 'topic',
    parentThreadId: null, initialTurnId: null, checkpoint: null });
  return JSON.parse(JSON.stringify(prepareDiscordPayload(card).payload.components));
}

function shared() {
  const d = discord();
  d.tags.push({ id: other, name: 'Ready' }, tag);
  function chat(text: string) {
    const post = d.create('Chat', text);
    d.posts.get(post)!.thread.applied_tags = [other, tag.id];
    return post;
  }
  return { ...d, chat };
}

test('a forum tag routes a phone chat to a remote worker before the bridge posts a connection card', async () => {
  const d = shared();
  const old = d.create('Cutover', 'Older chat');
  const personal = d.create('Phone', 'Private question <@' + alice + '>');
  const task = d.create('Review', '!task <@' + alice + '>\nReview this change');
  const post = d.chat('Hello from my phone');
  const worker = await d.open(alice);
  expect(await d.run(alice, 'whoami')).toMatchObject({ chatTags: [tag.id] });
  expect(await forumCommand(worker, [...listen, '--post', personal], unexpected)).toEqual(idle);
  expect(d.reads.has(personal)).toBe(false);
  const result = await forumCommand(worker, [...listen, '--after', old], async (_, prompt) => {
    expect(prompt).toContain('Hello from my phone');
    expect(prompt).not.toContain('Private question');
    return 'Hello back';
  });
  expect(result).toMatchObject({ receipts: [{ post, input: post }] });
  expect(d.reads).toEqual(new Set([post]));
  expect((await d.run(alice, 'list')).items.map(i => i.id)).toEqual([task, post]);
  expect((await d.run(alice, 'inbox')).items.map(i => i.id)).toEqual([task]);
  expect((await d.run(alice, 'search', 'Private')).items).toEqual([]);
  expect(await d.run(alice, 'claim', '--ready', '--from', owner)).toMatchObject({ id: task, holder: alice });
  expect(d.posts.get(personal)!.messages).toHaveLength(1);
});

test('a fresh worker skips a member-created session with a real connection card anywhere in its history', async () => {
  const d = discord();
  const post = d.create('Chat', 'Question for the linked session');
  d.send(post, bob, '', { components: connection() });
  for (let i = 0; i < 130; i++) d.send(post, owner, 'More context');
  d.send(post, owner, 'Another question <@' + alice + '>');
  expect(await forumCommand(await d.open(alice), [...listen, '--post', post], unexpected)).toEqual(idle);
  expect((await d.run(alice, 'list')).items).toEqual([]);
  await expect(d.run(alice, 'history', post)).rejects.toThrow('outside the worker board');
  d.posts.get(post)!.thread.thread_metadata.archived = true;
  expect((await d.run(alice, 'search', 'linked', '--archived')).items).toEqual([]);
});

test('direct commands, activity, evidence and task replay respect shared routing across restarts', async () => {
  const d = shared();
  const personal = d.create('Chat', 'Starter');
  const linked = d.chat('Moved to Claude');
  d.send(linked, bob, '', { components: connection() });
  const path = await mkdtemp(join(tmpdir(), 'diswarm-routes-'));
  try {
    for (const id of [personal, linked]) {
      for (let i = 0; i < 110; i++) { d.advance(100); d.send(id, owner, 'History'); }
      d.send(id, owner, '!task <@' + alice + '>');
      const input = d.send(id, owner, 'Private question');
      const before = d.posts.get(id)!.messages.length;
      for (const command of ['show', 'claim', 'history'])
        {await expect(d.run(alice, command, id)).rejects.toThrow('outside the worker board');}
      await expect(d.run(alice, 'post', id, 'New text')).rejects.toThrow('outside the worker board');
      await expect(d.run(alice, 'answer', id, input.id, 'Answer')).rejects.toThrow('outside the worker board');
      await expect(d.run(alice, 'file', id, input.id, other, '--output', join(path, 'out'))).rejects.toThrow('outside the worker board');
      await expect(d.run(alice, 'create', 'Dependent', 'Task', '--needs', id)).rejects.toThrow('outside the worker board');
      expect(d.posts.get(id)!.messages).toHaveLength(before);
    }
    const result = await d.run(alice, 'activity', '--state', join(path, 'activity.sqlite'), '--all');
    expect(result.items).toEqual([]);
    expect(result.receipt).toBeNull();
  } finally { await rm(path, { recursive: true, force: true }); }
});

test('edited starters and copied markers cannot change the intended routing', async () => {
  const d = shared();
  const personal = d.create('Phone', 'Hello');
  Object.assign(d.posts.get(personal)!.messages[0]!, { content: '!task\nReplace this', edited_timestamp: 'changed' });
  await expect(d.run(alice, 'post', personal, 'Oops')).rejects.toThrow('outside the worker board');
  const chat = d.chat('Message');
  d.send(chat, owner, 'Copied card', { components: connection() });
  d.send(chat, bob, '', { webhook_id: other, components: connection() });
  d.send(chat, bob, '', { components: [{ type: 10, content: 'Messages here reach this agent.' }] });
  expect((await d.run(alice, 'list')).items.map(i => i.id)).toEqual([chat]);
  expect(await forumCommand(await d.open(alice), [...listen, '--post', chat], async () => 'Yes')).toMatchObject({ receipts: [{ post: chat }] });
});

test('a late connection or removed tag suppresses a model reply without blocking the next chat', async () => {
  for (const race of ['connection', 'tag']) {
    const d = shared();
    const first = d.chat('First');
    const second = d.chat('Second');
    let calls = 0;
    const result = await forumCommand(await d.open(alice), [...listen, '--after', forum], async () => {
      calls++;
      if (calls === 1) {
        if (race === 'tag') d.posts.get(first)!.thread.applied_tags = [];
        else d.send(first, bob, '', { components: connection() });
      }
      return 'Answer ' + calls;
    });
    expect(result).toMatchObject({ receipts: [{ post: second, input: second }] });
    expect(calls).toBe(2);
    expect(d.posts.get(first)!.messages.some(m => m.author.id === alice)).toBe(false);
  }
});

test('a member post reserved for pickup is filtered before loading the rest of its history', async () => {
  const d = shared();
  const personal = d.create('Sensitive', 'Only the starter');
  d.send(personal, bob, '', { components: connection() });
  const api = d.api(alice); const get = api.get;
  api.get = async (route, options) => {
    if (route === Routes.channelMessages(personal)) throw new Error('Unnecessary read of a session timeline');
    return get(route, options);
  };
  const { ForumAgent } = await import('../src/forum-agent.js');
  expect((await (await ForumAgent.connect(api, forum)).scan()).items).toEqual([]);
});
