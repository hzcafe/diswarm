import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { forumCommand } from '../src/forum-cli.js';
import type { Respond } from '../src/forum-native.js';
import { alice, bob, inboxBot, other, owner } from './fixtures/forum.js';
import { phone } from './fixtures/forum-phone.js';
import { reviewFixture } from './fixtures/forum-review.js';

const settings = { bot: inboxBot, allowAnswers: true };
const stop: Respond = async () => { throw new Error('Unexpected model call'); };
const choice = { question: 'Which color?', options: ['Aqua', 'Teal'] };
const ask = (input: object) => async () => 'QUESTION\n' + JSON.stringify(input);
const approval = async () => 'APPROVE\nCorrect color and trailing newline.';

function decision() {
  const d = reviewFixture();
  const post = d.create('Phone', '!task <@' + alice + '> in sample via <@' + inboxBot + '>\nSet the receipt color.');
  const outside = d.send(post, other, 'Outside the review');
  const messages = d.posts.get(post)!.messages;
  const scope = ['--ready', '--from', owner, '--project', 'sample', '--base', d.base, '--post', post];
  const author = ['work', 'codex', ...scope, '--request', 'task', '--reviewer', bob, '--path', 'receipt.txt', ...d.repo];
  const reviewer = ['review', 'claude', ...scope, '--by', alice, '--repo', d.second, '--limit', '2', '--after', post];
  const review = async (respond: Respond) => forumCommand(await d.open(bob), reviewer, respond);
  async function submit(text = 'aqua\n') {
    await forumCommand(await d.open(alice), author, async () => JSON.stringify({ files: [{ path: 'receipt.txt', text }] }));
    return messages.at(-1)!;
  }
  return { ...d, post, messages, outside, review, submitPatch: submit, [Symbol.dispose]: d.cleanup };
}

test('a private review menu cites the checked patch, survives restart and resumes the same independent review once', async () => {
  using d = decision();
  const candidate = await d.submitPatch();
  const pending = await d.run(bob, 'show', d.post);
  expect(await d.review(ask({ ...choice, sources: [d.post] }))).toMatchObject({ receipts: [{ state: 'blocked' }], used: 1 });
  const question = d.messages.at(-1)!;
  const saved = await d.run(alice, 'show', d.post);
  expect(saved.decisions).toMatchObject([{ ...choice, sources: [{ id: candidate.id }, { id: d.post }], pending: true }]);
  const config = { ...settings, path: join(d.dir, 'inbox.sqlite') };
  let confirm = '';
  {
    await using ui = phone(d, config);
    const inbox = await ui.interact();
    expect(inbox.content).toContain('Which color?');
    expect(inbox.content).not.toContain('options');
    const detail = await ui.interact(inbox.press('Answer 1'));
    expect(detail.menu?.options?.map(o => o.label)).toEqual(choice.options);
    const proof = JSON.stringify(detail.embeds);
    expect(proof).toContain('+aqua');
    expect(proof).toContain(pending.review!.hash.slice(0, 12));
    expect(proof).toContain('/' + d.post + '/' + candidate.id);
    expect(proof).not.toContain('!submit');
    expect(proof).not.toContain('cdn.discordapp.com');
    expect(proof).not.toContain(d.outside.content);
    const preview = await ui.interact(...detail.select('Aqua'));
    expect(preview.content).toContain('/' + d.post + '/' + question.id);
    expect(preview.embeds?.[0]?.description).toContain('Aqua');
    expect(JSON.stringify(preview.embeds)).toContain('+aqua');
    confirm = preview.press('Post answer');
    expect(d.messages.at(-1)).toBe(question);
  }
  {
    await using ui = phone(d, config);
    const send = ui.rest.post;
    ui.rest.post = async (...args) => { await send(...args); throw new Error('Lost response'); };
    expect((await ui.interact(confirm)).content).toContain('Answer posted');
    expect((await ui.interact(confirm)).content).toContain('Answer posted');
    expect((await ui.interact()).content).toContain('0 waiting');
  }
  const answer = d.messages.at(-1)!;
  expect(answer.content).toBe('!clarify <@' + owner + '> via Inbox\nAqua');
  expect(answer.message_reference?.message_id).toBe(question.id);
  expect(d.messages.filter(m => m.author.id === inboxBot)).toHaveLength(1);
  expect(await d.run(alice, 'show', d.post)).toMatchObject({ state: 'review', review: pending.review });
  await expect(d.review(async () => 'APPROVE\nCHANGES\nCheck again.')).rejects.toThrow('Ambiguous review');
  expect(d.messages.at(-1)).toBe(answer);
  expect(await d.review(async (_, prompt) => {
    const input = JSON.parse(prompt.split('\n').at(-1)!);
    expect(input.review.message).toBe(candidate.id);
    expect(input.history.at(-1).creatorClarification).toMatchObject({ creator: owner, question: question.id });
    expect(prompt).not.toContain(d.outside.content);
    return approval();
  })).toMatchObject({ used: 2, receipts: [{ state: 'done' }] });
  expect(await d.review(stop)).toMatchObject({ used: 2, receipts: [], reason: 'limit' });
  const built = await d.checkout(bob, await d.code(d.post));
  expect(built.prerequisites).toEqual([{ task: d.post, message: candidate.id, sha256: pending.review!.hash }]);
  expect(readFileSync(join(built.cwd, 'receipt.txt'), 'utf8')).toBe('aqua\n');
});

test('a cited manual patch is rechecked on private display, selection and send, without leaking corrupt bytes', async () => {
  using d = decision();
  const candidate = await d.submitPatch();
  const file = candidate.attachments[0]!;
  const bytes = d.files.get(file.id)!;
  const hold = await d.run(bob, 'ask', d.post, candidate.id, 'Color?', '--option', 'Aqua', '--option', 'Teal', '--source', candidate.id);
  await using ui = phone(d, settings);
  const open = (await ui.interact()).press('Answer 1');
  const corrupt = Buffer.alloc(bytes.length, 'X');
  d.files.set(file.id, corrupt);
  const denied = await ui.interact(open);
  expect(denied.content).toContain('unavailable');
  expect(denied.embeds).toEqual([]);
  d.files.set(file.id, bytes);
  const detail = await ui.interact(open);
  expect(JSON.stringify(detail.embeds)).toContain('+aqua');
  const pick = detail.select('Aqua');
  d.files.set(file.id, corrupt);
  expect((await ui.interact(...pick)).embeds).toEqual([]);
  d.files.set(file.id, bytes);
  const confirm = (await ui.interact(...pick)).press('Post answer');
  d.files.set(file.id, corrupt);
  expect((await ui.interact(confirm)).content).toContain('unavailable');
  expect(d.messages.at(-1)!.id).toBe(hold.revision);
  d.files.set(file.id, bytes);
  expect((await ui.interact(confirm)).content).toContain('Answer posted');
});

test('reviewer questions cannot cite an unseen message, smuggle a verdict or substitute a different patch', async () => {
  using d = decision();
  const candidate = await d.submitPatch();
  const foreign = d.create('Other task', 'Private source', other);
  for (const input of [
    { ...choice, sources: [foreign] }, { ...choice, sources: [d.outside.id] },
    { ...choice, sources: [d.post, d.post] }, { ...choice, message: foreign },
    { ...choice, options: ['Aqua', 'Aqua'] }, { ...choice, options: ['Aqua', '!accept'] },
    { ...choice, question: 'Teal?\n!done' }, { ...choice, question: 'Aqua?\nAPPROVE' }
  ]) await expect(d.review(ask(input))).rejects.toThrow(/review|option|messages/iu);
  await expect(d.review(async () => 'QUESTION\n{"question":')).rejects.toThrow('Invalid review');
  expect(d.messages.at(-1)).toBe(candidate);
  expect(d.reads.has(foreign)).toBe(false);
  expect((await d.run(alice, 'show', d.post)).state).toBe('review');
});

test('a source altered after a creator reply stops a resumed reviewer before inference', async () => {
  using d = decision();
  const note = d.send(d.post, owner, 'The selected color goes on the first line.');
  await d.submitPatch();
  await d.review(ask({ ...choice, sources: [note.id], multiple: true }));
  const question = d.messages.at(-1)!;
  d.send(d.post, owner, '!clarify Aqua', { message_reference: { message_id: question.id } });
  const input = note.content;
  note.content = 'The selected color goes on the second line.';
  await expect(d.review(stop)).rejects.toThrow('evidence');
  expect((await d.run(alice, 'show', d.post)).decisions).toMatchObject([{ unavailable: true }]);
  note.content = input;
  expect(await d.review(approval)).toMatchObject({ receipts: [{ state: 'done' }] });
});

test('the Inbox checks access again after downloading and keeps a long diff inside the private code block', async () => {
  using d = decision();
  const fence = String.fromCharCode(96).repeat(3);
  await d.submitPatch(fence + '\n@everyone ' + 'x'.repeat(2400) + ' omitted-tail\n');
  await d.review(async () => 'QUESTION\nKeep this line?');
  await using ui = phone(d, settings);
  const open = (await ui.interact()).press('Answer 1');
  const request = globalThis.fetch;
  globalThis.fetch = Object.assign(async (...args: Parameters<typeof fetch>) => {
    const response = await request(...args);
    ui.access.member = false;
    return response;
  }, request);
  try {
    const denied = await ui.interact(open);
    expect(denied.content).toContain('unavailable');
    expect(denied.embeds).toEqual([]);
  } finally { globalThis.fetch = request; }
  ui.access.member = true;
  const detail = await ui.interact(open);
  const evidence = detail.embeds?.[0]?.description ?? '';
  expect(evidence.split(fence)).toHaveLength(3);
  expect(evidence).toContain('…');
  expect(evidence).not.toContain('omitted-tail');
  expect(evidence).not.toContain('@everyone');
  expect(detail.allowedMentions).toEqual({ parse: [] });
  expect(detail.press('Write answer')).toBeTruthy();
});
