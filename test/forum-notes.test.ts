import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { MessageFlags, Routes } from 'discord.js';
import { ForumAgent } from '../src/forum-agent.js';
import { taskBrief } from '../src/forum-brief.js';
import { forumCommand } from '../src/forum-cli.js';
import { alice, bob, discord, forum, inboxBot, other, owner } from './fixtures/forum.js';
import { phone } from './fixtures/forum-phone.js';
import { reviewFixture } from './fixtures/forum-review.js';
import { decisionCommands } from '../src/discord-commands.js';

function trial() {
  const d = reviewFixture();
  const post = d.create('Plan', '!task', alice);
  const notes = async (actor = alice, ...args: string[]) => forumCommand(await d.open(actor), ['notes', post, ...args]);
  const file = join(d.dir, 'plan.md');
  const save = async (actor: string, base: string, body: string) => {
    await Bun.write(file, body);
    return notes(actor, '--version', base, '--file', file);
  };
  const messages = d.posts.get(post)!.messages;
  return { ...d, notes, post, save, file, messages, [Symbol.dispose]: d.cleanup };
}

const reply = (id: string) => ({ message_reference: { message_id: id } });

test('a creator enables public task notes, other workers replace them, and a new reader recovers history', async () => {
  using d = trial();
  expect(await d.notes()).toMatchObject({ version: '0', body: '' });
  await expect(d.save(bob, '0', 'Uninvited')).rejects.toThrow(/creator/);
  const first = '# Plan\n- Build 🔧\n';
  await d.save(alice, '0', first);
  const v1 = d.messages.at(-1)!.id;
  const second = first + '- Review\n';
  const revision = await d.save(bob, v1, second);
  const v2 = d.messages.at(-1)!.id;
  expect(revision).toMatchObject({ version: v2, author: bob, body: second });
  expect(await d.save(bob, v1, second)).toEqual(revision);
  expect(await d.save(alice, v2, second)).toEqual(revision);
  await expect(d.save(alice, v1, 'Stale draft')).rejects.toThrow(v2);
  expect(d.messages).toHaveLength(3);
  expect(d.messages.at(-1)?.message_reference?.message_id).toBe(v1);
  expect(await d.notes(inboxBot)).toEqual(revision);
  expect(await d.notes(bob, '--version', v1)).toMatchObject({ version: v1, author: alice, body: first });
  expect(await d.notes(bob, '--history')).toMatchObject({ versions: [{ version: v2, author: bob }, { version: v1, author: alice }] });
  expect(await d.run(bob, 'show', d.post)).toMatchObject({ notesVersion: v2, revision: d.post, state: 'ready' });
  await d.save(alice, v2, '');
  expect(await d.notes(bob)).toMatchObject({ body: '', version: d.messages.at(-1)!.id });
  expect(await d.save(bob, v1, second)).toEqual(revision);
  expect(d.messages).toHaveLength(4);
});

test('a lost receipt is recovered on restart and a competing save reports the winning version', async () => {
  using d = trial();
  const rest = d.api(alice); const post = rest.post;
  await Bun.write(d.file, 'Review');
  const args = ['notes', d.post, '--version', '0', '--file', d.file];
  const open = () => ForumAgent.connect(rest, forum, d.now);
  let offline = false;
  const get = rest.get;
  rest.get = async (...input) => { if (offline) throw new Error('Offline'); return get(...input); };
  rest.post = async (...input) => { await post(...input); offline = true; throw new Error('Lost response'); };
  await expect(forumCommand(await open(), args)).rejects.toThrow();
  const first = d.messages.at(-1)!.id;
  expect(await forumCommand(await d.open(alice), args)).toMatchObject({ version: first, body: 'Review' });
  expect(d.messages).toHaveLength(2);
  offline = false;
  let winner = '';
  rest.post = async (...input) => {
    winner = d.send(d.post, owner, '!notes\nFrom mobile', reply(first)).id;
    return post(...input);
  };
  await Bun.write(d.file, 'Collision');
  await expect(forumCommand(await open(), ['notes', d.post, '--version', first, '--file', d.file])).rejects.toThrow(/conflict/i);
  expect(await d.notes(bob)).toMatchObject({ author: owner, version: winner, body: 'From mobile' });
  await expect(d.notes(bob, '--version', d.messages.at(-1)!.id)).rejects.toThrow();
  expect(d.messages).toHaveLength(4);
  expect(await d.notes(bob, '--history')).toMatchObject({
    conflicts: [{ message: d.messages.at(-1)!.id, base: first, author: alice, current: winner }]
  });
});

test('reply ancestry, edits, Discord forwards and webhooks cannot add unauthorized versions or change a task brief', async () => {
  using d = trial();
  const old = d.create('Unrelated', '!task', other);
  d.send(d.post, owner, '!notes\nBefore opt-in', reply(d.post));
  await d.run(bob, 'claim', d.post);
  const before = await (await d.open(bob)).snapshot()(d.post);
  const brief = await taskBrief(before);
  await d.save(alice, '0', 'Not a new instruction');
  const id = d.messages.at(-1)!.id;
  for (const extra of [{ ...reply(id), webhook_id: other }, { ...reply(id), edited_timestamp: 'changed' },
    { message_reference: { message_id: id, type: 1 } }, { message_reference: { message_id: id, channel_id: old } }, reply(d.post), {}])
    {d.send(d.post, bob, '!notes\nIgnored', extra);}
  const now = d.send(d.post, owner, '!notes\n!cancel\n@everyone', reply(id));
  expect(await d.notes(bob)).toMatchObject({ body: '!cancel\n@everyone', version: now.id });
  const after = await (await d.open(bob)).snapshot()(d.post);
  expect(before.task).toEqual(after.task);
  expect((await taskBrief(after)).history).toEqual(brief.history);
  expect(d.reads.has(old)).toBe(false);
});

test('validate public notes as UTF-8 Markdown and recheck the attachment, source and post after download', async () => {
  using d = trial();
  await expect(d.save(alice, '0', '🍀'.repeat(50001))).rejects.toThrow();
  await Bun.write(d.file, new Uint8Array([255]));
  await expect(d.notes(alice,'--file',d.file,'--version','0')).rejects.toThrow(/UTF-8/);
  await expect(d.notes(alice,'--file',d.file)).rejects.toThrow();
  await expect(d.notes(alice,'--file','../other.md','--version','0')).rejects.toThrow();
  expect(d.messages).toHaveLength(1);
  const body = '🍀'.repeat(50000);
  await d.save(alice, '0', body);
  const rev = d.messages.at(-1)!;
  const file = rev.attachments[0]!;
  expect(file.size).toBe(200000);
  d.files.set(file.id, Buffer.alloc(file.size, 97));
  await expect(d.notes(bob)).rejects.toThrow(/digest/);
  await expect(d.save(alice, rev.id, 'Replace')).rejects.toThrow(/digest/);
  d.files.set(file.id, Buffer.from(body));
  const rest = d.api(bob); const get = rest.get;
  let reads = 0;
  rest.get = async (...input) => {
    if (input[0] === Routes.channelMessages(d.post) && ++reads === 2) rev.edited_timestamp = 'edited';
    return get(...input);
  };
  await expect(forumCommand(await ForumAgent.connect(rest, forum, d.now), ['notes', d.post])).rejects.toThrow();
  expect(d.messages).toHaveLength(2);
});

test('notes fail closed for discussions, archived writes, foreign forums and missing starters', async () => {
  using d = trial();
  const view = d.posts.get(d.post)!;
  const chat = d.create('Chat', 'Hello', alice);
  await expect(d.run(alice, 'notes', chat)).rejects.toThrow();
  await d.save(alice, '0', 'Remember this');
  const id = d.messages.at(-1)!.id;
  view.thread.thread_metadata.archived = true;
  expect(await d.notes(bob)).toMatchObject({ body: 'Remember this' });
  await expect(d.save(alice, id, 'Late')).rejects.toThrow(/archived/);
  view.thread.thread_metadata.archived = false;
  view.thread.parent_id = other;
  await expect(d.notes()).rejects.toThrow();
  view.thread.parent_id = forum;
  d.messages.shift();
  await expect(d.notes()).rejects.toThrow();
});

test('the phone shows the public revision and history only in its own task after fresh access checks', async () => {
  const d = discord();
  const post = d.create('Mobile', '!task');
  const p = { channelId: post };
  const v1 = d.send(post, owner, '!notes\nPlan', reply(post));
  const v2 = d.send(post, other, '!notes\nUpdate @everyone', reply(v1.id));
  expect(JSON.stringify(decisionCommands().toJSON())).toContain('Forum notes');
  await using f = phone(d, { bot: inboxBot });
  const page = await f.interact('notes', other, true, p);
  expect(page.deferred).toBe(MessageFlags.Ephemeral);
  expect(page.content).toContain('Update');
  expect(page.allowedMentions).toEqual({ parse: [] });
  expect(page.buttons.some(b => b.url?.endsWith('/' + v2.id))).toBe(true);
  const stale = d.send(post, owner, '!notes\nDo not show automatically', reply(v1.id));
  const warning = await f.interact(page.press('Refresh'), other, true, p);
  expect(warning.content).toContain('Skipped 1 stale edit');
  expect(warning.content).toContain('/' + stale.id);
  expect(warning.content).not.toContain('Do not show automatically');
  const older = page.press('Older');
  expect(older.length).toBeLessThanOrEqual(100);
  const previous = await f.interact(older, other, true, p);
  expect(previous.content).toContain('Plan');
  expect((await f.interact(previous.press('Current'), other, true, p)).content).toBe(warning.content);
  expect((await f.interact(older, owner, true, p)).content).not.toContain('Plan');
  expect((await f.interact(older, other, false, p)).content).not.toContain('Plan');
  expect((await f.interact(older, other, true, { channelId: d.create('Elsewhere','!task') })).content).not.toContain('Plan');
  f.access.member = false;
  expect((await f.interact(older, other, true, p)).content).not.toContain('Plan');
  expect(d.posts.get(post)!.messages).toHaveLength(4);
});

test('shared notes cannot read a linked session or a managed task through the public view', async () => {
  const d = discord();
  await using f = phone(d, { bot: inboxBot });
  const session = d.create('Session', '!task');
  f.store.saveBinding({ threadId: 'local', parentThreadId: null, channelId: session, label: 'secret',
    cwd: '/private', initialTurnId: null, checkpoint: null });
  const managed = d.create('Managed', '!task');
  f.board.act('discord:' + owner,'managed',{ action:'create',channel:managed,recordAfter:managed,text:'Private',needs:[] });
  for (const post of [session, managed]) {
    d.send(post, owner, '!notes\nHidden', reply(post));
    expect((await f.interact('notes', owner, true, { channelId: post })).content).not.toContain('Hidden');
    expect(d.reads.has(post)).toBe(false);
  }
});

test('an adopted task starts at its activation and the view handles multiple pages and disabled access', async () => {
  using d = trial();
  const post = d.create('Convert a chat', 'Original', owner);
  const activation = d.send(post, owner, '!task', reply(post));
  d.send(post, owner, '!notes\nBefore adoption', reply(post));
  const p = { channelId: post };
  await using enabled = phone(d, { bot: inboxBot });
  const empty = await enabled.interact('notes', owner, true, p);
  expect(empty.content).toContain('Off');
  expect(empty.buttons[0]?.url).toEndWith('/' + activation.id);
  const first = d.send(post, owner, '!notes\nOne', reply(activation.id));
  for (let i = 0; i < 101; i++) d.send(post, other, 'Chat');
  const second = d.send(post, other, '!notes\nTwo', reply(first.id));
  const third = d.send(post, owner, '!notes\n' + '🐛'.repeat(950), reply(second.id));
  const page = await enabled.interact(empty.press('Refresh'), owner, true, p);
  expect(page.content.length).toBeLessThanOrEqual(2000);
  expect(page.content.isWellFormed()).toBe(true);
  expect(page.buttons[0]?.url).toEndWith('/' + third.id);
  const older = await enabled.interact(page.press('Older'), owner, true, p);
  const oldest = await enabled.interact(older.press('Older'), owner, true, p);
  expect(oldest.content).toContain('One');
  expect((await enabled.interact(oldest.press('Newer'), owner, true, p)).content).toBe(older.content);
  d.reads.clear();
  await using off = phone(d, { bot: inboxBot, boardNotes: false });
  expect((await off.interact('notes', owner, true, p)).content).not.toContain('🐛');
  expect((await off.interact(page.press('Older'), owner, true, p)).content).not.toContain('Two');
  expect(d.reads.size).toBe(0);
});

test('Discord lock or access loss while reading the attachment fences the save and clears the private view', async () => {
  using d = trial();
  await d.save(alice, '0', 'Only in this task');
  const id = d.messages.at(-1)!.id;
  const metadata = d.posts.get(d.post)!.thread.thread_metadata;
  let attempts = 0;
  d.beforeRead.set(d.post, () => { if (++attempts === 2) metadata.locked = true; });
  await expect(d.save(bob, id, 'Race')).rejects.toThrow(/locked/);
  expect(d.messages).toHaveLength(2);
  await using f = phone(d, { bot: inboxBot });
  const p = { channelId: d.post };
  const first = await f.interact('notes', owner, true, p);
  expect(first.content).toContain('Read only');
  expect(first.content).toContain('Only in this task');
  d.beforeRead.set(d.post, () => { f.access.member = false; });
  const result = await f.interact(first.press('Refresh'), owner, true, p);
  expect(result.content).not.toContain('Only in this task');
  expect(result.buttons).toHaveLength(0);
});
