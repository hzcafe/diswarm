import { expect, test } from 'bun:test';
import { ChannelType } from 'discord.js';
import { defaultInbox } from '../src/board-decisions.js';
import { bot, forum, inboxFixture, moderator, owner } from './fixtures/board-inbox.js';

test('the mobile Inbox reads each post once, shares one fresh forum check and preserves pagination and order', async () => {
  await using f = inboxFixture();
  await using serial = inboxFixture(true);
  await f.seed(35);
  await serial.seed(35);
  for (const page of [0, 3]) {
    f.reset();
    expect(await f.page(page)).toEqual(await serial.page(page));
    expect(f.peak).toBe(16);
    expect(f.requests).toEqual([...f.posts.keys(), forum, 'member/' + owner, 'member/' + bot, 'roles']);
  }
  const first = f.posts.values().next().value!;
  first.name = 'Ａardvark';
  expect((await f.page()).items[0]?.title).toBe('Question 0');
  f.reset();
  expect((await f.board.decisions.page(moderator, defaultInbox)).count).toBe(0);
  expect(f.requests).toEqual([]);
});

test('unreadable, moved and foreign posts disappear from counts and transient failures stay retryable', async () => {
  await using f = inboxFixture();
  await f.seed(8);
  const posts = [...f.posts.values()];
  posts[0]!.guildId = 'other';
  posts[1]!.parentId = 'other';
  posts[2]!.type = ChannelType.PrivateThread;
  posts[3]!.id = posts[7]!.id;
  f.posts.delete(posts[4]!.id);
  f.reset(async id => {
    if (id === posts[5]!.id) throw Object.assign(new Error('Forbidden'), { status: 403 });
    if (id === posts[6]!.id) throw Object.assign(new Error('Deleted'), { status: 404, code: 10003 });
  });
  const page = await f.page();
  expect(page.count).toBe(1);
  expect(page.items.map(i => i.title)).toEqual(['Question 7']);
  f.reset(async id => { if (id === posts[7]!.id) throw new Error('Disconnected'); });
  await expect(f.page()).rejects.toThrow('Disconnected');
  f.reset();
  expect((await f.page()).count).toBe(3);
});

test('an evidence post outside the page controls visibility until the final database read', async () => {
  await using f = inboxFixture();
  const dst = await f.add('Destination'); const source = await f.add('Evidence');
  const entry = { text: 'Candidate GIF' };
  const { seq } = f.board.post({ actor: 'discord:' + owner, request: 'quote', input: entry, id: source.task, entry });
  await f.propose(dst.task, 'Which preview?', [{ task: source.task, seq }]);
  expect((await f.page()).count).toBe(1);
  f.reset(async id => { if (id === source.channel) throw Object.assign(new Error('Missing Access'), { status: 403 }); });
  expect((await f.page()).items).toEqual([]);
  f.reset(async id => {
    if (id === 'roles') f.board.decisions.revoke(owner, source.grant);
  });
  expect((await f.page()).count).toBe(0);
  expect(f.requests).toContain('roles');
});

test('a question switched to an unchecked evidence source mid-read disappears until a fresh page authorizes it', async () => {
  await using f = inboxFixture();
  const dst = await f.add('Destination'); const source = await f.add('New evidence');
  const original = await f.propose(dst.task, 'Which preview?');
  await f.seed(1);
  const entry = { text: 'Unpublished design' };
  const { seq } = f.board.post({ actor: 'discord:' + owner, request: 'extra', input: entry, id: source.task, entry });
  f.reset(async id => {
    if (id !== 'roles') return;
    f.reset();
    await f.propose(dst.task, 'Private comparison', [{ task: source.task, seq }], original.version);
  });
  const page = await f.page();
  expect(page.count).toBe(1);
  expect(page.items.map(item => item.title)).toEqual(['Question 0']);
  f.reset(async id => { if (id === source.channel) throw Object.assign(new Error('Missing Access'), { status: 403 }); });
  expect(await f.page()).toEqual(page);
  f.reset();
  expect((await f.page()).items.map(item => item.title)).toContain('Private comparison');
});

test('the forum is rechecked for the owner and bot after post reads and on every new page', async () => {
  await using f = inboxFixture();
  await f.seed(20);
  const last = [...f.posts.keys()].at(-1)!;
  for (const member of [owner, bot]) {
    f.reset(async id => { if (id === last) f.denied.add(member); });
    expect((await f.page()).count).toBe(0);
    expect(f.requests.indexOf(forum)).toBeGreaterThan(f.requests.indexOf(last));
    f.denied.clear();
    f.reset();
    expect((await f.page()).count).toBe(20);
  }
});

test('a mixed Inbox keeps chat consent separate and loses all titles when forum access disappears mid-page', async () => {
  await using f = inboxFixture();
  await f.seed(2);
  await f.board.chats.toggle(owner, f.agent, { expected: 0, enabled: true, request: 'enable' });
  await f.propose('chat', 'Private chat question');
  f.reset();
  expect((await f.page()).count).toBe(3);
  expect(f.requests.some(id => id.startsWith('dm:'))).toBe(false);
  f.reset(async id => { if (f.posts.has(id)) f.denied.add(owner); });
  expect((await f.page()).items).toEqual([]);
  f.reset();
  f.denied.clear();
  await f.board.chats.toggle(owner, f.agent, { expected: 1, enabled: false, request: 'withdraw' });
  expect((await f.page()).items.map(item => item.title)).toEqual(['Question 1', 'Question 0']);
});

test('suspending and reinstating the owner while an Inbox page is loading invalidates that page', async () => {
  await using f = inboxFixture();
  await f.seed(2);
  const access = f.board.memberAccess;
  const suspend = async (value: boolean) => {
    const { panel } = await access.preview(moderator, owner, value);
    await access.confirm(moderator, panel, 'change-' + String(value));
  };
  const started = Promise.withResolvers<void>(); const resume = Promise.withResolvers<void>();
  const first = f.posts.keys().next().value;
  f.reset(async id => {
    if (id === first) {
      started.resolve();
      await resume.promise;
    }
  });
  const pending = f.page();
  await started.promise;
  try {
    await suspend(true);
    await suspend(false);
  } finally { resume.resolve(); }
  expect((await pending).items).toEqual([]);
  expect((await f.page()).count).toBe(2);
});
