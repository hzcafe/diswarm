import { expect, test } from 'bun:test';
import { MessageFlags } from 'discord.js';
import { decisionCommands } from '../src/discord-commands.js';
import { forumCommand } from '../src/forum-cli.js';
import { alice, bob, discord, guild, other, owner } from './fixtures/forum.js';
import { phone } from './fixtures/forum-phone.js';
import { reviewFixture } from './fixtures/forum-review.js';

function blocked(d: ReturnType<typeof discord>, text: string, creator = owner) {
  const post = d.create('Test ' + text, '!task', creator);
  d.send(post, bob, '!claim', { message_reference: { message_id: post } });
  const claim = d.posts.get(post)!.thread.last_message_id!;
  const question = d.send(post, bob, '!block ' + text, { message_reference: { message_id: claim } });
  const reply = { message_reference: { channel_id: post, message_id: question.id, guild_id: guild } };
  return { post, question, reply };
}

test('a private Inbox page lists only my active worker questions, pages, jumps and refreshes after a native answer', async () => {
  const d = discord();
  await using f = phone(d);
  expect(JSON.stringify(decisionCommands().toJSON())).toContain('Forum questions');
  const foreign = blocked(d, 'Other creator', other);
  const archived = blocked(d, 'Archived');
  d.posts.get(archived.post)!.thread.thread_metadata.archived = true;
  const session = blocked(d, 'Linked session');
  f.store.saveBinding({ threadId: 'local', parentThreadId: null, channelId: session.post, label: 'secret',
    cwd: '/private', initialTurnId: null, checkpoint: null });
  d.create('Dependent', '!task after <#' + session.post + '>');
  const managed = blocked(d, 'Managed task');
  f.board.act('discord:' + owner, 'managed', { action: 'create', channel: managed.post, recordAfter: managed.post, text: 'Private', needs: [] });
  const items = ['Oldest', 'Second', 'Third', 'Recent'].map(name => blocked(d, name));
  const latest = items.at(-1)!;
  const inbox = await f.interact('open');
  const panel = await f.interact(inbox.press('Forum questions'));
  expect(panel.updates).toBe(1);
  expect(panel.content).toContain('4 waiting');
  expect(panel.content).toContain('!clarify');
  expect(panel.content).not.toContain('Oldest');
  expect(panel.allowedMentions).toEqual({ parse: [] });
  expect(panel.buttons[0]?.url).toBe('https://discord.com/channels/' + guild + '/' + latest.post + '/' + latest.question.id);
  for (const { post } of [session, managed, archived, foreign]) expect(d.reads.has(post)).toBe(false);
  const next = await f.interact(panel.press('Next'));
  expect(next.content).toContain('Oldest');
  expect(next.content).not.toContain('Recent');
  expect((await f.interact(next.press('Previous'))).content).toBe(panel.content);
  expect((await f.interact(next.press('Private Inbox'))).content).toContain('My Inbox');
  const direct = await f.interact();
  expect(direct.deferred).toBe(MessageFlags.Ephemeral);
  expect(direct.content).toBe(panel.content);
  d.send(latest.post, owner, '!clarify First frame', latest.reply);
  const refreshed = await f.interact(next.press('Refresh'));
  expect(refreshed.content).toContain('3 waiting');
  expect(refreshed.content).not.toContain('Recent');
  expect((await d.run(alice, 'show', latest.post)).state).toBe('claimed');
  expect(f.store.bindings()).toHaveLength(1);
  expect(d.posts.get(session.post)!.messages).toHaveLength(3);
});

test('cross-member and public controls, revoked membership and channel changes never disclose a pending question', async () => {
  const d = discord();
  await using f = phone(d);
  const { post } = blocked(d, 'Hidden');
  const page = await f.interact();
  const button = page.press('Refresh');
  expect(page.content).toContain('Hidden');
  d.reads.clear();
  for (const result of [await f.interact(button, other), await f.interact(button, owner, false)]) {
    expect(result.flags).toBe(MessageFlags.Ephemeral);
    expect(result.content).not.toContain('Hidden');
  }
  f.access.member = false;
  expect((await f.interact(button)).content).toContain('unavailable');
  expect(d.reads.size).toBe(0);
  f.access.member = true;
  d.beforeRead.set(post, () => { f.access.bot = false; });
  const lost = await f.interact(button);
  expect(lost.content).not.toContain('Hidden');
  expect(lost.buttons).toEqual([]);
  f.access.bot = true;
  d.beforeRead.set(post, () => { d.posts.get(post)!.thread.parent_id = other; });
  const moved = await f.interact(button);
  expect(moved.content).not.toContain('Hidden');
  expect(moved.content).toContain('could not be checked');
});

test('an interrupted refresh clears old links, distinguishes incomplete results and recovers without publishing', async () => {
  const d = discord();
  await using f = phone(d);
  const { post } = blocked(d, 'Missing question');
  for (let n = 0; n < 3; n++) {
    const item = blocked(d, '<@' + other + '> @everyone ' + '*'.repeat(1750));
    d.posts.get(item.post)!.thread.name = '🐛'.repeat(49);
  }
  const first = await f.interact();
  expect(first.content.length).toBeLessThanOrEqual(2000);
  expect(first.content).not.toContain('<@' + other + '>');
  expect(first.allowedMentions?.parse).toEqual([]);
  const refresh = first.press('Refresh');
  d.beforeRead.set(post, () => { throw new Error('Private diagnostic'); });
  const failed = await f.interact(refresh);
  expect(failed.buttons).toEqual([]);
  expect(failed.content).toContain('unavailable');
  expect(failed.content).not.toContain('diagnostic');
  d.beforeRead.set(post, () => { throw Object.assign(new Error('Gone'), { status: 404 }); });
  const partial = await f.interact();
  expect(partial.content).toContain('could not be checked');
  expect(partial.content).not.toContain('Missing question');
  d.beforeRead.clear();
  expect((await f.interact(partial.press('Refresh'))).content).toBe(first.content);
  expect([...d.posts.values()].map(p => p.messages.length)).toEqual([3, 3, 3, 3]);
});

test('only an unedited creator reply to the live question resumes a blocked worker once', async () => {
  const d = discord();
  const { post, question, reply } = blocked(d, 'Which preview?');
  d.send(post, owner, 'Ordinary chat', reply);
  d.send(post, owner, '!clarify Unquoted');
  d.send(post, other, '!clarify Wrong author', reply);
  d.send(post, owner, '!clarify Fake', { ...reply, webhook_id: other });
  d.send(post, owner, '!clarify Edited', { ...reply, edited_timestamp: 'later' });
  for (const extra of [{ type: 1 }, { guild_id: other }, { channel_id: other }, { message_id: post }])
    {d.send(post, owner, '!clarify Unrelated', { message_reference: { ...reply.message_reference, ...extra } });}
  expect((await d.run(alice, 'show', post)).state).toBe('blocked');
  const first = d.send(post, owner, '!clarify First frame', reply);
  d.send(post, owner, '!clarify Duplicate', reply);
  const result = await d.run(bob, 'show', post);
  expect(result).toMatchObject({ state: 'claimed', holder: bob, revision: first.id });
  expect(result.messages.filter(m => m.text.startsWith('!clarify') && m.applied)).toMatchObject([
    { id: first.id, author: owner, replyTo: question.id, text: '!clarify First frame' }
  ]);
  const followUp = await d.run(bob, 'block', post, 'Which size?');
  d.send(post, owner, '!clarify Old', reply);
  expect((await d.run(bob, 'show', post)).revision).toBe(followUp.revision);
});

test('after a restart, implementation and review both use the creator’s exact replies to finish one patch', async () => {
  const d = reviewFixture();
  try {
    const post = d.create('GIF delivery', '!task at ' + d.base + '\nWrite the chosen preview to receipt.txt');
    const scope = ['--ready', '--from', owner, '--base', d.base];
    const work = ['work', 'codex', ...scope, '--reviewer', bob, '--path', 'receipt.txt', ...d.repo, '--request'];
    const review = ['review', 'claude', ...scope, '--by', alice, '--repo', d.second];
    await forumCommand(await d.open(alice), [...work, 'first'], async () => '{"question":"Which preview?"}');
    const question = await d.run(bob, 'show', post);
    expect(question.state).toBe('blocked');
    const respond = async (kind: string, id: string, text: string) => {
      await using f = phone(d);
      const panel = await f.interact();
      expect(panel.content).toContain(kind);
      expect(panel.buttons[0]?.url).toBe('https://discord.com/channels/' + guild + '/' + post + '/' + id);
      const reply = { message_reference: { channel_id: post, message_id: id } };
      d.send(post, owner, '!clarify ' + text, reply);
      d.send(post, owner, '!clarify Duplicate', reply);
      const after = await f.interact(panel.press('Refresh'));
      expect(after.content).toContain('0 waiting');
    };
    await respond('Work', question.revision, 'First frame');
    expect((await d.run(bob, 'show', post)).state).toBe('ready');
    await expect(forumCommand(await d.open(alice), [...work, 'first'], async () => 'Unexpected retry')).rejects.toThrow('already ran');
    await forumCommand(await d.open(alice), [...work, 'again'], async (_, prompt) => {
      expect(prompt).toContain('Which preview?');
      expect(prompt).toContain('!clarify First frame');
      expect(prompt).not.toContain('Duplicate');
      return JSON.stringify({ files: [{ path: 'receipt.txt', text: 'First frame\n' }] });
    });
    const candidate = await d.run(bob, 'show', post);
    expect(candidate.state).toBe('review');
    await forumCommand(await d.open(bob), review, async () => 'QUESTION\nKeep the newline?');
    const hold = await d.run(alice, 'show', post);
    await respond('Review', hold.revision, 'Keep the newline');
    const outcome = await forumCommand(await d.open(bob), review, async (_, prompt) => {
      expect(prompt).toContain('+First frame');
      expect(prompt).toContain('!clarify Keep the newline');
      expect(prompt).not.toContain('Duplicate');
      return 'APPROVE\nMatches both decisions.';
    });
    expect(outcome).toMatchObject({ state: 'done', approved: { message: candidate.revision, hash: candidate.review?.hash } });
    expect(d.files.size).toBe(1);
    const log = (await d.run(alice, 'show', post)).messages;
    expect(log.filter(m => m.applied && m.text.startsWith('!clarify')).map(m => m.replyTo)).toEqual([question.revision, hold.revision]);
  } finally { d.cleanup(); }
}, 30000);
