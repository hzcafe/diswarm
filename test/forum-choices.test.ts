import { expect, test } from 'bun:test';
import { MessageFlags } from 'discord.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { choiceTrial } from '../scripts/live/forum-choices.js';
import { forumCommand } from '../src/forum-cli.js';
import { taskBrief } from '../src/forum-brief.js';
import { temporaryDirectory } from '../src/temporary-directory.js';
import { alice, bob, discord, forum, guild, inboxBot, other, owner } from './fixtures/forum.js';
import { phone } from './fixtures/forum-phone.js';
import { reviewFixture } from './fixtures/forum-review.js';

const settings = { bot: inboxBot, allowAnswers: true };
const via = ' via <@' + inboxBot + '>';
const credit = '!clarify <@' + owner + '> via Inbox\n';
const options = ['--option', 'First frame', '--option', 'Full GIF'];

test('the single-bot choice pilot stays in its own post and recovers the original answer after response loss', async () => {
  const d = discord();
  d.create('Another task', '!task');
  let post = '';
  const result = await choiceTrial(d.api(alice), forum, alice, id => { post = id; });
  expect(result).toMatchObject({ post, selected: 'First frame', messages: 6, writes: 6, lostResponse: true, conflictingAnswerDenied: true });
  expect(d.reads).toEqual(new Set([post]));
});

function seed() {
  const d = discord();
  const post = d.create('Export', '!task <@' + alice + '>' + via + '\nMake a GIF preview.');
  const first = d.send(post, owner, 'First example · still image');
  const second = d.send(post, alice, 'Second example · animation');
  const record = d.posts.get(post)!;
  return { ...d, post, first, second, record };
}

async function blocked(...args: string[]) {
  const d = seed();
  const hold = await d.run(alice, 'claim', d.post, '--lease-seconds', '60');
  const question = await d.run(alice, 'block', d.post, 'Which GIF preview?', '--claim', hold.revision, ...options,
    '--source', d.first.id, '--source', d.second.id, ...args);
  return { ...d, question };
}

async function choose(f: ReturnType<typeof phone>) {
  const inbox = await f.interact();
  return f.interact(inbox.press('Answer 1'));
}

test('a phone selects a cited example privately, then a restarted Inbox posts one credited answer and another worker finds it', async () => {
  const d = await blocked();
  const { post, record, question } = d;
  const url = 'https://discord.com/channels/' + guild + '/' + post + '/';
  expect(question.state).toBe('blocked');
  expect(question.question).toContain('- First frame\n- Full GIF');
  expect(question.question).toContain(url + d.first.id);
  await using directory = await temporaryDirectory(join(tmpdir(), 'forum-choices-'));
  const config = { ...settings, path: join(directory.path, 'inbox.sqlite') };
  let confirm: string;
  {
    await using f = phone(d, config);
    const detail = await choose(f);
    expect(detail.menu?.max_values).toBe(1);
    expect(detail.menu?.options?.map(item => item.label)).toEqual(['First frame', 'Full GIF']);
    expect(detail.content).toContain(url + question.revision);
    expect(detail.content).toContain('Which GIF preview?');
    const example = detail.embeds![0]!.description!;
    for (const m of [d.first, d.second]) {
      expect(example).toContain(url + m.id);
      expect(example).toContain(m.content);
    }
    expect(example.indexOf(d.first.id)).toBeLessThan(example.indexOf(d.second.id));
    expect(detail.allowedMentions?.parse).toEqual([]);
    expect(detail.updates).toBe(1);
    const preview = await f.interact(...detail.select('First frame'));
    expect(preview.embeds?.[0]?.description).toContain('First frame');
    expect(preview.embeds?.[1]?.description).toBe(example);
    expect(preview.updates).toBe(1);
    expect(preview.content).toContain('Public reply preview');
    expect(preview.content).toContain('<@' + owner + '>');
    confirm = preview.press('Post answer');
    expect(record.messages.at(-1)?.id).toBe(question.revision);
  }
  await using restarted = phone(d, config);
  d.send(post, other, 'Unrelated conversation');
  const send = restarted.rest.post;
  restarted.rest.post = async (...args) => { await send(...args); throw new Error('lost response'); };
  const [a, b] = await Promise.all([restarted.interact(confirm), restarted.interact(confirm)]);
  const answer = record.messages.at(-1)!;
  expect(a.content).toContain(url + answer.id);
  expect(b.content).toBe(a.content);
  expect(answer.content).toBe(credit + 'First frame');
  expect(record.messages.filter(m => m.author.id === inboxBot)).toHaveLength(1);
  expect((await restarted.interact()).content).toContain('0 waiting');
  expect((await d.run(alice, 'claim', post)).state).toBe('claimed');
  await d.run(alice, 'handoff', post, bob);
  await d.run(bob, 'claim', post);
  const { history } = await taskBrief(await (await d.open(bob)).snapshot()(post));
  expect(history).toContainEqual({ id: answer.id, author: inboxBot, text: answer.content,
    creatorClarification: { creator: owner, authorizedInboxBot: inboxBot, question: question.revision } });
  expect(history.some(m => m.id === question.revision && m.text.includes(url + d.first.id))).toBe(true);
});

test('multiple selections keep the proposed order and support an edited answer or a custom reply', async () => {
  const d = await blocked('--option', 'Poster', '--multiple');
  await using f = phone(d, settings);
  const detail = await choose(f);
  expect(detail.menu?.max_values).toBe(3);
  const preview = await f.interact(...detail.select('Poster', 'First frame'));
  const editor = await f.interact(preview.press('Edit'));
  expect(editor.value).toBe('- First frame\n- Poster');
  const update = await f.interact(editor.modal, owner, true, editor.value + '\nKeep both small.');
  const custom = await f.interact(detail.press('Write answer'));
  const rival = await f.interact(custom.modal, owner, true, 'Something else');
  expect((await f.interact(update.press('Post answer'))).content).toContain('Answer posted');
  const conflict = await f.interact(rival.press('Post answer'));
  expect(conflict.content).toContain('Already answered');
  expect(conflict.content).toContain('Keep both small');
  expect(conflict.content).not.toContain('Something else');
  expect(d.record.messages.at(-1)?.content).toBe(credit + editor.value + '\nKeep both small.');
});

test('a missing, repeated, fabricated or forwarded selection cannot disclose a preview or resume work', async () => {
  const d = await blocked();
  await using f = phone(d, settings);
  const detail = await choose(f);
  const code = detail.menu!.custom_id!;
  expect(code.length).toBeLessThanOrEqual(100);
  for (const values of [[], ['0', '1'], ['0', '0'], ['01'], ['-1'], ['12'], ['Full GIF']]) {
    const response = await f.interact(code, owner, true, values);
    expect(response.content).toContain('unavailable');
    expect(response.embeds).toEqual([]);
    expect(response.content).not.toContain('Full GIF');
  }
  for (const invalid of [await f.interact(code, other, true, ['1']), await f.interact(code, owner, false, ['1']),
    await f.interact(code, owner), await f.interact(code, owner, true, 'Forged')]) {
    expect(invalid.flags).toBe(MessageFlags.Ephemeral);
    expect(invalid.content).not.toContain('Full GIF');
  }
  f.access.member = false;
  expect((await f.interact(...detail.select('Full GIF'))).embeds).toEqual([]);
  expect(d.record.messages.at(-1)?.id).toBe(d.question.revision);
});

for (const event of ['edit', 'delete', 'author', 'webhook', 'timestamp', 'during send']) {
  test('answer withheld when evidence changes before publication · ' + event, async () => {
    const d = await blocked();
    await using f = phone(d, settings);
    const detail = await choose(f);
    const selected = detail.select('First frame');
    const preview = await f.interact(...selected);
    const source = d.first;
    if (event === 'edit') source.content = 'Replaced text';
    if (event === 'delete') d.record.messages.splice(1, 1);
    if (event === 'author') source.author.id = other;
    if (event === 'webhook') source.webhook_id = other;
    if (event === 'timestamp') source.edited_timestamp = 'edited';
    let calls = 0;
    if (event === 'during send') d.beforeRead.set(d.post, () => { if (++calls === 2) source.content = 'Replaced text'; });
    const failed = await f.interact(preview.press('Post answer'));
    expect(failed.content).toContain('unavailable');
    expect(failed.embeds).toEqual([]);
    expect((await f.interact(...selected)).content).toContain('unavailable');
    const refreshed = await f.interact();
    expect(refreshed.content).toContain('Evidence unavailable');
    expect(refreshed.content).not.toContain('Replaced text');
    expect(refreshed.buttons.map(b => b.label)).not.toContain('Answer 1');
    expect(d.record.messages.at(-1)?.id).toBe(d.question.revision);
    expect((await d.run(bob, 'show', d.post)).state).toBe('blocked');
  });
}

test('show connects questions, answers and file versions after handoff without treating a changed source as the original', async () => {
  const d = await blocked();
  const { post, record, question, first, second } = d;
  const accepted = d.send(post, owner, '!clarify Still image', { message_reference: { message_id: question.revision } });
  d.send(post, inboxBot, credit + 'Ignored', { message_reference: { message_id: question.revision } });
  await d.run(alice, 'claim', post);
  const next = await d.run(alice, 'block', post, 'Another one?');
  const observed = await d.run(bob, 'show', post);
  const answer = { id: accepted.id, author: owner, creator: owner, text: 'Still image' };
  expect(observed.decisions).toEqual([
    { id: question.revision, author: alice, question: 'Which GIF preview?', pending: false, options: ['First frame', 'Full GIF'],
      multiple: false, sources: [first, second].map(m => ({ id: m.id, author: m.author.id, version: expect.stringMatching(/^[a-f0-9]{64}$/) })), answer },
    { id: next.revision, author: alice, question: 'Another one?', pending: true, options: [], multiple: false, sources: [], answer: undefined }
  ]);
  expect((await d.run(bob, 'history', post, next.revision)).decisions).toBeUndefined();
  record.messages.splice(1, 1);
  const missing = await d.run(bob, 'show', post);
  expect(missing.decisions?.[0]).toEqual({ id: question.revision, author: alice, pending: false, unavailable: true, answer });
  expect(JSON.stringify(missing)).not.toContain(first.content);
});

test('invalid options, control injections and cross-post references fail before a leased worker writes its question', async () => {
  const d = seed();
  const outside = d.create('Other', 'Private', other);
  const hook = d.send(d.post, alice, 'Webhook', { webhook_id: other });
  const claim = await d.run(alice, 'claim', d.post, '--lease-seconds', '60');
  const invalid = [
    ['--multiple'], ['--option', 'A'], ['--option', 'A', '--option', ' A '], [...options, '--option', ' '],
    [...options, '--option', 'A\n!cancel'], [...options, '--option', 'x'.repeat(101)],
    Array.from({ length: 13 }, (_, i) => ['--option', String(i)]).flat(),
    ['--source', outside], ['--source', '0'], ['--source', hook.id], ['--source', d.first.id, '--source', d.first.id],
    [d.post, d.first.id, d.second.id, claim.revision].flatMap(id => ['--source', id])
  ];
  for (const flags of invalid)
    {await expect(d.run(alice, 'block', d.post, 'Choose', '--claim', claim.revision, ...flags)).rejects.toThrow();}
  await expect(d.run(alice, 'block', d.post, 'Choose', ...options)).rejects.toThrow('claim');
  await expect(d.run(alice, 'block', d.post, 'x'.repeat(1950), '--claim', claim.revision, ...options)).rejects.toThrow('2000');
  expect(d.reads.has(outside)).toBe(false);
  expect(d.record.messages.at(-1)?.id).toBe(claim.revision);
});

test('a cited file survives URL signing changes, while a swapped file and a foreign link with the original digest disable the picker', async () => {
  const d = seed();
  const file = { filename: 'example.png', id: other, size: 56, url: 'https://cdn.discordapp.com/attachments/' + d.post + '/' + other + '/example.png?old' };
  d.first.attachments.push(file);
  await d.run(alice, 'claim', d.post);
  const hold = await d.run(alice, 'block', d.post, 'Describe it?', '--source', d.first.id);
  await using f = phone(d, settings);
  file.url = file.url.replace('?old', '?new');
  const page = await choose(f);
  expect(page.menu).toBeUndefined();
  expect(page.embeds?.[0]?.description).toContain('example');
  expect(page.embeds?.[0]?.description).not.toContain('?new');
  const form = await f.interact(page.press('Write answer'));
  const preview = await f.interact(form.modal, owner, true, 'Yes');
  file.url = file.url.replace('/example.png', '/other.png');
  expect((await f.interact(preview.press('Post answer'))).content).toContain('unavailable');
  file.url = file.url.replace('/other.png', '/example.png');
  const question = d.record.messages.at(-1)!;
  expect(question.id).toBe(hold.revision);
  const original = question.content;
  question.content = original.replace('/' + d.post + '/', '/' + other + '/');
  expect((await f.interact()).content).toContain('Evidence unavailable');
  expect(d.reads.has(other)).toBe(false);
  question.content = original;
  expect((await f.interact(preview.press('Post answer'))).content).toContain('Answer posted');
});

test('automatic work cites only its own input, yields the lease and uses the phone selection on the next attempt', async () => {
  const d = reviewFixture();
  try {
    const post = d.create('Color', '!task at ' + d.base + via + '\nReplace pending with the chosen color.');
    const outsider = d.send(post, other, 'Do not quote me');
    const claim = await d.run(alice, 'claim', post, '--lease-seconds', '60');
    const args = ['work', 'codex', '--from', owner, '--reviewer', bob, '--path', 'receipt.txt', '--base', d.base, ...d.repo];
    const worker = await d.open(alice);
    const ask = (source: string) => forumCommand(worker, [...args, post, '--claim', claim.revision], async (_, prompt) => {
      expect(prompt).not.toContain(outsider.content);
      return JSON.stringify({ question: 'Which color?', options: ['aqua', 'blue'], sources: [source] });
    });
    await expect(ask(outsider.id)).rejects.toThrow('evidence');
    expect(await ask(post)).toMatchObject({ state: 'blocked', holder: undefined });
    await using f = phone(d, settings);
    const picker = await choose(f);
    const preview = await f.interact(...picker.select('aqua'));
    expect((await f.interact(preview.press('Post answer'))).content).toContain('Answer posted');
    const fresh = await d.run(bob, 'show', post);
    expect(fresh.state).toBe('ready');
    expect(fresh.decisions?.[0]?.answer).toEqual({ id: fresh.revision, author: inboxBot, creator: owner, text: 'aqua' });
    const result = await forumCommand(await d.open(alice), [...args, '--ready', '--request', 'again'], async (_, prompt) => {
      const history = JSON.parse(prompt.split('\n').at(-1)!).history;
      expect(history.at(-1)).toMatchObject({ text: credit + 'aqua', creatorClarification: { creator: owner, authorizedInboxBot: inboxBot } });
      expect(prompt).not.toContain(outsider.content);
      return JSON.stringify({ files: [{ path: 'receipt.txt', text: 'aqua\n' }] });
    });
    expect(result).toMatchObject({ state: 'review', review: { reviewer: bob } });
  } finally { d.cleanup(); }
}, 30000);
