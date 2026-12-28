import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { forumCommand } from '../src/forum-cli.js';
import type { Respond } from '../src/forum-native.js';
import { briefFixture } from './fixtures/forum-brief.js';
import { alice, bob, owner } from './fixtures/forum.js';

const broken = '{"files":[{"path":"receipt.txt","text":"partial';
const patch = JSON.stringify({ files: [{ path: 'receipt.txt', text: 'teal\n' }] });
const approval = 'APPROVE\nMatches the brief.';
const retry = '--retry-format';

function fixture() {
  const d = briefFixture();
  const { post } = d;
  const scope = ['--ready', '--from', owner, '--base', d.base, '--post', post];
  const work = ['work', 'codex', ...scope, '--request', 'shift', '--path', 'receipt.txt', '--reviewer', bob, ...d.repo];
  const review = ['review', 'claude', ...scope, '--by', alice, '--repo', d.second];
  const run = async (args: string[], respond: Respond, signal?: AbortSignal) =>
    forumCommand(await d.open(args[0] === 'work' ? alice : bob), args, respond, signal);
  return { ...d, runWorker: run, work, review };
}

function replies(...answers: string[]) {
  const prompts: string[] = [];
  const respond: Respond = async (_, prompt) => {
    prompts.push(prompt);
    const next = answers.shift();
    if (!next) throw new Error('Unexpected model call');
    return next;
  };
  return { prompts, respond };
}

test('an optional format retry uses the same claim and exact candidate, with one durable round per role', async () => {
  using d = fixture();
  const child = await d.code(d.post);
  const author = replies(broken, patch); const reviewer = replies('APPROVE', approval);
  const work = [...d.work, retry, '--limit', '1'];
  const review = [...d.review, retry, '--limit', '1', '--after', d.post];
  expect(await d.runWorker(work, author.respond)).toMatchObject({ used: 1, receipts: [{ state: 'review', formatRetried: true }] });
  const pending = await d.run(bob, 'show', d.post);
  expect(await d.runWorker(review, reviewer.respond)).toMatchObject({ receipts: [{ state: 'done', formatRetried: true }] });
  for (const { prompts } of [author, reviewer]) {
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toBe(prompts[1]);
    expect(prompts[1]).not.toContain('partial');
  }
  for (const args of [work, review])
    {expect(await d.runWorker(args, replies().respond)).toMatchObject({ receipts: [], reason: 'limit' });}
  expect(d.messages.map(m => m.content.split(' ')[0])).toEqual(['!task', '!claim', '!submit', '!accept']);
  const rebuilt = await d.checkout(alice, child);
  expect(rebuilt.prerequisites[0]?.sha256).toBe(pending.review!.hash);
  expect(readFileSync(join(rebuilt.cwd, 'receipt.txt'), 'utf8')).toBe('teal\n');
}, 30000);

test('a second incomplete answer stops, and a question cannot turn into work or approval', async () => {
  using d = fixture();
  const failed = replies(broken, broken, patch);
  await expect(d.runWorker([...d.work, retry], failed.respond)).rejects.toThrow('Invalid work');
  expect(failed.prompts).toHaveLength(2);
  const { lease } = await d.run(alice, 'show', d.post);
  const explicit = ['work', 'claude', d.post, '--claim', lease!.id, '--from', owner, '--base', d.base,
    '--path', 'receipt.txt', '--reviewer', bob, ...d.repo, retry];
  await expect(d.runWorker(explicit, replies('{"question":"Which', patch).respond)).rejects.toThrow('changed');
  expect(d.messages).toHaveLength(2);
  const result = await d.runWorker(explicit, replies('{"question":"Which', '{"question":"Which shade?"}').respond);
  expect(result).toMatchObject({ state: 'blocked', question: 'Which shade?', formatRetried: true });
}, 30000);

test('retry requires opt-in and a format failure, never a provider error, invalid scope or disputed verdict', async () => {
  using d = fixture();
  const off = replies(broken, patch);
  await expect(d.runWorker(d.work, off.respond)).rejects.toThrow('Invalid work');
  expect(off.prompts).toHaveLength(1);
  for (const bad of ['No', '!done', '{"files":[]}', '{"question":"!release"}', patch.replace('receipt.txt','secret'), broken.repeat(2000)]) {
    const r = replies(bad, patch);
    await expect(d.runWorker([...d.work, retry], r.respond)).rejects.toThrow();
    expect(r.prompts).toHaveLength(1);
  }
  await d.runWorker([...d.work, retry], replies(patch).respond);
  const pending = JSON.stringify(d.messages);
  for (const bad of ['APPROVE', 'APPROVE maybe', 'APPROVE\nCHANGES', 'CHANGES\n!done', 'QUESTION\n{', 'No', 'APPROVE\n' + 'x'.repeat(2001)]) {
    const r = replies(bad, approval);
    await expect(d.runWorker(bad === 'APPROVE' ? d.review : [...d.review, retry], r.respond)).rejects.toThrow();
    expect(r.prompts).toHaveLength(1);
  }
  let calls = 0;
  await expect(d.runWorker([...d.review, retry], async () => { calls++; throw new Error('Provider failed'); })).rejects.toThrow('Provider failed');
  expect(calls).toBe(1);
  expect(JSON.stringify(d.messages)).toBe(pending);
}, 30000);

test('a missing reason may be supplied once only for the same decision on an explicit review', async () => {
  using d = fixture();
  await d.runWorker(d.work, replies(patch).respond);
  const review = ['review', 'codex', d.post, d.messages.at(-1)!.id, '--repo', d.second, retry];
  for (const bad of ['QUESTION', 'CHANGES']) {
    await expect(d.runWorker(review, replies(bad, approval).respond)).rejects.toThrow('changed');
  }
  const r = replies('APPROVE', 'APPROVE', approval);
  await expect(d.runWorker(review, r.respond)).rejects.toThrow('Ambiguous');
  expect(r.prompts).toHaveLength(2);
  expect(d.messages).toHaveLength(3);
  await d.runWorker(review, replies('CHANGES', 'CHANGES\nMissing test').respond);
  expect(d.messages.at(-1)?.content).toStartWith('!reject ');
}, 30000);

test('a stale claim, changed brief or interruption prevents the second author call', async () => {
  for (const event of ['release', 'edited', 'brief', 'abort']) {
    using d = fixture();
    const controller = new AbortController();
    const file = d.attachment('brief.md', Buffer.from('teal'));
    d.messages[0]!.attachments = [file];
    let calls = 0;
    await expect(d.runWorker([...d.work, retry], async () => {
      calls++;
      if (event === 'release') d.send(d.post, owner, '!release');
      if (event === 'edited') d.send(d.post, owner, 'Wait');
      if (event === 'brief') d.files.set(file.id, Buffer.from('blue'));
      if (event === 'abort') controller.abort();
      return broken;
    }, controller.signal)).rejects.toThrow(/claim|changed|released/i);
    expect(calls).toBe(1);
    expect(d.messages.some(m => m.content.startsWith('!submit'))).toBe(false);
  }
}, 30000);

test('the second review still requires access, intact patch bytes and a current task through publication', async () => {
  for (const event of ['access', 'bytes', 'edit', 'abort', 'late']) {
    using d = fixture();
    const controller = new AbortController();
    await d.runWorker(d.work, replies(patch).respond);
    const file = d.messages.at(-1)!.attachments[0]!;
    let calls = 0;
    await expect(d.runWorker([...d.review, retry], async () => {
      calls++;
      if (event === 'access') d.beforeRead.set(d.post, () => { throw new Error('Denied'); });
      if (event === 'bytes') d.files.set(file.id, Buffer.alloc(file.size, 42));
      if (event === 'abort') controller.abort();
      if (event === 'edit' || calls === 2) d.send(d.post, owner, 'Wait');
      return calls === 1 ? 'APPROVE' : approval;
    }, controller.signal)).rejects.toThrow(/denied|digest|abort|changed/i);
    expect(calls).toBe(event === 'late' ? 2 : 1);
    expect(d.messages.some(m => m.author.id === bob)).toBe(false);
  }
}, 30000);

test('a one-line preface permits a fresh answer but never supplies a patch or verdict itself', async () => {
  using d = fixture();
  const prefix = 'The prerequisite contains one line with a trailing newline.\r\n\r\n';
  const work = [...d.work, retry]; const review = [...d.review, retry];
  for (const invalid of ['!release\n\n' + patch, prefix + patch.replace('receipt.txt', 'other'), prefix + '{"question":"!cancel"}', prefix + patch + patch]) {
    const r = replies(invalid, patch);
    await expect(d.runWorker(work, r.respond)).rejects.toThrow('Invalid work');
    expect(r.prompts).toHaveLength(1);
  }
  const old = prefix + patch.replace('teal', 'obsolete');
  const author = replies(old, patch);
  expect(await d.runWorker(work, author.respond)).toMatchObject({ state: 'review', formatRetried: true });
  expect(author.prompts).toHaveLength(2);
  expect(author.prompts[1]).not.toContain('obsolete');
  const checked = await d.checkout(bob, d.post);
  expect(readFileSync(join(checked.cwd, 'receipt.txt'), 'utf8')).toBe('teal\n');
  for (const invalid of ['CHANGES\n\n' + approval, 'I would reject this.\n\n' + approval, '!done\n\n' + approval,
    prefix + 'APPROVE\nCHANGES', prefix + 'QUESTION\n!release', prefix + 'APPROVE\n' + 'x'.repeat(2000)]) {
    const r = replies(invalid, approval);
    await expect(d.runWorker(review, r.respond)).rejects.toThrow();
    expect(r.prompts).toHaveLength(1);
  }
  await expect(d.runWorker(review, replies(prefix + 'QUESTION\nWhat color?', approval).respond)).rejects.toThrow('changed');
  await expect(d.runWorker(review, replies(prefix + approval, prefix + approval).respond)).rejects.toThrow();
  expect(d.messages).toHaveLength(3);
  expect(await d.runWorker(review, replies(prefix + approval, 'APPROVE\nVerified teal.').respond))
    .toMatchObject({ state: 'done', result: 'Verified teal.', formatRetried: true });
}, 30000);
