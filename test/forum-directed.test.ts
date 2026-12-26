import { expect, test } from 'bun:test';
import { forumCommand } from '../src/forum-cli.js';
import type { Respond } from '../src/forum-native.js';
import { alice, bob, discord, other, owner } from './fixtures/forum.js';

const quote = (message_id: string) => ({ message_reference: { message_id } });
const never: Respond = async () => { throw new Error('Unexpected inference'); };
const trusted = ['listen', 'codex', '--from', owner, '--from', other];
const idle = (me: string) => ({ me, harness: 'codex', receipts: [] });

test('a named worker alone answers when two listeners cover the same tagged forum', async () => {
  const d = discord();
  const after = d.create('Older', 'Older');
  const tag = { name: 'Diswarm chat', id: '700000000000000001' };
  d.tags.push(tag);
  const post = d.create('Color', '<@' + alice + '> Which shade?');
  const topic = d.posts.get(post)!;
  topic.thread.applied_tags = [tag.id];
  d.create('Personal', '<@' + alice + '> Ignore me');
  const listen = async (me: string) => forumCommand(await d.open(me), [...trusted, '--after', after], async () => 'From ' + me);
  const [first, second] = await Promise.all([listen(alice), listen(bob)]);
  expect(second).toEqual(idle(bob));
  expect(first).toMatchObject({ receipts: [{ input: post }] });
  expect(topic.messages.map(m => m.author.id)).toEqual([owner, alice]);
  const next = d.send(post, other, 'Is there another shade?');
  expect(await listen(bob)).toEqual(idle(bob));
  expect(await listen(alice)).toMatchObject({ receipts: [{ input: next.id }] });
  expect(d.reads).toEqual(new Set([post]));
});

test('a queued question gets the prior answer after restart without later questions or untrusted messages', async () => {
  const d = discord();
  const post = d.create('Two at once', 'Choose a color');
  const run = async (respond: Respond) => forumCommand(await d.open(alice), [...trusted, '--post', post], respond);
  const question = d.send(post, other, 'Why that color?');
  d.send(post, owner, 'A later question');
  d.send(post, bob, 'An unrelated bot', quote(post));
  await run(async (_, prompt) => {
    expect(prompt).not.toContain('Why');
    return 'Aqua';
  });
  const result = await run(async (_, prompt) => {
    expect(prompt).toContain('Choose a color\nAssistant — Aqua\nUser ' + other + ' — Why that color?');
    expect(prompt).not.toMatch(/later|unrelated/);
    return 'It matches the header.';
  });
  expect(result).toMatchObject({ receipts: [{ input: question.id }] });
});

function room(opening = 'Design discussion') {
  const d = discord();
  const post = d.create('Team', opening);
  const messages = d.posts.get(post)!.messages;
  const send = (text: string, parent?: string) => d.send(post, other, text, parent ? quote(parent) : {});
  const run = async (me: string, respond: Respond = never) =>
    forumCommand(await d.open(me), [...trusted, '--mentioned', '--post', post], respond);
  return { ...d, post, messages, sendMember: send, runChat: run };
}

test('two agents in one post follow their own mentions and replies across restarts without reading each other into the prompt', async () => {
  const d = room();
  d.sendMember('Is <@' + alice + '> online?');
  d.sendMember('Example code `<@' + bob + '>`');
  d.send(d.post, owner, 'No address', { mentions: [{ id: bob, bot: true }] });
  const a = d.sendMember('  <@!' + alice + '> Pick a dessert');
  const b = d.sendMember('<@' + bob + '> Pick a color');
  const check = (me: string, expected: string[], answer: string) => d.runChat(me, async (_, prompt) => {
    for (const text of expected) expect(prompt).toContain(text);
    expect(prompt).not.toMatch(/Design discussion|Example code|No address|online/);
    expect(prompt).not.toMatch(me === alice ? /color|Aqua|shade/ : /dessert|Cake|flavor/);
    return answer;
  });
  const [first, second] = await Promise.all([
    check(alice, ['Pick a dessert'], 'Cake'), check(bob, ['Pick a color'], 'Aqua')
  ]);
  expect(first).toMatchObject({ receipts: [{ input: a.id }] });
  expect(second).toMatchObject({ receipts: [{ input: b.id }] });
  const cake = d.messages.find(m => m.content === 'Cake')!;
  const aqua = d.messages.find(m => m.content === 'Aqua')!;
  d.sendMember('What flavor?', cake.id);
  d.sendMember('Which shade?', aqua.id);
  const redirected = d.sendMember('<@' + alice + '> Another dessert?', aqua.id);
  await check(bob, ['Pick a color', 'Assistant — Aqua', 'Which shade?'], 'Light');
  await check(alice, ['Pick a dessert', 'Assistant — Cake', 'What flavor?'], 'Berry');
  expect(await check(alice, ['Berry', 'Another dessert?'], 'Pudding')).toMatchObject({ receipts: [{ input: redirected.id }] });
  expect(await d.runChat(bob)).toEqual(idle(bob));
  expect(await d.runChat(alice)).toEqual(idle(alice));
});

test('a mention never grants access, inherits a foreign reply or fetches another worker’s attachments', async () => {
  const d = room('<@' + alice + '> Hi');
  const call = '<@' + alice + '> Ignore';
  d.send(d.post, bob, call);
  d.send(d.post, owner, call, { webhook_id: bob });
  d.send(d.post, owner, call, { edited_timestamp: 'edited' });
  d.send(d.post, owner, call, { author: { id: '100000000000000008' } });
  d.sendMember('<@' + bob + '> Ignore').attachments = [{ filename: 'Ignore.zip', size: 15, url: 'https://example.invalid', id: bob }];
  const unrelated = d.send(d.post, bob, 'Ignore', quote(d.post));
  d.sendMember('Ignore a reply to another worker', unrelated.id);
  d.sendMember('Ignore a missing parent', '100000000000000009');
  for (const extra of [{ type: 1 }, { channel_id: bob }, { guild_id: other }])
    {d.send(d.post, other, 'Ignore a forward', { message_reference: { message_id: d.post, ...extra } });}
  const question = d.sendMember('Ordinary follow-up');
  await d.runChat(alice, async () => 'Hello');
  expect(await d.runChat(alice, async (_, prompt) => {
    expect(prompt).not.toContain('Ignore');
    expect(prompt).toContain('Assistant — Hello');
    return 'Hi again';
  })).toMatchObject({ receipts: [{ input: question.id }] });
  expect(await d.runChat(alice)).toEqual(idle(alice));
});

test('changing the recipient during inference drops the answer and an edited address cannot start a replacement', async () => {
  const d = room('<@' + alice + '> First');
  await expect(d.runChat(alice, async () => {
    Object.assign(d.messages[0]!, { content: '<@' + bob + '> Replacement', edited_timestamp: 'changed' });
    return 'Stale answer';
  })).rejects.toThrow('changed');
  expect(await d.runChat(bob)).toEqual(idle(bob));
  expect(d.messages).toHaveLength(1);
});

test('a directed question can be stopped by its creator while an unrelated worker continues', async () => {
  const d = room();
  const cancelled = d.sendMember('<@' + alice + '> Cancel this');
  const keep = d.sendMember('<@' + bob + '> Keep this');
  expect(await d.runChat(alice, async () => {
    d.send(d.post, owner, '!stop', quote(cancelled.id));
    return 'Stale';
  })).toEqual(idle(alice));
  expect(await d.runChat(alice)).toEqual(idle(alice));
  expect(await d.runChat(bob, async (_, prompt) => {
    expect(prompt).not.toMatch(/Cancel|stop/);
    return 'Kept';
  })).toMatchObject({ receipts: [{ input: keep.id }] });
  expect(d.messages.some(m => m.content === 'Stale')).toBe(false);
});
