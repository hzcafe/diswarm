import { expect, test } from 'bun:test';
import { MessageFlags } from 'discord.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { temporaryDirectory } from '../src/temporary-directory.js';
import { alice, bob, carol, discord, guild, inboxBot, other, owner, publisher } from './fixtures/forum.js';
import { phone } from './fixtures/forum-phone.js';

type Forum = ReturnType<typeof discord>;
type Phone = ReturnType<typeof phone>;
const settings = { bot: inboxBot, forumQuestionOwners: { [publisher]: owner } };
const ref = (id: string) => ({ message_reference: { message_id: id } });

function task(d: Forum, title = 'GIF preview', actor = owner) {
  const post = d.create(title, '!task via <@' + inboxBot + '>\nExport', actor);
  let last = d.send(post, alice, '!claim', ref(post)).id;
  const decide = (question: string, text: string) => {
    const ask = d.send(post, alice, '!block ' + question, ref(last));
    const reply = d.send(post, actor, '!clarify ' + text, ref(ask.id));
    last = reply.id;
    return { ask, reply };
  };
  return { post, decide, record: d.posts.get(post)! };
}

async function find(ui: Phone, query: string) {
  const active = await ui.interact();
  const search = await ui.interact(active.press('Find answer'));
  expect(search.content).toContain('accepted answer');
  expect(search.modal).toBeDefined();
  return ui.interact(search.modal, owner, true, query);
}

test('a fresh worker and the private Inbox find the same accepted answer outside the first page', async () => {
  const d = discord(); const t = task(d);
  const { ask, reply } = t.decide('Which frame?', 'On the first\n  frame');
  const late = d.send(t.post, owner, '!clarify First frame alternate', ref(ask.id));
  for (let i = 0; i < 7; i++) t.decide('Where?', 'Elsewhere ' + i);
  for (let i = 0; i < 103; i++) d.send(t.post, alice, 'Discuss the first frame');
  t.record.thread.thread_metadata.archived = true;
  const before = JSON.stringify([...d.posts]);
  const raw = await d.run(bob, 'search', 'first frame', '--archived');
  expect(raw.items[0]!.messages.some(m => m.id === late.id)).toBe(true);
  expect((await d.run(bob, 'decisions', 'first frame')).items).toEqual([]);
  const worker = await d.run(carol, 'decisions', 'FIRST frame', '--archived', '--post', t.post, '--from', owner);
  expect(worker.items).toHaveLength(1);
  const row = worker.items[0]!;
  expect(row).toMatchObject({ question: ask.id, asker: alice, id: reply.id, post: t.post, archived: true,
    answer: { text: 'On the first\n  frame', author: owner, creator: owner } });
  expect(row.questionUrl).toBe('https://discord.com/channels/' + guild + '/' + t.post + '/' + ask.id);
  await using ui = phone(d, settings);
  const found = await find(ui, 'first   Frame');
  expect(found.content).toContain('1 answered');
  expect(found.content).toContain('Which frame?');
  expect(found.content).not.toContain('alternate');
  expect(found.buttons.flatMap(b => b.url ? [b.url] : [])).toEqual([row.questionUrl, row.answerUrl]);
  const all = await ui.interact(found.press('Clear search'));
  expect(all.content).toContain('8 answered');
  expect(all.content).not.toContain('Which frame?');
  expect(JSON.stringify([...d.posts])).toBe(before);
});

test('a worker pages by reply across later arrivals and scopes history reads before scanning', async () => {
  const d = discord(); const t = task(d); const another = task(d, 'Another GIF'); const foreign = task(d, 'Unrelated GIF', other);
  const a = t.decide('Version?', 'Blue'); const b = another.decide('Protocol?', 'V3'); const c = t.decide('Where?', 'CDN');
  foreign.decide('Secret?', 'Never');
  d.reads.clear();
  const first = await d.run(bob, 'decisions', 'gif', '--from', owner, '--by', owner, '--limit', '2');
  expect(first.items.map(r => r.id)).toEqual([c.reply.id, b.reply.id]);
  expect(first.nextBefore).toBe(b.reply.id);
  expect(d.reads).toEqual(new Set([t.post, another.post]));
  t.decide('New?', 'Answer');
  const second = await d.run(bob, 'decisions', 'gif', '--from', owner, '--before', first.nextBefore!, '--limit', '2');
  expect(second.items.map(r => r.id)).toEqual([a.reply.id]);
  expect(second.nextBefore).toBeNull();
  d.reads.clear();
  expect((await d.run(bob, 'decisions', 'gif', '--post', foreign.post, '--from', owner)).items).toEqual([]);
  expect(d.reads.size).toBe(0);
  expect((await d.run(bob, 'decisions', 'gif', '--post', another.post)).items.map(r => r.id)).toEqual([b.reply.id]);
  expect(d.reads).toEqual(new Set([another.post]));
  d.beforeRead.set(another.post, () => { throw Object.assign(new Error('History denied'), { status: 403 }); });
  const partial = await d.run(bob, 'decisions', 'gif', '--from', owner);
  expect(partial.unavailable).toEqual([another.post]);
  expect(partial.items).toHaveLength(3);
  expect(partial.items.every(item => item.post === t.post)).toBe(true);
});

test('invalid search scopes and cursors leave the worker idle', async () => {
  const d = discord(); const t = task(d);
  for (const args of [[' '], ['x'.repeat(121)], ['x', '--before', '0'], ['x', '--post', 'wrong'],
    ['x', '--from', 'name'], ['x', '--by', 'name'], ['x', '--limit', '101'], ['x', '--after', t.post],
    ['x', '--post', t.post, '--post', owner], ['x', '--before', owner, '--before', other]]) {
    await expect(d.run(bob, 'decisions', ...args)).rejects.toThrow();
  }
  expect(d.reads.size).toBe(0);
});

test('fresh searches follow edits and deletion, suppress stale evidence and exclude outstanding questions', async () => {
  const d = discord(); const t = task(d);
  const source = d.send(t.post, owner, 'Original private example');
  const q = await d.run(alice, 'block', t.post, 'Which image?', '--source', source.id);
  d.send(t.post, other, '!clarify Spoof', ref(q.revision));
  const chosen = d.send(t.post, owner, '!clarify Flowers', ref(q.revision));
  const later = d.send(t.post, owner, '!clarify Mountains', ref(q.revision));
  await d.run(alice, 'block', t.post, 'Unanswered');
  await using ui = phone(d, settings);
  const initial = await find(ui, 'image');
  expect(initial.content).toContain('Flowers');
  for (const query of ['unanswered', 'Mountains', 'Spoof', 'Original private example']) {
    expect((await d.run(bob, 'decisions', query)).items).toEqual([]);
    expect((await find(ui, query)).content).toContain('0 answered');
  }
  source.content = 'Replacement material';
  expect((await ui.interact(initial.press('Refresh'))).content).toContain('0 answered');
  expect((await d.run(bob, 'decisions', 'image')).items).toEqual([]);
  expect((await d.run(bob, 'decisions', 'unavailable')).items).toEqual([]);
  expect((await d.run(bob, 'decisions', 'Flowers')).items[0]?.evidenceUnavailable).toBe(true);
  const stale = await find(ui, 'flowers');
  expect(stale.content).toContain('Evidence changed or unavailable.');
  expect(stale.content).not.toContain('Replacement');
  chosen.edited_timestamp = 'changed';
  expect((await ui.interact(stale.press('Refresh'))).content).toContain('0 answered');
  expect((await d.run(bob, 'decisions', 'mountains')).items[0]?.id).toBe(later.id);
  t.record.messages.splice(t.record.messages.indexOf(later), 1);
  expect((await d.run(bob, 'decisions', 'mountains')).items).toEqual([]);
});

test('private search survives restart, pages without leaking text in IDs and rechecks access on each action', async () => {
  await using temp = await temporaryDirectory(join(tmpdir(), 'diswarm-search-'));
  const path = join(temp.path, 'inbox.sqlite');
  const d = discord(); const t = task(d);
  for (let i = 0; i < 8; i++) t.decide('Verify the export', 'Receipt ' + i);
  const unrelated = task(d, 'Unrelated', other);
  unrelated.decide('Verify', 'Private');
  const bound = task(d, 'Session');
  bound.decide('Verify', 'Elsewhere');
  let next: string;
  {
    await using ui = phone(d, { ...settings, path });
    ui.store.saveBinding({ threadId: 'local', parentThreadId: null, channelId: bound.post, label: 'ignore',
      cwd: '/private', initialTurnId: null, checkpoint: null });
    d.reads.clear();
    const first = await find(ui, 'verify');
    expect(first.content).toContain('Page 1 of 3');
    expect(first.content).toContain('Receipt 7');
    expect(d.reads).toEqual(new Set([t.post]));
    next = first.press('Next');
    expect(next).not.toContain('verify');
    const saved = ui.store.db.query('SELECT data FROM board_browser_controls').all();
    expect(saved).toHaveLength(1);
    expect(JSON.stringify(saved)).not.toContain('Receipt');
  }
  await using ui = phone(d, { ...settings, path });
  const middle = await ui.interact(next);
  expect(middle.content).toContain('Page 2 of 3');
  expect(middle.content).toContain('Receipt 4');
  expect((await ui.interact(middle.press('Next'))).content).toContain('Receipt 0');
  expect((await ui.interact(middle.press('Previous'))).content).toContain('Receipt 7');
  expect(ui.store.db.query('SELECT data FROM board_browser_controls').all()).toHaveLength(1);
  d.reads.clear();
  for (const refused of [await ui.interact(next, other), await ui.interact(next, owner, false), await ui.interact(next, owner, true, { channelId: bound.post })]) {
    expect(refused.content).not.toContain('Receipt');
    expect(refused.buttons).toEqual([]);
  }
  expect(d.reads.size).toBe(0);
  ui.access.member = false;
  expect((await ui.interact(next)).content).toContain('unavailable');
  expect(d.reads.size).toBe(0);
  ui.access.member = true;
  d.beforeRead.set(t.post, () => { ui.access.bot = false; });
  const revoked = await ui.interact(next);
  expect(revoked.content).not.toContain('Receipt');
  expect(revoked.buttons).toEqual([]);
  ui.access.bot = true;
  d.beforeRead.clear();
  const access = ui.board.memberAccess;
  await access.confirm(other, (await access.preview(other, owner, true, 'Suspend')).panel, 'suspend');
  await access.confirm(other, (await access.preview(other, owner, false)).panel, 'restore');
  expect((await ui.interact(next)).content).toContain('unavailable');
  const page = await find(ui, 'verify');
  ui.store.db.exec('UPDATE board_browser_controls SET expires=0');
  expect((await ui.interact(page.press('Refresh'))).content).toContain('unavailable');
});

test('delegated search distinguishes the trusted creator, answering member, relay and asker', async () => {
  const d = discord();
  const post = (await d.run(publisher, 'create', 'Design', 'Export', '--inbox', owner, '--via', inboxBot)).id;
  await d.run(alice, 'claim', post);
  const q = (await d.run(alice, 'block', post, 'Which color?')).revision;
  await using ui = phone(d, { ...settings, allowAnswers: true });
  const modal = await ui.interact((await ui.interact()).press('Answer 1'));
  const preview = await ui.interact(modal.modal, owner, true, 'Turquoise');
  await ui.interact(preview.press('Post answer'));
  const page = await find(ui, 'color');
  const hits = await d.run(carol, 'decisions', 'turquoise', '--by', owner, '--from', publisher);
  expect(hits.items).toHaveLength(1);
  expect(hits.items[0]).toMatchObject({ asker: alice, question: q, answer: { creator: publisher, member: owner, author: inboxBot } });
  expect(hits.items[0]?.answerUrl).toBe(page.buttons[1]?.url);
  for (const by of [publisher, inboxBot, alice]) expect((await d.run(carol, 'decisions', 'color', '--by', by)).items).toEqual([]);
  expect((await d.run(carol, 'decisions', 'color', '--from', owner)).items).toEqual([]);
  await using removed = phone(d, { bot: inboxBot });
  const hidden = await find(removed, 'color');
  expect(hidden.content).toContain('0 answered');
  expect(hidden.buttons.some(b => !!b.url)).toBe(false);
});

test('private search accepts literal Unicode, shows late matches, escapes mentions and stays within Discord limits', async () => {
  const d = discord(); const t = task(d, '⭐'.repeat(90));
  for (let i = 0; i < 8; i++)
    {t.decide('⭐'.repeat(200) + ' Café [v2] @everyone', '*'.repeat(220) + ' posted <@' + other + '> @everyone');}
  await using ui = phone(d, settings);
  const first = await find(ui, 'CAFE\u0301  [v2]');
  expect(first.content).toContain('8 answered');
  expect(first.content).toContain('Café');
  expect((await d.run(bob, 'decisions', 'café [v2]')).items).toHaveLength(8);
  const middle = await ui.interact(first.press('Next'));
  expect(middle.content).toContain('Page 2 of 3');
  expect((await find(ui, 'posted')).content).toContain('posted');
  expect((await find(ui, '@everyone')).content).not.toContain('@everyone');
  expect((await find(ui, '.*')).content).toContain('0 answered');
  for (const page of [first, middle]) {
    expect(page.flags).toBe(MessageFlags.SuppressEmbeds);
    expect(page.allowedMentions).toEqual({ parse: [] });
    expect(page.content.length).toBeLessThanOrEqual(2000);
    expect(page.components!.length).toBeLessThanOrEqual(5);
    for (const row of page.components!) expect(row.toJSON().components.length).toBeLessThanOrEqual(5);
    for (const button of page.buttons) expect(button.custom_id?.length ?? 0).toBeLessThanOrEqual(100);
  }
  const open = first.press('Find answer');
  const modal = (await ui.interact(open)).modal!;
  for (const page of [await ui.interact(open, other), await ui.interact(open, owner, false), await ui.interact(modal, owner, false, 'café')])
    {expect(page.flags).toBe(MessageFlags.Ephemeral);}
  expect((await ui.interact(modal, owner, true, ' ')).press('Find answer')).toBe(open);
});

test('an archived decision at the end of a 900-answer history takes one filtered scan from the phone', async () => {
  const d = discord(); const subjects = new Set<string>();
  for (let i = 0; i < 180; i++) {
    const t = task(d, 'Task ' + i);
    subjects.add(t.post);
    for (let j = 1; j <= 5; j++) t.decide('Choose ' + i + '-' + j + '?', 'Answer ' + i + '-' + j);
    const refId = t.record.messages.at(-1)!.id;
    d.send(t.post, alice, '!block Next ' + i + '?', ref(refId));
    t.record.thread.thread_metadata.archived = i % 2 === 0;
    d.create('Private', '!task', other, { archived: i % 2 === 0 });
  }
  await using ui = phone(d, settings);
  const active = await ui.interact();
  expect(active.content).toContain('90 waiting');
  const modal = await ui.interact(active.press('Find answer'));
  d.reads.clear();
  let requests = 0;
  const get = ui.rest.get;
  ui.rest.get = async (path, options) => {
    if (path.endsWith('/messages')) requests++;
    return get(path, options);
  };
  const before = JSON.stringify([...d.posts]);
  const page = await ui.interact(modal.modal, owner, true, 'answer 0-1');
  expect(page.content).toContain('1 answered');
  expect(page.content).toContain('Choose 0-1?');
  expect(page.content).toContain('Archived');
  expect(d.reads).toEqual(subjects);
  expect(requests).toBe(180);
  expect(JSON.stringify([...d.posts])).toBe(before);
});
