import { expect, test } from 'bun:test';
import { MessageFlags } from 'discord.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decisionCommands } from '../src/discord-commands.js';
import { temporaryDirectory } from '../src/temporary-directory.js';
import { alice, bob, discord, guild, inboxBot, other, owner } from './fixtures/forum.js';
import { phone } from './fixtures/forum-phone.js';

const settings = { bot: inboxBot, allowAnswers: true };
const via = ' via <@' + inboxBot + '>';
const delegate = '!hold' + via + '\nWaiting for release';
const reply = (message_id: string) => ({ message_reference: { message_id } });
const link = (post: string, message = post) => 'https://discord.com/channels/' + guild + '/' + post + '/' + message;

test('the creator can find assignments, waits, claims and outcomes without scanning sessions or other members’ work', async () => {
  const d = discord();
  await using ui = phone(d);
  expect(JSON.stringify(decisionCommands().toJSON())).toContain('Forum tasks');
  const chat = d.create('Chat', 'Hello');
  const stranger = d.create('Other member', '!task', other);
  const session = d.create('Private conversation', '!task');
  ui.store.saveBinding({ threadId: 'cli', parentThreadId: null, channelId: session, label: 'hidden',
    cwd: '/unused', initialTurnId: null, checkpoint: null });
  const managed = d.create('Managed post', '!task');
  ui.board.act('discord:' + owner, 'managed', { action: 'create', channel: managed, recordAfter: managed, text: 'Private', needs: [] });
  const archived = d.create('Auto archived', '!task', owner, { archived: true });
  const finished = d.create('Already finished', '!task');
  d.send(finished, owner, '!claim');
  const done = d.send(finished, owner, '!done Sent the preview');
  const cancelled = d.create('Retired', '!task');
  d.send(cancelled, owner, '!cancel Old plan');
  const parent = d.create('First task', '!task');
  d.create('Second task', '!task after <#' + parent + '>');
  d.create('Specific worker', '!task <@' + bob + '>');
  const post = d.create('Latest', '!task');
  const claim = d.send(post, alice, '!claim 60', reply(post));
  const start = await ui.interact('tasks');
  expect(start.deferred).toBe(MessageFlags.Ephemeral);
  expect(start.allowedMentions).toEqual({ parse: [] });
  for (const text of ['4 active', 'Claimed', '<@' + alice + '>', ':R>', 'Assigned to <@' + bob + '>', 'Waiting']) expect(start.content).toContain(text);
  expect(start.buttons[0]?.url).toBe(link(post, claim.id));
  expect(start.content).not.toContain(parent);
  expect(start.content).not.toContain('First task');
  const next = await ui.interact(start.press('Next'));
  expect(next.content).toContain('First task');
  expect((await ui.interact(next.press('Previous'))).content).toBe(start.content);
  expect((await ui.interact((await ui.interact('open')).press('Forum tasks'))).content).toBe(start.content);
  const questions = await ui.interact(next.press('Forum questions'));
  expect((await ui.interact(questions.press('Forum tasks'))).content).toBe(start.content);
  expect((await ui.interact(next.press('Private Inbox'))).content).toContain('My Inbox');
  expect(d.reads.has(archived)).toBe(false);
  const history = await ui.interact(start.press('History'));
  for (const text of ['Archived', 'Auto archived', 'Sent the preview', 'Cancelled', 'Old plan']) expect(history.content).toContain(text);
  expect(history.buttons.map(b => b.url)).toContain(link(finished, done.id));
  expect((await ui.interact(history.press('Active'))).content).toBe(start.content);
  for (const id of [managed, session, stranger]) expect(d.reads.has(id)).toBe(false);
  expect(history.content).not.toContain(chat);
});

test('a question, hold and failure link to their source even after reassignment and never ping or overflow', async () => {
  const d = discord();
  await using ui = phone(d, settings);
  const text = '<@' + other + '> @everyone ' + '*'.repeat(1750);
  const post = () => d.create('🐛'.repeat(49), '!task' + via);
  const failed = post();
  d.send(failed, owner, '!claim');
  const failure = d.send(failed, owner, '!fail ' + text);
  const held = post();
  const hold = d.send(held, owner, '!hold ' + text);
  d.send(held, owner, '!assign <@' + bob + '>');
  const blocked = post();
  d.send(blocked, owner, '!claim');
  const question = d.send(blocked, owner, '!block ' + text);
  d.send(blocked, owner, '!assign');
  const page = await ui.interact('tasks');
  expect(page.content.length).toBeLessThanOrEqual(2000);
  for (const label of ['Question', 'Paused', 'Failed', '!resume', '!reopen']) expect(page.content).toContain(label);
  expect(page.content).not.toContain('<@' + other + '>');
  expect(page.content).not.toContain('@everyone');
  expect(page.buttons.slice(0, 3).map(b => b.url)).toEqual([link(blocked, question.id), link(held, hold.id), link(failed, failure.id)]);
  expect(page.buttons.some(b => b.label.startsWith('Resume'))).toBe(false);
  d.send(failed, owner, '!reopen');
  expect((await ui.interact(page.press('Refresh'))).content).toContain('Ready');
});

test('resume requires a private preview, survives a restart and lost reply, and never lifts a later hold', async () => {
  const d = discord();
  await using dir = await temporaryDirectory(join(tmpdir(), 'forum-tasks-'));
  const config = { ...settings, path: join(dir.path, 'state.db') };
  const post = d.create('Draft', '!task' + via);
  const hold = d.send(post, owner, delegate);
  const rows = d.posts.get(post)!.messages;
  let confirm;
  {
    await using ui = phone(d, config);
    const start = await ui.interact('tasks');
    const button = start.press('Resume 1');
    const preview = await ui.interact(button);
    expect(preview.content).toContain(link(post, hold.id));
    for (const part of ['Waiting for release', 'public', '<@' + owner + '>', '<@' + inboxBot + '>']) expect(preview.content).toContain(part);
    expect((await ui.interact(preview.press('Back'))).content).toBe(start.content);
    expect((await ui.interact(button.replace('fResume:', 'fConfirm:'))).content).toContain('unavailable');
    expect(rows).toHaveLength(2);
    confirm = preview.press('Confirm resume');
  }
  await using ui = phone(d, config);
  const send = ui.rest.post;
  ui.rest.post = async (...args) => { await send(...args); throw new Error('Lost response'); };
  const [one, two] = await Promise.all([ui.interact(confirm), ui.interact(confirm)]);
  expect(rows).toHaveLength(3);
  const message = rows.at(-1)!;
  expect(one.content).toContain(link(post, message.id));
  expect(two.content).toBe(one.content);
  expect(message).toMatchObject({ author: { id: inboxBot }, message_reference: { message_id: hold.id } });
  expect(message.content).toContain('<@' + owner + '>');
  expect((await d.run(alice, 'show', post)).state).toBe('ready');
  expect((await ui.interact(one.press('Forum tasks'))).content).toContain('Ready');
  const later = d.send(post, owner, delegate);
  await ui.interact(confirm);
  expect(rows).toHaveLength(4);
  expect((await d.run(bob, 'show', post)).hold?.id).toBe(later.id);
});

test('a preview cannot cross user, channel, reassignment, permission, archive, membership or session boundaries', async () => {
  const d = discord();
  await using ui = phone(d, settings);
  const post = d.create('Draft', '!task' + via);
  d.send(post, owner, delegate);
  const preview = async () => (await ui.interact((await ui.interact('tasks')).press('Resume 1'))).press('Confirm resume');
  const first = await preview();
  for (const denied of [await ui.interact(first, other), await ui.interact(first, owner, false),
    await ui.interact(first, owner, true, { channelId: post })]) {
    expect(denied.flags).toBe(MessageFlags.Ephemeral);
    expect(denied.content).not.toContain('Draft');
  }
  d.send(post, owner, '!assign <@' + alice + '>');
  const unavailable = async (id: string) => expect((await ui.interact(id)).content).toContain('unavailable');
  await unavailable(first);
  const current = await preview();
  for (const who of [inboxBot, owner]) {
    ui.access.muted = who;
    await unavailable(current);
  }
  ui.access.muted = '';
  ui.access.locked = true;
  await unavailable(current);
  ui.access.locked = false;
  d.posts.get(post)!.thread.thread_metadata.archived = true;
  await unavailable(current);
  d.posts.get(post)!.thread.thread_metadata.archived = false;
  const access = ui.board.memberAccess;
  await access.confirm(other, (await access.preview(other, owner, true, 'Suspend')).panel, 'suspend');
  await access.confirm(other, (await access.preview(other, owner, false)).panel, 'restore');
  await unavailable(current);
  const last = await preview();
  d.beforeRead.set(post, () => { ui.access.member = false; });
  await unavailable(last);
  ui.access.member = true;
  ui.store.saveBinding({ threadId: 'cli', parentThreadId: null, channelId: post, label: 'hidden',
    cwd: '/unused', initialTurnId: null, checkpoint: null });
  await unavailable(last);
  expect(d.posts.get(post)!.messages).toHaveLength(3);
});

test('delegation requires both mentions, the correct bot and owner, a reply to the exact hold and the latest revision', async () => {
  const d = discord();
  await using ui = phone(d, settings);
  for (const [start, text] of [['!task', delegate], ['!task' + via, '!hold via <@' + alice + '>\nLater'],
    ['!task' + via, '!hold' + via + ' Later'], ['!task' + via, '!hold\n' + via.trim() + '\nLater']] as const) {
    const post = d.create('Manual', start);
    const held = d.send(post, owner, text);
    d.send(post, inboxBot, '!resume\n-# Resumed by <@' + owner + '> via Inbox · ' + held.id, reply(held.id));
    expect((await d.run(alice, 'show', post)).hold).toEqual({ id: held.id, reason: text.slice(5).trim() });
  }
  expect((await ui.interact('tasks')).buttons.some(b => b.label.startsWith('Resume'))).toBe(false);
  const post = d.create('Opt in', '!task' + via);
  const held = d.send(post, owner, delegate);
  const assign = d.send(post, owner, '!assign <@' + alice + '>');
  const content = '!resume\n-# Resumed by <@' + owner + '> via Inbox · ' + assign.id;
  d.send(post, alice, content, reply(held.id));
  d.send(post, inboxBot, content.replace(owner, other), reply(held.id));
  d.send(post, inboxBot, content.replace(assign.id, held.id), reply(held.id));
  d.send(post, inboxBot, content, reply(assign.id));
  d.send(post, inboxBot, '!resume', reply(held.id));
  d.send(post, inboxBot, content, { ...reply(held.id), webhook_id: inboxBot });
  d.send(post, inboxBot, content, { ...reply(held.id), edited_timestamp: 'now' });
  expect((await d.run(bob, 'show', post)).revision).toBe(assign.id);
  d.send(post, inboxBot, content, reply(held.id));
  expect(await d.run(bob, 'show', post)).toMatchObject({ state: 'ready', assignee: alice });
});

test('reassignment racing the public write invalidates the receipt and a fresh preview stays usable', async () => {
  const d = discord();
  await using ui = phone(d, settings);
  const post = d.create('Race', '!task' + via);
  d.send(post, owner, delegate);
  const preview = async () => ui.interact((await ui.interact('tasks')).press('Resume 1'));
  const first = await preview();
  const send = ui.rest.post;
  ui.rest.post = async (...args) => {
    d.send(post, owner, '!assign <@' + bob + '>');
    return send(...args);
  };
  expect((await ui.interact(first.press('Confirm resume'))).content).toContain('unavailable');
  const after = await d.run(alice, 'show', post);
  expect(after.state).toBe('blocked');
  expect(after.messages.at(-1)?.applied).toBe(false);
  ui.rest.post = send;
  const refreshed = await preview();
  expect(refreshed.content).toContain('Assigned to <@' + bob + '>');
  expect((await ui.interact(refreshed.press('Confirm resume'))).content).toContain('Hold lifted');
  expect(await d.run(alice, 'show', post)).toMatchObject({ state: 'ready', assignee: bob });
});

test('lost access clears old links, missing posts mark partial results and public buttons cannot open history', async () => {
  const d = discord();
  await using ui = phone(d, settings);
  const post = d.create('Hidden content', '!task');
  d.send(post, owner, delegate);
  const tasks = await ui.interact('tasks');
  d.reads.clear();
  for (const response of [await ui.interact(tasks.press('History'), owner, false), await ui.interact(tasks.press('Refresh'), other)]) {
    expect(response.flags).toBe(MessageFlags.Ephemeral);
    expect(response.content).not.toContain('Hidden');
  }
  expect(d.reads.size).toBe(0);
  d.beforeRead.set(post, () => { ui.access.bot = false; });
  const revoked = await ui.interact(tasks.press('Refresh'));
  expect(revoked.content).toContain('unavailable');
  expect(revoked.buttons).toEqual([]);
  ui.access.bot = true;
  d.beforeRead.set(post, () => { throw Object.assign(new Error('Gone'), { status: 404 }); });
  const partial = await ui.interact('tasks');
  expect(partial.content).toContain('could not be checked');
  expect(partial.content).not.toContain('Hidden');
  d.beforeRead.clear();
  expect((await ui.interact(partial.press('Refresh'))).content).toBe(tasks.content);
  expect(d.posts.get(post)!.messages).toHaveLength(2);
});
