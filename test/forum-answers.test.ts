import { expect, test } from 'bun:test';
import { MessageFlags } from 'discord.js';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { taskBrief } from '../src/forum-brief.js';
import { temporaryDirectory } from '../src/temporary-directory.js';
import { alice, bob, discord, guild, inboxBot, other, owner } from './fixtures/forum.js';
import { phone } from './fixtures/forum-phone.js';
import { reviewFixture } from './fixtures/forum-review.js';

const settings = { bot: inboxBot, allowAnswers: true };
const via = ' via <@' + inboxBot + '>';
const credit = '!clarify <@' + owner + '> via Inbox\n';

function blocked(d: ReturnType<typeof discord>, options = via) {
  const post = d.create('GIF delivery', '!task <@' + alice + '>' + options + '\nExport a preview.');
  const claim = d.send(post, alice, '!claim', { message_reference: { message_id: post } });
  const question = d.send(post, alice, '!block Which preview?', { message_reference: { message_id: claim.id } });
  const reply = { message_reference: { channel_id: post, message_id: question.id, guild_id: guild } };
  return { post, question, reply, record: d.posts.get(post)! };
}

async function compose(f: ReturnType<typeof phone>, text = 'First frame') {
  const inbox = await f.interact();
  const modal = await f.interact(inbox.press('Answer 1'));
  expect(modal.modal?.length).toBeLessThanOrEqual(100);
  const preview = await f.interact(modal.modal, owner, true, text);
  return { inbox, modal, preview, confirm: preview.press('Post answer') };
}

test('the creator previews, edits and publishes one visibly credited answer to the original question from a phone', async () => {
  const d = discord();
  await using f = phone(d, settings);
  const legacy = blocked(d, '');
  const { post, question, record } = blocked(d);
  const { inbox, preview } = await compose(f, 'Full GIF');
  expect(inbox.buttons.map(b => b.label)).not.toContain('Answer 2');
  expect(preview.content).toContain('Public reply preview');
  expect(preview.content).toContain('GIF delivery');
  expect(preview.content).toContain('Which preview?');
  expect(preview.content).toContain('/' + guild + '/' + post + '/' + question.id);
  expect(preview.content).toContain('<@' + owner + '>');
  expect(preview.embeds?.[0]?.description).toContain('Full GIF');
  expect(preview.allowedMentions).toEqual({ parse: [] });
  expect((await f.interact(preview.press('Back'))).content).toBe(inbox.content);
  const edit = await f.interact(preview.press('Edit'));
  expect(edit.value).toBe('Full GIF');
  const revised = await f.interact(edit.modal, owner, true, 'First frame');
  expect(revised.embeds?.[0]?.description).toContain('First frame');
  expect(record.messages).toHaveLength(3);
  const sent = await f.interact(revised.press('Post answer'));
  expect(sent.content).toContain('Answer posted');
  expect(sent.embeds).toEqual([]);
  const answer = record.messages.at(-1)!;
  expect(sent.content).toContain('/' + post + '/' + answer.id);
  expect(answer).toMatchObject({ author: { id: inboxBot, bot: true }, content: credit + 'First frame',
    message_reference: { message_id: question.id, channel_id: post } });
  const observed = await d.run(bob, 'show', post);
  expect(observed).toMatchObject({ state: 'claimed', holder: alice, revision: answer.id });
  expect(observed.messages.at(-1)).toMatchObject({ author: inboxBot, applied: true, replyTo: question.id });
  const { history } = await taskBrief(await (await d.open(bob)).snapshot()(post));
  expect(history.at(-1)).toEqual({ id: answer.id, author: inboxBot, text: credit + 'First frame',
    creatorClarification: { creator: owner, authorizedInboxBot: inboxBot, question: question.id } });
  expect((await f.interact(sent.press('Forum questions'))).content).toContain('1 waiting');
  const conflict = await f.interact(preview.press('Post answer'));
  expect(conflict.content).toContain('Already answered');
  expect(conflict.content).toContain('First frame');
  expect(conflict.content).not.toContain('Full GIF');
  expect(conflict.content).toContain('/' + post + '/' + answer.id);
  expect(record.messages).toHaveLength(4);
  expect(legacy.record.messages).toHaveLength(3);
});

test('an opted-in task trusts only its named bot and only an intact, attributed reply to the current question', async () => {
  const d = discord();
  await using f = phone(d, settings);
  for (const option of [' via', ' via nobody', via + via, ' via <@' + other + '> extra']) {
    const malformed = d.create('Malformed', '!task' + option);
    expect((await d.run(alice, 'show', malformed)).state).toBe('discussion');
  }
  const legacy = blocked(d, '');
  d.send(legacy.post, inboxBot, credit + 'Forged', legacy.reply);
  expect((await d.run(bob, 'show', legacy.post)).state).toBe('blocked');
  const { post, reply, question } = blocked(d);
  const answer = credit + 'First frame';
  d.send(post, bob, answer, reply);
  d.send(post, inboxBot, answer, { ...reply, author: { id: inboxBot, bot: false } });
  d.send(post, inboxBot, answer, { ...reply, webhook_id: other });
  d.send(post, inboxBot, answer, { ...reply, edited_timestamp: 'later' });
  d.send(post, inboxBot, answer, { message_reference: { ...reply.message_reference, type: 1 } });
  d.send(post, inboxBot, answer, { message_reference: { ...reply.message_reference, channel_id: other } });
  for (const invalid of ['!cancel', '!resume', '!clarify First frame', answer.replace(owner, other), credit + ' '])
    {d.send(post, inboxBot, invalid, reply);}
  expect((await d.run(alice, 'show', post)).revision).toBe(question.id);
  expect(JSON.stringify((await taskBrief(await (await d.open(alice)).snapshot()(post))).history)).not.toContain('creatorClarification');
  await using wrong = phone(d, { ...settings, bot: bob });
  expect((await wrong.interact()).buttons.map(b => b.label)).not.toContain('Answer 1');
  const { confirm } = await compose(f);
  d.send(post, owner, '!clarify Choose second', reply);
  const conflict = await f.interact(confirm);
  expect(conflict.content).toContain('Already answered');
  expect(conflict.content).toContain('Choose second');
  expect((await d.run(alice, 'show', post)).messages.at(-1)?.author).toBe(owner);
});

test('a review preview binds the patch and a fresh checkout distinguishes the author from the delegated creator decision', async () => {
  const d = reviewFixture();
  try {
    await using f = phone(d, settings);
    const post = d.create('Receipt color', '!task <@' + alice + '> at ' + d.base + via + '\nSet the receipt color.');
    await d.run(alice, 'claim', post);
    const { cwd } = await d.checkout(alice, post);
    const candidate = await d.submit(post, d.patch(cwd, 'receipt.txt', 'aqua\n'));
    const hold = await d.run(bob, 'ask', post, candidate.revision, 'Which color?');
    const { confirm } = await compose(f, 'Aqua');
    const messages = d.posts.get(post)!.messages;
    const file = messages.find(m => m.id === candidate.revision)!.attachments[0]!;
    const original = file.url;
    file.url += '/different';
    expect((await f.interact(confirm)).content).toContain('unavailable');
    expect(messages.at(-1)?.id).toBe(hold.revision);
    file.url = original + '?signature=refreshed';
    expect((await f.interact(confirm)).content).toContain('Answer posted');
    const answer = messages.at(-1)!;
    const review = await d.checkout(bob, post);
    expect(review).toMatchObject({ reviewId: answer.id, submission: candidate.revision });
    expect(review.discussion.at(-1)).toEqual({ id: answer.id, author: inboxBot, replyTo: hold.revision, text: credit + 'Aqua',
      creatorClarification: { creator: owner, authorizedInboxBot: inboxBot, question: hold.revision } });
    expect((await d.run(bob, 'show', post)).state).toBe('review');
  } finally { d.cleanup(); }
}, 30000);

test('lost acknowledgement, immediate follow-up, competing tabs and a restarted Inbox reuse the winning Discord receipt', async () => {
  const d = discord();
  const { post, record } = blocked(d);
  await using dir = await temporaryDirectory(join(tmpdir(), 'forum-inbox-'));
  const config = { ...settings, path: join(dir.path, 'store.db') };
  let id: string; let competing: string;
  {
    await using f = phone(d, config);
    id = (await compose(f)).confirm;
    competing = (await compose(f, 'Full GIF')).confirm;
  }
  let receipt = '';
  {
    await using f = phone(d, config);
    const send = f.rest.post;
    f.rest.post = async (...args) => {
      await send(...args);
      receipt = record.messages.at(-1)!.id;
      await d.run(alice, 'block', post, 'Which file size?');
      throw new Error('Lost acknowledgement');
    };
    const [first, second, duplicate] = await Promise.all([id, competing, id].map(control => f.interact(control)));
    expect(first!.content).toContain('Answer posted');
    expect(first!.content).toContain('/' + post + '/' + receipt);
    expect(second!.content).toContain('Already answered');
    expect(second!.content).toContain('/' + post + '/' + receipt);
    expect(second!.content).not.toContain('Which file size?');
    expect(duplicate!.content).toBe(first!.content);
  }
  await using restarted = phone(d, config);
  expect((await restarted.interact(id)).content).toContain('/' + post + '/' + receipt);
  expect((await restarted.interact()).content).toContain('Which file size?');
  expect(record.messages.filter(m => m.author.id === inboxBot)).toHaveLength(1);
  expect((await d.run(bob, 'show', post)).state).toBe('blocked');
});

test('forwarded, expired, public, malformed and reinstated-member controls cannot publish a draft', async () => {
  const d = discord();
  await using f = phone(d, settings);
  const { record } = blocked(d);
  const { modal, confirm, preview } = await compose(f);
  d.reads.clear();
  const edit = preview.press('Edit');
  for (const denied of [await f.interact(confirm, other), await f.interact(edit, other),
    await f.interact(confirm, owner, false), await f.interact(modal.modal, owner, false, 'Leaked'),
    await f.interact(confirm, owner, true, { channelId: other }), await f.interact(confirm, owner, true, 'Leaked')]) {
    expect(denied.flags).toBe(MessageFlags.Ephemeral);
    expect(denied.content).not.toContain('First frame');
    expect(denied.modal).toBeUndefined();
  }
  const access = f.board.memberAccess;
  await access.confirm(other, (await access.preview(other, owner, true, 'Suspend')).panel, 'suspend');
  expect((await f.interact(confirm)).content).toContain('suspended');
  await access.confirm(other, (await access.preview(other, owner, false)).panel, 'restore');
  expect((await f.interact(confirm)).content).toContain('unavailable');
  expect(d.reads.size).toBe(0);
  const fresh = await compose(f);
  f.store.db.exec('UPDATE board_browser_controls SET expires=0');
  expect((await f.interact(fresh.confirm)).content).toContain('unavailable');
  expect(record.messages).toHaveLength(3);
});

test('permission loss, changed or deleted questions, a new session binding and late bot denial fail privately', async () => {
  const d = discord();
  await using f = phone(d, settings);
  const { post, record, question } = blocked(d);
  const { confirm } = await compose(f);
  const denied = async () => {
    const reply = await f.interact(confirm);
    expect(reply.content).toContain('unavailable');
    expect(reply.content).not.toContain('First frame');
    expect(reply.embeds ?? []).toHaveLength(0);
    expect(record.messages.some(m => m.author.id === inboxBot)).toBe(false);
  };
  for (const key of ['member', 'bot'] as const) {
    f.access[key] = false;
    await denied();
    f.access[key] = true;
  }
  for (const member of [owner, inboxBot]) {
    f.access.muted = member;
    await denied();
  }
  f.access.muted = '';
  f.access.locked = true;
  await denied();
  f.access.locked = false;
  record.thread.thread_metadata.archived = true;
  await denied();
  record.thread.thread_metadata.archived = false;
  record.thread.name = 'Different task';
  await denied();
  record.thread.name = 'GIF delivery';
  record.messages.pop();
  await denied();
  record.messages.push(question);
  question.content = '!block Different question';
  await denied();
  question.content = '!block Which preview?';
  let reads = 0;
  d.beforeRead.set(post, () => { if (++reads === 2) f.access.bot = false; });
  await denied();
  expect(reads).toBe(2);
  f.access.bot = true;
  d.reads.clear();
  f.store.saveBinding({ threadId: 'cli', parentThreadId: null, channelId: post, label: 'linked',
    cwd: '/private', initialTurnId: null, checkpoint: null });
  await denied();
  expect(d.reads.size).toBe(0);
});
