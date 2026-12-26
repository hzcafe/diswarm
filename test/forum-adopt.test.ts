import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { adoptTrial } from '../scripts/live/forum-adopt.js';
import { ForumAgent } from '../src/forum-agent.js';
import { forumCommand } from '../src/forum-cli.js';
import { alice, bob, discord, forum, inboxBot, other, owner } from './fixtures/forum.js';
import { briefFixture } from './fixtures/forum-brief.js';
import { phone } from './fixtures/forum-phone.js';

const reply = (message_id: string) => ({ message_reference: { message_id } });
const change = JSON.stringify({ files: [{ path: 'receipt.txt', text: 'aqua\n' }] });
const verdict = 'APPROVE\nMatches the request.';

function convert(d: ReturnType<typeof briefFixture>, anchored = true) {
  const root = d.messages[0]!;
  const header = root.content.split('\n')[0]!;
  root.content = 'Put the approved color in receipt.txt.';
  root.attachments = [d.attachment('brief.md', Buffer.from('Use aqua.'))];
  d.send(d.post, owner, 'Private draft comment', { attachments: [d.attachment('ignore.zip', Buffer.from('ignored'))] });
  d.send(d.post, alice, 'Discarded guess');
  d.send(d.post, other, 'Other discussion');
  const control = d.send(d.post, owner, header + '\nOne line.', anchored ? reply(d.post) : {});
  d.reviewer[d.reviewer.indexOf('--after') + 1] = control.id;
  d.send(d.post, owner, 'Keep a trailing newline.');
  return control;
}

test('replying to the starter carries its brief and files to both workers, with no intervening history', async () => {
  using d = briefFixture('sample');
  const adoption = convert(d);
  const check = (prompt: string) => {
    expect(prompt).not.toMatch(/Private draft|ignore.zip|Discarded guess|Other discussion|fixture-secret/);
    const { history } = JSON.parse(prompt.split('\n').at(-1)!);
    expect(history).toMatchObject([
      { id: d.post, author: owner, text: 'Put the approved color in receipt.txt.', attachments: [{ name: 'brief.md', text: 'Use aqua.' }] },
      { id: adoption.id, author: owner, text: adoption.content },
      { author: owner, text: 'Keep a trailing newline.' }
    ]);
  };
  const shown = await d.run(alice, 'show', d.post);
  expect(shown.adoption).toMatchObject({ message: adoption.id, version: expect.stringMatching(/^[a-f0-9]{64}$/) });
  await d.work(async (_, prompt) => { check(prompt); return change; });
  expect(d.messages.at(-1)?.content).toContain('Brief SHA-256');
  await d.review(async (_, prompt) => { check(prompt); return verdict; });
  const child = await d.code(d.post);
  const checkout = await d.checkout(alice, child);
  expect(readFileSync(join(checkout.cwd, 'receipt.txt'), 'utf8')).toBe('aqua\n');
});

test('a fresh brief has no access to the previous conversation or its files', async () => {
  using d = briefFixture();
  const control = convert(d, false);
  const check = (prompt: string) => {
    expect(prompt).not.toMatch(/Private draft|ignored|approved color|Use aqua|Discarded guess|Other discussion/);
    expect(JSON.parse(prompt.split('\n').at(-1)!).history[0].id).toBe(control.id);
  };
  await d.work(async (_, prompt) => { check(prompt); return change; });
  await d.review(async (_, prompt) => { check(prompt); return verdict; });
});

test('anchored conversion rejects foreign, forwarded and nested references, altered starters and webhooks', async () => {
  const d = discord();
  const post = d.create('Review', 'Original');
  const note = d.send(post, owner, 'Details');
  for (const ref of [{ channel_id: other }, { guild_id: other }, { type: 1 }, { message_id: note.id }])
    {d.send(post, owner, '!task', { message_reference: { message_id: post, ...ref } });}
  d.send(post, other, '!task', reply(post));
  d.send(post, owner, '!task', { ...reply(post), webhook_id: other });
  expect((await d.run(bob, 'show', post)).state).toBe('discussion');
  for (const invalid of [{ edited_timestamp: 'changed' }, { webhook_id: other }, { content: '!cancel' }]) {
    const id = d.create('Review', 'Keep out');
    Object.assign(d.posts.get(id)!.messages[0]!, invalid);
    d.send(id, owner, '!task', reply(id));
    expect((await d.run(bob, 'show', id)).state).toBe('discussion');
  }
});

test('editing an adopted source during work or review fences publication', async () => {
  for (const during of ['author', 'reviewer']) {
    using d = briefFixture();
    convert(d);
    const edit = () => { d.messages[0]!.edited_timestamp = 'changed'; };
    const run = async () => {
      await d.work(async () => { if (during === 'author') edit(); return change; });
      await d.review(async () => { edit(); return verdict; });
    };
    await expect(run()).rejects.toThrow();
    const result = await d.run(alice, 'show', d.post);
    expect(result.state).toBe('discussion');
    expect(d.messages.some(m => m.content.startsWith('!accept'))).toBe(false);
    expect(d.messages.some(m => m.content.startsWith('!submit'))).toBe(during === 'reviewer');
    await expect(d.run(alice, 'claim', d.post)).rejects.toThrow('unavailable');
  }
});

test('the original bot adopts once by version across response loss, restart and subsequent claims', async () => {
  const d = discord();
  const gate = d.create('Build', '!task', bob);
  const post = d.create('Review', 'Use the build', alice);
  const before = await d.run(alice, 'show', post);
  expect(before.starterVersion).toMatch(/^[0-9a-f]{64}$/);
  const transport = d.api(alice); const send = transport.post;
  transport.post = async (...args) => { await send(...args); throw new Error('Lost response'); };
  const args = [post, '--for', bob, '--needs', gate, '--project', 'sample', '--version', before.starterVersion!];
  await expect(d.run(bob, 'adopt', ...args)).rejects.toThrow('creator');
  await expect(d.run(alice, 'adopt', post, '--version', 'f'.repeat(64))).rejects.toThrow('starter');
  await expect(d.run(alice, 'adopt', post)).rejects.toThrow('version');
  await expect(d.run(alice, 'adopt', ...args, '--needs', post)).rejects.toThrow('older');
  await expect(forumCommand(await ForumAgent.connect(transport, forum, d.now), ['adopt', ...args]))
    .resolves.toMatchObject({ state: 'waiting', project: 'sample', assignee: bob, needs: [gate] });
  await d.run(bob, 'claim', gate);
  await d.run(bob, 'done', gate, 'Built');
  const shown = await d.run(alice, 'adopt', ...args);
  expect(shown).toMatchObject({ state: 'ready', adoption: { version: before.starterVersion } });
  await expect(d.run(alice, 'adopt', post, '--version', before.starterVersion!)).rejects.toThrow('already');
  expect(d.posts.get(post)!.messages).toHaveLength(2);
  const plain = d.create('Second', 'Early control', alice);
  const preview = await d.run(alice, 'show', plain);
  const retry = [plain, '--version', preview.starterVersion!];
  await d.run(alice, 'adopt', ...retry);
  await d.run(bob, 'claim', plain);
  expect(await d.run(alice, 'adopt', ...retry)).toMatchObject({ state: 'claimed', holder: bob });
  expect(d.posts.get(plain)!.messages).toHaveLength(3);
});

test('stale and archived starter previews cannot open tasks', async () => {
  const d = discord();
  const post = d.create('Review', 'Original', alice);
  const { thread, messages } = d.posts.get(post)!;
  const { starterVersion } = await d.run(alice, 'show', post);
  messages[0]!.content = 'Replacement';
  await expect(d.run(alice, 'adopt', post, '--version', starterVersion!)).rejects.toThrow('starter');
  const fresh = await d.run(alice, 'show', post);
  thread.thread_metadata.archived = true;
  await expect(d.run(alice, 'adopt', post, '--version', fresh.starterVersion!)).rejects.toThrow('archived');
  expect(messages).toHaveLength(1);
});

test('an in-flight chat yields to the task and the same listener still answers its next post', async () => {
  const d = discord();
  const before = d.create('Unrelated', 'Old', other);
  const post = d.create('Discuss', 'Implement a fix.');
  const next = d.create('Next', 'Reply here.');
  const run = async () => forumCommand(await d.open(alice),
    ['listen', 'codex', '--from', owner, '--after', before, '--limit', '1'], async (_, prompt) => {
      if (prompt.includes('Implement a fix.')) {
        d.send(post, owner, '!task <@' + alice + '>', reply(post));
        return 'Late response';
      }
      expect(prompt).toContain('Reply here.');
      return 'Second answer';
    });
  expect(await run()).toMatchObject({ receipts: [{ post: next, input: next }] });
  expect(await run()).toMatchObject({ receipts: [] });
  expect(d.posts.get(post)!.messages.map(m => m.author.id)).toEqual([owner, owner]);
  expect((await d.run(alice, 'claim', '--ready', '--from', owner)).id).toBe(post);
  expect(d.reads.has(before)).toBe(false);
});

test('changing the starter between adoption and confirmation fails closed', async () => {
  const d = discord();
  const post = d.create('Chat', 'Original', alice);
  const { starterVersion } = await d.run(alice, 'show', post);
  const transport = d.api(alice); const send = transport.post;
  transport.post = async (...args) => {
    const sent = await send(...args);
    d.posts.get(post)!.messages[0]!.content = 'Different';
    return sent;
  };
  await expect(forumCommand(await ForumAgent.connect(transport, forum, d.now), ['adopt', post, '--version', starterVersion!]))
    .rejects.toThrow('unconfirmed');
  expect((await d.run(bob, 'show', post)).state).toBe('discussion');
  await expect(d.run(bob, 'claim', post)).rejects.toThrow('unavailable');
});

test('the scoped bot pilot adopts its own post and verifies the brief without touching the neighboring post', async () => {
  const d = discord();
  d.create('Unrelated', '!task');
  let post = '';
  const result = await adoptTrial(d.api(alice), forum, alice, id => { post = id; });
  expect(result).toMatchObject({ post, writes: 5, messages: 5, lostResponse: true, replayWrites: 0, staleDenied: true });
  expect(d.reads).toEqual(new Set([post]));
});

test('the Inbox can cite an adopted starter but cannot import the surrounding conversation as evidence', async () => {
  const d = discord();
  const post = d.create('Preview', 'Which preview format?');
  const draft = d.send(post, owner, 'Earlier draft only');
  d.send(post, owner, '!task via <@' + inboxBot + '>', reply(post));
  await d.run(alice, 'claim', post);
  const cite = (id: string) => d.run(alice, 'block', post, 'Select a format', '--option', 'Still', '--option', 'GIF', '--source', id);
  await expect(cite(draft.id)).rejects.toThrow('evidence');
  const pending = await cite(post);
  await using ui = phone(d, { bot: inboxBot, allowAnswers: true });
  const list = await ui.interact();
  const detail = await ui.interact(list.press('Answer 1'));
  expect(JSON.stringify(detail.embeds)).toContain('Which preview format?');
  expect(JSON.stringify(detail)).not.toContain('Earlier draft');
  const preview = await ui.interact(...detail.select('Still'));
  expect((await ui.interact(preview.press('Post answer'))).content).toContain('Answer posted');
  expect(d.posts.get(post)!.messages.at(-1)?.message_reference?.message_id).toBe(pending.revision);
  const plain = d.create('Fresh brief', 'Original chat');
  d.send(plain, owner, '!task\nUse new instructions.');
  await d.run(alice, 'claim', plain);
  await expect(d.run(alice, 'block', plain, 'Check', '--source', plain)).rejects.toThrow('evidence');
});
