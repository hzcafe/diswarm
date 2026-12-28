import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import { sha256Hex } from '../src/digest.js';
import type { Respond } from '../src/forum-native.js';
import { alice, bob, other, owner } from './fixtures/forum.js';
import { briefFixture } from './fixtures/forum-brief.js';
import { swatch } from './fixtures/forum-images.js';

const patch = JSON.stringify({ files: [{ path: 'receipt.txt', text: 'aqua\n' }] });
const verdict = 'APPROVE\nMatches the attached brief.';
const stop: Respond = async () => { throw new Error('Unexpected inference'); };
const note = Buffer.from('Set the receipt to aqua.');

test('a task attachment survives independent pickup, review, host restart and dependent checkout', async () => {
  using d = briefFixture();
  const source = d.attachment('notes.md', note);
  d.messages[0]!.attachments = [source];
  const excluded = [d.attachment('other.zip', Buffer.from('outside'))];
  d.send(d.post, other, 'untrusted', { attachments: excluded });
  d.send(d.post, owner, 'forged', { attachments: excluded, webhook_id: other });
  const check = (prompt: string) => {
    expect(prompt).not.toMatch(/fixture-secret|https:|other.zip|outside|untrusted|forged/);
    expect(JSON.parse(prompt.split('\n').at(-1)!).history[0]).toMatchObject({
      id: d.post, author: owner, attachments: [{ id: source.id, name: source.filename, sha256: sha256Hex(note), text: note.toString() }]
    });
  };
  await d.work(async (_, prompt) => { check(prompt); return patch; });
  expect(d.messages.at(-1)!.content).toContain('Brief SHA-256');
  source.url = source.url.replace('fixture-secret', 'rotated');
  await d.review(async (_, prompt) => { check(prompt); expect(prompt).toContain('+aqua'); return verdict; });
  expect(await d.work(stop)).toMatchObject({ used: 1, receipts: [] });
  expect(await d.review(stop)).toMatchObject({ used: 1, receipts: [] });
  const next = await d.code(d.post);
  const checkout = await d.checkout(bob, next);
  expect(readFileSync(join(checkout.cwd, 'receipt.txt'), 'utf8')).toBe('aqua\n');
});

const checkImages: Respond = async (harness, prompt, _signal, { pngs:images } = {}) => {
  expect(prompt).not.toContain('fixture-secret');
  const { history } = JSON.parse(prompt.split('\n').at(-1)!);
  expect(history.map((row: { attachments: Array<{ image: number }> }) => row.attachments[0]?.image)).toEqual([1, 2]);
  expect(images).toHaveLength(2);
  const pixels = await Promise.all(images!.map(async png => {
    const bytes = await sharp(Buffer.from(png, 'base64')).removeAlpha().raw().toBuffer();
    return [...bytes.subarray(0, 3)];
  }));
  expect(pixels).toEqual([[255, 0, 0], [0, 0, 255]]);
  return harness === 'codex' ? patch : verdict;
};

test('both roles opt into ordered image previews independently and retry the existing claim', async () => {
  using d = briefFixture();
  d.messages[0]!.attachments = [d.attachment('red.png', await swatch('red'))];
  d.send(d.post, owner, 'Second', { attachments: [d.attachment('blue.png', await swatch('blue'))] });
  await expect(d.work(stop)).rejects.toThrow('--images');
  await d.work(checkImages, '--images');
  await expect(d.review(stop)).rejects.toThrow('--images');
  await d.review(checkImages, '--images');
  expect(d.messages.filter(m => m.content.startsWith('!claim'))).toHaveLength(1);
  expect((await d.run(alice, 'show', d.post)).state).toBe('done');
});

test('a fresh reviewer refuses missing, changed or replaced brief files even with the same size', async () => {
  using d = briefFixture();
  const source = d.attachment('brief.txt', note);
  const message = d.send(d.post, owner, 'Instructions', { attachments: [source] });
  await d.work(async () => patch);
  const before = d.messages.length;
  d.files.set(source.id, Buffer.alloc(note.length, 65));
  await expect(d.review(stop)).rejects.toThrow('differs from the submission');
  d.files.set(source.id, note);
  message.attachments = [d.attachment(source.filename, note)];
  await expect(d.review(stop)).rejects.toThrow('differs from the submission');
  message.attachments = [];
  await expect(d.review(stop)).rejects.toThrow('differs from the submission');
  expect(d.messages).toHaveLength(before);
  message.attachments = [source];
  await d.review(async () => verdict);
  expect((await d.run(bob, 'show', d.post)).state).toBe('done');
});

test('a late clarification can carry new evidence without changing the original submission record', async () => {
  using d = briefFixture();
  d.messages[0]!.attachments = [d.attachment('brief.txt', note)];
  await d.work(async () => patch);
  await d.review(async () => 'QUESTION\nIs a trailing newline required?');
  const question = d.messages.at(-1)!;
  const extra = d.attachment('format.md', Buffer.from('Exactly one newline.'));
  d.send(d.post, owner, '!clarify See file.', { attachments: [extra], message_reference: { message_id: question.id } });
  const args = d.reviewer.indexOf('--limit');
  d.reviewer[args + 1] = '2';
  const second = await d.review(async (_, prompt) => {
    expect(prompt).toContain('Exactly one newline.');
    expect(prompt).toContain(note.toString());
    return verdict;
  });
  expect(second).toMatchObject({ used: 2, receipts: [{ state: 'done' }] });
});

test('a byte change before a question, a patch or a verdict blocks publication', async () => {
  using d = briefFixture();
  const source = d.attachment('brief.txt', note);
  d.messages[0]!.attachments = [source];
  const alter = (answer: string) => async () => {
    d.files.set(source.id, Buffer.alloc(note.length, 65));
    return answer;
  };
  for (const answer of [JSON.stringify({ question: 'Which file?' }), patch]) {
    await expect(d.work(alter(answer))).rejects.toThrow('digest changed');
    expect(d.messages).toHaveLength(2);
    d.files.set(source.id, note);
  }
  await d.work(async () => patch);
  await expect(d.review(alter(verdict))).rejects.toThrow('digest changed');
  expect(d.messages).toHaveLength(3);
  d.files.set(source.id, note);
  await d.review(async () => verdict);
  expect(d.messages).toHaveLength(4);
});

test('revocation while fetching a brief stops before inference on either host', async () => {
  for (const phase of ['work', 'review']) {
    using d = briefFixture();
    const source = d.attachment('brief.md', note);
    d.messages[0]!.attachments = [source];
    if (phase === 'review') await d.work(async () => patch);
    const fetch = globalThis.fetch;
    globalThis.fetch = Object.assign(async (input: string | Request | URL, init?: RequestInit) => {
      const result = await fetch(input, init);
      if ((input instanceof Request ? input.url : String(input)).includes(source.id)) d.send(d.post, owner, '!cancel');
      return result;
    }, fetch);
    const attempt = phase === 'review' ? d.review(stop) : d.work(stop);
    await expect(attempt).rejects.toThrow(/scope|changed|stale|claim/);
    expect((await d.run(alice, 'show', d.post)).state).toBe('cancelled');
  }
});

test('the worker rejects a mismatched CDN path, unsupported content, invalid bytes and excessive input', async () => {
  using d = briefFixture();
  const starter = d.messages[0]!;
  const text = d.attachment('one.txt', note);
  starter.attachments = [{ ...text, url: text.url.replace(d.post, other) }];
  await expect(d.work(stop)).rejects.toThrow('policy');
  starter.attachments = [d.attachment('one.txt', Buffer.from([0xff]))];
  await expect(d.work(stop)).rejects.toThrow(/UTF-8|encoded data|invalid/i);
  starter.attachments = [d.attachment('bad.png', note)];
  await expect(d.work(stop, '--images')).rejects.toThrow('mislabeled');
  starter.attachments = [d.attachment('big.md', Buffer.alloc(16385))];
  await expect(d.work(stop)).rejects.toThrow('16 KiB');
  starter.attachments = Array.from({ length: 9 }, () => d.attachment('x.txt', note));
  await expect(d.work(stop)).rejects.toThrow('eight files');
  starter.attachments = Array.from({ length: 4 }, () => d.attachment('x.txt', Buffer.alloc(16384, 65)));
  await expect(d.work(stop)).rejects.toThrow('64 KiB');
  expect(d.messages).toHaveLength(2);
});

test('an earlier holder can hand over a note without granting access to files from a new source', async () => {
  using d = briefFixture();
  d.messages[0]!.content = '!task at ' + d.base + '\nUpdate the receipt.';
  d.send(d.post, other, '!claim');
  const file = d.attachment('third-party.txt', note);
  d.send(d.post, other, '!handoff <@' + alice + '>\nMy notes', { attachments: [file] });
  await expect(d.work(stop)).rejects.toThrow('earlier participants');
  expect(d.messages.at(-1)!.content).toStartWith('!claim ');
});

test('changed CDN paths during work invalidate a task even if the file keeps its ID and bytes', async () => {
  using d = briefFixture();
  const source = d.attachment('notes.txt', note);
  d.messages[0]!.attachments = [source];
  await expect(d.work(async () => {
    source.url = source.url.replace('notes.txt', 'other.txt');
    return patch;
  })).rejects.toThrow('changed');
  expect(d.messages).toHaveLength(2);
});

test('a deleted source message leaves the candidate pending for manual review', async () => {
  using d = briefFixture();
  const entry = d.send(d.post, owner, 'See brief', { attachments: [d.attachment('notes.txt', note)] });
  await d.work(async () => patch);
  d.messages.splice(d.messages.indexOf(entry), 1);
  await expect(d.review(stop)).rejects.toThrow('differs from the submission');
  expect((await d.run(bob, 'show', d.post)).state).toBe('review');
});
