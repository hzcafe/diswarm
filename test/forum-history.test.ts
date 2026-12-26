import { expect, test } from 'bun:test';
import { MessageFlags } from 'discord.js';
import { alice, bob, discord, guild, inboxBot, other, owner, publisher } from './fixtures/forum.js';
import { phone } from './fixtures/forum-phone.js';

type Board = ReturnType<typeof discord>;
const settings = { bot: inboxBot, allowAnswers: true, forumQuestionOwners: { [publisher]: owner } };
const title = 'Preview format';

async function create(d: Board, name = title) {
  const post = d.create(name, '!task via <@' + inboxBot + '>\nExport');
  await d.run(alice, 'claim', post);
  return post;
}

async function ask(d: Board, post: string, text = 'Which preview?') {
  return (await d.run(alice, 'block', post, text)).revision;
}

function answer(d: Board, post: string, question: string, text: string) {
  return d.send(post, owner, '!clarify ' + text, { message_reference: { message_id: question } });
}

async function open(ui: ReturnType<typeof phone>, tab = 'Answered') {
  const inbox = await ui.interact('open');
  const list = await ui.interact(inbox.press('Forum questions'));
  return ui.interact(list.press(tab));
}

test('a fresh phone recovers exact replies and still-pending questions from one archived post without reopening it', async () => {
  const d = discord();
  const post = await create(d);
  const first = await ask(d, post);
  const reply = answer(d, post, first, 'First frame');
  const next = await ask(d, post, 'What size?');
  const record = d.posts.get(post)!;
  record.thread.thread_metadata.archived = true;
  const saved = JSON.stringify(record);
  await using ui = phone(d, settings);
  d.reads.clear();
  const list = await ui.interact();
  expect(list.content).toContain('0 waiting');
  expect(d.reads.size).toBe(0);
  const history = await ui.interact(list.press('Answered'));
  const prefix = 'https://discord.com/channels/' + guild + '/' + post + '/';
  expect(history.content).toContain('Which preview?');
  expect(history.content).toContain('First frame');
  expect(history.content).toContain('Archived');
  expect(history.content).not.toContain('What size?');
  expect(history.buttons.slice(0, 2).map(b => b.url)).toEqual([prefix + first, prefix + reply.id]);
  const active = await create(d, 'Active');
  await ask(d, active);
  d.reads.clear();
  const queue = await ui.interact(history.press('Archived questions'));
  expect(d.reads).toEqual(new Set([post]));
  expect(queue.content).toContain('1 waiting');
  expect(queue.content).toContain('What size?');
  expect(queue.buttons[0]?.url).toBe(prefix + next);
  expect(queue.buttons.map(b => b.label)).not.toContain('Answer 1');
  expect(JSON.stringify(record)).toBe(saved);
  record.thread.thread_metadata.archived = false;
  expect((await ui.interact(queue.press('Refresh'))).content).toContain('0 waiting');
  const waiting = await ui.interact(queue.press('Forum questions'));
  expect(waiting.content).toContain('2 waiting');
  expect(waiting.content).toContain('What size?');
  expect(waiting.press('Answer 2')).toBeDefined();
});

test('a delegated question remains attributable across a lost response, an archive and an Inbox restart', async () => {
  const d = discord();
  const post = (await d.run(publisher, 'create', title, 'Export', '--inbox', owner, '--via', inboxBot)).id;
  await d.run(alice, 'claim', post);
  const id = await ask(d, post);
  const record = d.posts.get(post)!;
  {
    await using ui = phone(d, settings);
    const list = await ui.interact();
    const modal = await ui.interact(list.press('Answer 1'));
    const preview = await ui.interact(modal.modal, owner, true, 'Use the still');
    const rival = await ui.interact(modal.modal, owner, true, 'A different draft');
    const send = ui.rest.post;
    ui.rest.post = async (...args) => { await send(...args); throw new Error('Lost response'); };
    const posted = await ui.interact(preview.press('Post answer'));
    expect(posted.content).toContain('Answer posted');
    record.thread.thread_metadata.archived = true;
    ui.access.locked = true;
    expect((await ui.interact(preview.press('Post answer'))).content).toBe(posted.content);
    const conflict = await ui.interact(rival.press('Post answer'));
    expect(conflict.content).toContain('Already answered');
    expect(conflict.content).toContain('Use the still');
    expect(conflict.content).not.toContain('different draft');
    expect((await ui.interact(conflict.press('Answered'))).content).toContain('Use the still');
    ui.access.member = false;
    const revoked = await ui.interact(rival.press('Post answer'));
    expect(revoked.content).toContain('unavailable');
    expect(revoked.content).not.toContain('Use the still');
  }
  await using restarted = phone(d, settings);
  const history = await open(restarted);
  expect(history.content).toContain('<@' + owner + '> via <@' + inboxBot + '>');
  expect(history.content).toContain('<@' + alice + '>');
  expect(history.buttons[0]?.url).toEndWith('/' + post + '/' + id);
  expect(history.buttons[1]?.url).toEndWith('/' + post + '/' + record.messages.at(-1)!.id);
  expect(record.messages.filter(m => m.author.id === inboxBot)).toHaveLength(1);
  for (const options of [{ bot: inboxBot }, { ...settings, bot: bob }]) {
    await using revoked = phone(d, options);
    const denied = await revoked.interact(history.press('Refresh'));
    expect(denied.content).not.toContain('Use the still');
    expect(denied.buttons.some(b => !!b.url)).toBe(false);
  }
});

test('only accepted replies count, and a stale citation cannot surface the replacement evidence', async () => {
  const d = discord();
  const post = await create(d);
  const source = d.send(post, owner, 'Original');
  const question = (await d.run(alice, 'block', post, 'Choose a GIF', '--source', source.id)).revision;
  const ref = { message_reference: { message_id: question } };
  d.send(post, other, '!clarify Wrong member', ref);
  d.send(post, owner, '!clarify Webhook', { ...ref, webhook_id: owner });
  d.send(post, owner, '!clarify Edited', { ...ref, edited_timestamp: 'changed' });
  d.send(post, owner, '!clarify Forward', { message_reference: { message_id: question, type: 1 } });
  const actual = answer(d, post, question, 'Use a poster');
  const late = answer(d, post, question, 'Late reply');
  const last = await ask(d, post, 'Withdrawn');
  d.send(post, owner, '!cancel', { message_reference: { message_id: last } });
  await using ui = phone(d, settings);
  const history = await open(ui);
  expect(history.content).toContain('Choose a GIF');
  expect(history.content).toContain('Use a poster');
  expect(history.buttons.filter(b => b.url)).toHaveLength(2);
  expect(history.buttons[1]?.url).toEndWith('/' + actual.id);
  for (const ignored of ['Wrong member','Webhook','Edited','Forward','Late reply','Withdrawn']) expect(history.content).not.toContain(ignored);
  source.content = 'New private example';
  const stale = await ui.interact(history.press('Refresh'));
  expect(stale.content).toContain('Evidence changed or unavailable');
  expect(stale.content).toContain('Use a poster');
  expect(stale.content).not.toContain(source.content);
  actual.edited_timestamp = 'edited';
  const replay = await ui.interact(history.press('Refresh'));
  expect(replay.content).not.toContain('Use a poster');
  expect(replay.buttons[1]?.url).toEndWith('/' + late.id);
  expect((await d.run(bob, 'show', post)).decisions?.[0]?.answer?.id).toBe(late.id);
  late.edited_timestamp = 'edited';
  const invalid = await ui.interact(history.press('Refresh'));
  expect(invalid.content).not.toContain('Use a poster');
  expect(invalid.buttons.some(b => !!b.url)).toBe(false);
});

test('the archive is private to the current reader and skips sessions, managed tasks and other creators', async () => {
  const d = discord();
  await using ui = phone(d, settings);
  const live = await create(d);
  const session = await create(d, 'Linked');
  const managed = await create(d, 'Managed');
  const foreign = d.create('Other member', '!task', other);
  await d.run(alice, 'claim', foreign);
  for (const post of [live, session, managed, foreign]) {
    answer(d, post, await ask(d, post), 'Chosen for ' + post);
    d.posts.get(post)!.thread.thread_metadata.archived = true;
  }
  ui.store.saveBinding({ threadId: 'local', parentThreadId: null, channelId: session, label: 'ignore',
    cwd: '/private', initialTurnId: null, checkpoint: null });
  ui.board.act('discord:' + owner, 'managed', { action: 'create', channel: managed, recordAfter: managed, text: 'Separate', needs: [] });
  d.reads.clear();
  const page = await open(ui);
  expect(d.reads).toEqual(new Set([live]));
  expect(page.content).toContain('1 answered');
  expect(page.content).toContain('Chosen for ' + live);
  const refresh = page.press('Refresh');
  d.reads.clear();
  for (const denied of [await ui.interact(refresh, other), await ui.interact(refresh, owner, false)]) {
    expect(denied.flags).toBe(MessageFlags.Ephemeral);
    expect(denied.content).not.toContain('Chosen');
  }
  ui.access.member = false;
  expect((await ui.interact(refresh)).content).toContain('unavailable');
  expect(d.reads.size).toBe(0);
  ui.access.member = true;
  d.beforeRead.set(live, () => { ui.access.bot = false; });
  const revoked = await ui.interact(refresh);
  expect(revoked.buttons).toEqual([]);
  expect(revoked.content).not.toContain(live);
  ui.access.bot = true;
  d.beforeRead.set(live, () => { d.posts.get(live)!.thread.parent_id = other; });
  const moved = await ui.interact(refresh);
  expect(moved.content).toContain('could not be checked');
  expect(moved.content).not.toContain(live);
});

test('a long decision log pages by answer, safely abbreviates mentions and rechecks each post once per refresh', async () => {
  const d = discord();
  const post = await create(d, '⭐'.repeat(90));
  const replies = [];
  for (let i = 0; i < 7; i++) {
    const item = await ask(d, post, 'Question ' + i + ' <@' + other + '> ' + '*'.repeat(550));
    replies.push(answer(d, post, item, 'Answer ' + i + ' @everyone ' + '_'.repeat(600)));
  }
  for (let i = 0; i < 120; i++) d.send(post, alice, 'Discussion');
  await using ui = phone(d, settings);
  const seen: string[][] = [];
  const check = ui.board.postAccess.readPosts!;
  ui.board.postAccess.readPosts = (user, ids) => { seen.push(ids); return check(user, ids); };
  const first = await open(ui);
  expect(first.content).toContain('7 answered');
  expect(first.content).toContain('Page 1 of 3');
  expect(first.content).toContain('Answer 6');
  expect(first.content).not.toContain('Answer 3');
  expect(first.buttons[1]?.url).toEndWith('/' + replies.at(-1)!.id);
  const middle = await ui.interact(first.press('Next'));
  expect(middle.content).toContain('Answer 3');
  expect(middle.content).not.toContain('Answer 0');
  const end = await ui.interact(middle.press('Next'));
  expect(end.content).toContain('Answer 0');
  expect(seen).toEqual([[post], [post], [post]]);
  expect((await ui.interact(end.press('Previous'))).content).toBe(middle.content);
  for (const page of [first, middle, end]) {
    expect(page.content.length).toBeLessThanOrEqual(2000);
    expect(page.content).not.toContain('@everyone');
    expect(page.content).not.toContain('<@' + other + '>');
    expect(page.allowedMentions).toEqual({ parse: [] });
    expect(page.components!.length).toBeLessThanOrEqual(5);
    for (const row of page.components!) expect(row.toJSON().components.length).toBeLessThanOrEqual(5);
  }
  const original = JSON.stringify(d.posts.get(post));
  d.beforeRead.set(post, () => { throw Object.assign(new Error('Lost access'), { status: 403 }); });
  const partial = await ui.interact(end.press('Refresh'));
  expect(partial.content).toContain('could not be checked');
  expect(partial.buttons.some(b => b.url)).toBe(false);
  d.beforeRead.clear();
  expect((await ui.interact(partial.press('Refresh'))).content).toBe(first.content);
  expect(JSON.stringify(d.posts.get(post))).toBe(original);
});
