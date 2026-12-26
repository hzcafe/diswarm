import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { recoverUpload } from '../scripts/live/forum-process.js';
import { transferTrial } from '../scripts/live/forum-transfer.js';
import { sha256Hex } from '../src/digest.js';
import { ForumAgent } from '../src/forum-agent.js';
import { forumCommand } from '../src/forum-cli.js';
import { alice, bob, forum, owner } from './fixtures/forum.js';
import { reviewFixture } from './fixtures/forum-review.js';

const report = 'Tests passed\n';

test('the transfer pilot uses one bot and a normal discussion with no task or session binding', async () => {
  using d = transfer();
  const post = d.create('File transfer', 'Scripted check', alice);
  const result = await transferTrial(d.api(alice), { forum, actor: alice, post, dir: d.dir });
  expect(result).toMatchObject({ post, writesAfterStarter: 1, unrelatedReads: 0, lostResponse: true,
    retryMatched: true, conflictDenied: true });
  expect(d.reads).toEqual(new Set([post]));
  expect(d.files.size).toBe(1);
});

function transfer() {
  const d = reviewFixture();
  const post = d.create('Report', 'What happened?');
  const other = d.create('Unrelated', '!task');
  const path = join(d.dir, 'report.txt');
  writeFileSync(path, report);
  const args = ['--file', path, '--request', 'private-request-key'];
  const upload = (caption = 'Results') => d.run(alice, 'post', post, caption, ...args);
  const { messages, thread } = d.posts.get(post)!;
  return { ...d, post, other, path, args, upload, messages, thread, [Symbol.dispose]: d.cleanup };
}

test('a CLI killed after sending its report recovers one upload and a different worker verifies it after losing access', () => {
  using d = transfer();
  expect(recoverUpload(d, d.post, report)).toEqual({ withheldOnHistoryLoss: true, retrySha256: sha256Hex(report), bytes: report.length });
  expect(d.posts.get(d.post)?.messages).toHaveLength(2);
  expect(d.posts.get(d.other)?.messages).toHaveLength(1);
  expect(d.files.size).toBe(1);
}, 20000);

test('a lost response and a later restart find the same upload past a full page, ignoring other authors and webhooks', async () => {
  using d = transfer();
  const rest = d.api(alice); const send = rest.post;
  rest.post = async (route, options) => {
    await send(route, options);
    throw new Error('Lost response');
  };
  const worker = await ForumAgent.connect(rest, forum, d.now);
  const first = await forumCommand(worker, ['post', d.post, 'Results', ...d.args]);
  const saved = d.messages[1]!;
  expect(first).toMatchObject({ id: saved.id, sha256: sha256Hex(report), files: [{ id: saved.attachments[0]!.id }] });
  expect(saved.content).not.toContain('private-request-key');
  for (let i = 0; i < 110; i++) d.send(d.post, owner, 'Progress ' + i);
  d.send(d.post, bob, saved.content);
  d.send(d.post, alice, saved.content, { webhook_id: owner });
  saved.attachments[0]!.url += '?hm=refreshed';
  d.thread.thread_metadata.archived = true;
  expect(first).toEqual(await d.upload());
  expect(d.files.size).toBe(1);
  expect(d.reads).toEqual(new Set([d.post]));
  expect(d.messages).toHaveLength(114);
});

test.each(['bytes', 'caption', 'name', 'duplicate', 'edited', 'missing', 'corrupt'])(
  'retrying a file request with conflicting %s cannot publish again', async change => {
    using d = transfer();
    await d.upload();
    const message = d.messages[1]!;
    const file = message.attachments[0]!;
    if (change === 'bytes') writeFileSync(d.path, 'Tests failed\n');
    if (change === 'name') file.filename = 'other.txt';
    if (change === 'duplicate') d.send(d.post, alice, message.content, { attachments: [file] });
    if (change === 'edited') {
      message.edited_timestamp = new Date().toISOString();
      message.content += '\nEdited';
    }
    if (change === 'missing') message.attachments = [];
    if (change === 'corrupt') d.files.set(file.id, Buffer.alloc(file.size));
    const count = d.messages.length;
    await expect(d.upload(change === 'caption' ? 'Revised' : 'Results')).rejects.toThrow(/Conflicting|digest mismatch/);
    expect(d.files.size).toBe(1);
    expect(d.messages).toHaveLength(count);
  });

test('an upload is unconfirmed while inaccessible and is recovered only after its receipt can be checked', async () => {
  using d = transfer();
  let confirmations = 0;
  d.beforeRead.set(d.post, () => {
    if (d.files.size && ++confirmations === 2) throw Object.assign(new Error('Lost read access'), { status: 403 });
  });
  await expect(d.upload()).rejects.toThrow('Lost read access');
  const sent = d.messages[1]!;
  d.beforeRead.clear();
  expect(await d.upload()).toMatchObject({ id: sent.id, sha256: sha256Hex(report) });
  expect(d.files.size).toBe(1);
  expect(d.messages).toHaveLength(2);
});

test('keyed uploads validate before publishing and the ordinary text and attachment formats are unchanged', async () => {
  using d = transfer();
  await expect(d.run(alice, 'post', d.post, 'Results', '--request', 'key')).rejects.toThrow('--file');
  await expect(d.run(alice, 'post', d.post, 'Results', '--file', d.path, '--request', 'bad key')).rejects.toThrow('--request');
  await expect(d.upload('!claim')).rejects.toThrow('task command');
  await expect(d.upload('x'.repeat(2000))).rejects.toThrow('Shorten');
  d.thread.thread_metadata.archived = true;
  await expect(d.upload()).rejects.toThrow('archived');
  expect(d.messages).toHaveLength(1);
  d.thread.thread_metadata.archived = false;
  const text = await d.run(alice, 'post', d.post, 'Results');
  const file = await d.run(alice, 'post', d.post, 'Results', '--file', d.path);
  expect([text.text, file.text]).toEqual(['Results', 'Results']);
  expect(file).not.toHaveProperty('sha256');
  expect(d.files.size).toBe(1);
});
