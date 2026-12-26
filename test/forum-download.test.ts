import { expect, test } from 'bun:test';
import { ComponentType, Routes } from 'discord.js';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recoverFile } from '../scripts/live/forum-process.js';
import { sha256Hex } from '../src/digest.js';
import { ForumAgent } from '../src/forum-agent.js';
import { forumCommand } from '../src/forum-cli.js';
import { temporaryDirectory } from '../src/temporary-directory.js';
import { alice, bob, forum, other, owner } from './fixtures/forum.js';
import { pictureChat } from './fixtures/forum-images.js';
import { reviewFixture } from './fixtures/forum-review.js';

const bytes = Buffer.from('approved bytes\n');
const hash = sha256Hex(bytes);
const noop = () => {};

test('a replacement CLI downloads the accepted patch after history access returns', async () => {
  const d = reviewFixture();
  try {
    const post = await d.code();
    await d.run(alice, 'claim', post);
    const checkout = await d.checkout(alice, post);
    const patch = d.patch(checkout.cwd, 'receipt.txt', 'aqua\n');
    const candidate = await d.submit(post, patch);
    const result = await d.accept(post, candidate.revision);
    const approved = result.approved!;
    d.create('Unrelated', '!task');
    expect(recoverFile(d, post, approved.message, approved.hash)).toEqual({
      withheldOnHistoryLoss: true, retrySha256: sha256Hex(readFileSync(patch)), bytes: statSync(patch).size
    });
    expect(d.posts.get(post)?.messages).toHaveLength(4);
  } finally { d.cleanup(); }
}, 20000);

test.each(['revoked', 'moved', 'linked', 'starter', 'removed', 'replaced', 'edited', 'reference', 'webhook'])(
  'agent file withholds a downloaded reply when its source changes (%s)', async change => {
    await using dir = await temporaryDirectory(join(tmpdir(), 'file-denial-'));
    let fetched = false;
    using d = pictureChat(() => { fetched = true; });
    const post = d.create('Task', '!task', bob);
    const neighbor = d.create('Unrelated', '!task');
    const file = d.attachment(post, 'receipt.txt', bytes);
    const reply = d.send(post, owner, 'Evidence', { attachments: [file], message_reference: { message_id: post, channel_id: post } });
    const { thread, messages } = d.posts.get(post)!;
    const api = d.api(alice); const get = api.get;
    api.get = async (route, options) => {
      if (fetched && route === Routes.channel(post)) {
        if (change === 'revoked') throw Object.assign(new Error('Access removed'), { status: 403 });
        if (change === 'moved') thread.parent_id = other;
        if (change === 'linked') messages[0]!.components = [{ content: 'Local session · fixture' }];
        if (change === 'starter') messages[0]!.content = 'Different task';
        if (change === 'removed') messages.pop();
        if (change === 'replaced') file.url = file.url.replace('receipt.txt', 'different.txt');
        if (change === 'edited') reply.edited_timestamp = new Date().toISOString();
        if (change === 'reference') reply.message_reference!.channel_id = neighbor;
        if (change === 'webhook') reply.webhook_id = bob;
      }
      return get(route, options);
    };
    const agent = await ForumAgent.connect(api, forum, d.now);
    await expect(forumCommand(agent, ['file', post, reply.id, file.id, '--output', join(dir.path, 'copy')]))
      .rejects.toThrow(/Access removed|outside|Unknown message|source changed/);
    expect(d.requests).toEqual([file.id]);
    expect(readdirSync(dir.path)).toEqual([]);
    expect(d.reads).toEqual(new Set([post]));
  });

test('a fresh worker pins a file to its activity version and digest, recovers from corrupt data and preserves an existing copy', async () => {
  await using dir = await temporaryDirectory(join(tmpdir(), 'file-activity-'));
  using d = pictureChat();
  const post = d.create('Task', 'Check the patch');
  const file = d.attachment(post, 'receipt.txt', bytes);
  const message = d.send(post, owner, 'For <@' + alice + '>', { attachments: [file] });
  const state = ['--state', join(dir.path, 'reader.sqlite')];
  const page = await d.run(alice, 'activity', ...state);
  const event = page.items.find(e => e.id === message.id)!;
  expect(event.reason).toBe('mention');
  const output = join(dir.path, 'receipt.txt');
  const save = (digest: string, version: string) =>
    d.run(alice, 'file', post, message.id, file.id, '--sha256', digest, '--version', version, '--output', output);
  const before = readdirSync(dir.path);
  await expect(save('bad', event.version!)).rejects.toThrow('SHA-256');
  await expect(save(hash, 'bad')).rejects.toThrow('SHA-256');
  message.content = 'Withdrawn';
  await expect(save(hash, event.version!)).rejects.toThrow('version changed');
  expect(d.requests).toEqual([]);
  message.content = 'For <@' + alice + '>';
  d.files.set(file.id, Buffer.alloc(file.size));
  await expect(save(hash, event.version!)).rejects.toThrow('digest mismatch');
  expect(readdirSync(dir.path)).toEqual(before);
  expect(await d.run(alice, 'activity', ...state)).toEqual(page);
  d.files.set(file.id, bytes);
  expect(await save(hash, event.version!)).toEqual({ path: output, bytes: bytes.length, sha256: hash });
  expect(readFileSync(output)).toEqual(bytes);
  if (process.platform !== 'win32') expect(statSync(output).mode & 0o777).toBe(0o600);
  writeFileSync(output, 'local edit');
  await expect(save(hash, event.version!)).rejects.toThrow('EEXIST');
  expect(readFileSync(output, 'utf8')).toBe('local edit');
  expect(readdirSync(dir.path).filter(name => name.startsWith('.diswarm-download-'))).toEqual([]);
  await d.run(alice, 'ack', page.receipt!, ...state);
  expect((await d.run(alice, 'activity', ...state)).items).toEqual([]);
});

test('a file component in the starter survives CDN signature rotation and an unrelated reply during download', async () => {
  await using dir = await temporaryDirectory(join(tmpdir(), 'file-starter-'));
  let rotate = noop;
  using d = pictureChat(() => rotate());
  const post = d.create('Task', 'Read the file');
  const file = d.attachment(post, 'receipt.txt', bytes);
  const media = { attachment_id: file.id, url: file.url };
  d.posts.get(post)!.messages[0]!.components = [{ type: ComponentType.Container, components: [
    { type: ComponentType.File, file: media, name: file.filename, size: file.size }
  ] }];
  rotate = () => {
    media.url = file.url.replace('fixture-secret', 'new-signature');
    d.send(post, bob, 'Another reply');
  };
  const output = join(dir.path, 'copy');
  const saved = await d.run(alice, 'file', post, post, file.id, '--output', output, '--sha256', hash);
  expect(saved.sha256).toBe(hash);
  expect(d.requests).toEqual([file.id]);
  expect(readdirSync(dir.path)).toEqual(['copy']);
});
