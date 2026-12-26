import { expect, test } from 'bun:test';
import sharp from 'sharp';
import { forumCommand } from '../src/forum-cli.js';
import { listenForum } from '../src/forum-listen.js';
import type { Respond } from '../src/forum-native.js';
import { alice, bob, other, owner } from './fixtures/forum.js';
import { pictureChat, swatch } from './fixtures/forum-images.js';

const listen = (post: string) => ['listen', 'codex', '--images', '--from', owner, '--post', post];
const stop: Respond = async () => { throw new Error('Unexpected model call'); };
const noop = () => {};
const rgb = async (data: string) => [...await sharp(Buffer.from(data, 'base64')).removeAlpha().raw().toBuffer()].slice(0, 3);

test('a phone-size image-only starter is resized, stripped and sent once with no signed URL or original', async () => {
  using d = pictureChat();
  const post = d.create('Screenshot', '');
  const starter = d.posts.get(post)!.messages[0]!;
  const png = await sharp(await swatch('#113355', 4000, 2860)).withMetadata().png().toBuffer();
  const bytes = Buffer.concat([png, Buffer.alloc(11674940 - png.length)]);
  starter.attachments = [d.attachment(post, 'IMG_0232.PNG', bytes)];
  const args = listen(post);
  const result = await forumCommand(await d.open(alice), args, async (_, prompt, signal, { pngs } = {}) => {
    expect(prompt).toContain('Image 1 — "IMG_0232.PNG" (image, resized to fit 2048 pixels)');
    expect(prompt).not.toContain('fixture-secret');
    expect(prompt).not.toContain('https:');
    expect(signal?.aborted).toBe(false);
    expect(pngs).toHaveLength(1);
    const image = await sharp(Buffer.from(pngs![0]!, 'base64')).metadata();
    expect(image).toMatchObject({ width: 2048, height: 1464, format: 'png' });
    expect(image.exif).toBeUndefined();
    return 'I see it';
  });
  expect(result).toMatchObject({ receipts: [{ post, input: post }] });
  expect(JSON.stringify(result)).not.toContain('fixture-secret');
  expect(await forumCommand(await d.open(alice), args, stop)).toMatchObject({ receipts: [] });
  expect(d.requests).toHaveLength(1);
});

test('chat keeps files in conversation order, shows one GIF frame and skips other senders, bots and links', async () => {
  using d = pictureChat();
  const post = d.create('Swatches', 'Which is first?');
  const gif = await sharp(Buffer.from([255, 0, 0, 0, 0, 255]), { raw: { width: 1, height: 2, channels: 3, pageHeight: 1 } })
    .gif({ delay: [100, 200], loop: 0 }).toBuffer();
  const a = d.attachment(post, 'first.gif', gif);
  const b = d.attachment(post, 'notes.md', Buffer.from('sample'));
  const c = d.attachment(post, 'second.jpg', await sharp(await swatch('blue')).jpeg().toBuffer());
  d.posts.get(post)!.messages[0]!.attachments = [a, b];
  d.send(post, alice, 'Red', { message_reference: { message_id: post } });
  const excluded = [d.attachment(post, 'wrong.png', Buffer.from('private'))];
  for (const id of [other, bob]) d.send(post, id, 'Ignore', { attachments: excluded });
  d.send(post, owner, '', { attachments: excluded, webhook_id: other });
  d.send(post, owner, 'Now compare', { attachments: [c], embeds: [{ url: excluded[0]!.url }] });
  await forumCommand(await d.open(alice), listen(post), async (_, prompt, signal, { pngs } = {}) => {
    expect(prompt).toContain('Image 1 — "first.gif" (first frame only');
    expect(prompt).toContain('notes.md — sample\nAssistant — Red\nUser ' + owner + ' — Now compare\nImage 2 — "second.jpg"');
    expect(prompt).not.toMatch(/fixture-secret|Ignore|wrong.png/);
    expect(pngs).toHaveLength(2);
    expect(await rgb(pngs![0]!)).toEqual([255, 0, 0]);
    expect((await rgb(pngs![1]!))[2]).toBeGreaterThan(250);
    return 'Blue';
  });
  expect(d.requests).toEqual([a.id, b.id, c.id]);
});

test('one listener reuses unchanged attachments and drops edited or removed ones on the next turn', async () => {
  using d = pictureChat();
  const post = d.create('Swatches', 'First');
  const args = { post, actors: new Set([owner]), bot: false, harness: 'claude' as const, limit: 4, seconds: 30, images: true };
  const starter = d.posts.get(post)!.messages[0]!;
  const red = d.attachment(post, 'a.png', await swatch('red'));
  const blue = d.attachment(post, 'a.png', await swatch('blue'));
  const note = d.attachment(post, 'b.txt', Buffer.from('Hello'));
  starter.attachments = [red, note];
  const inputs: number[][] = [];
  const response = await listenForum(await d.open(alice), args, async (_, prompt, signal, { pngs } = {}) => {
    inputs.push(pngs?.length ? await rgb(pngs[0]!) : []);
    expect(prompt.includes('b.txt — Hello')).toBe(inputs.length <= 2);
    return 'OK';
  }, async () => {
    if (inputs.length === 1) red.url = red.url.replace('fixture-secret', 'rotated');
    if (inputs.length === 2) starter.attachments = [blue];
    if (inputs.length === 3) starter.attachments = [];
    d.send(post, owner, 'Again');
  });
  expect(response.receipts).toHaveLength(4);
  expect(inputs).toEqual([[255, 0, 0], [255, 0, 0], [0, 0, 255], []]);
  expect(d.requests).toEqual([red.id, note.id, blue.id]);
});

test('a changed, answered, removed or hidden post during a download never reaches the model', async () => {
  const png = await swatch('blue');
  for (const race of ['edit', 'delete', 'detach', 'path', 'answer', 'denied', 'archived', 'author', 'task']) {
    let onFetch = noop;
    using d = pictureChat(() => onFetch());
    const post = d.create('Photo', 'Look');
    const { messages, thread } = d.posts.get(post)!;
    const starter = messages[0]!;
    onFetch = () => {
      if (race === 'edit') starter.content = 'Stop';
      if (race === 'delete') messages.pop();
      if (race === 'detach') starter.attachments = [];
      if (race === 'path') starter.attachments[0]!.url = starter.attachments[0]!.url.replace(post, other);
      if (race === 'answer') d.send(post, alice, 'Already done', { message_reference: { message_id: post } });
      if (race === 'denied') d.beforeRead.set(post, () => { throw Object.assign(new Error('Denied'), { status: 403 }); });
      if (race === 'archived') thread.thread_metadata.archived = true;
      if (race === 'author') starter.author.id = other;
      if (race === 'task') d.send(post, owner, '!task');
    };
    starter.attachments = [d.attachment(post, 'photo.png', png)];
    expect(await forumCommand(await d.open(alice), listen(post), stop)).toMatchObject({ receipts: [] });
    expect(d.requests).toHaveLength(1);
    expect(messages.filter(m => m.author.id === alice)).toHaveLength(race === 'answer' ? 1 : 0);
  }
});

test('an image is opt-in only for listen and size or count violations fail before the first download', async () => {
  using d = pictureChat();
  const post = d.create('Photo', '');
  const m = d.posts.get(post)!.messages[0]!;
  const worker = await d.open(alice);
  const file = d.attachment(post, 'photo.png', await swatch('red'));
  m.attachments = [file];
  await expect(forumCommand(worker, ['listen', 'codex', '--from', owner, '--post', post], stop)).rejects.toThrow('--images');
  await expect(forumCommand(worker, ['show', post, '--images'], stop)).rejects.toThrow('diswarm agent');
  for (const attachments of [
    [file, { ...file, size: -1 }], [{ ...file, size: 0.5 }], [file, { ...file, size: 32 * 1024 * 1024 + 1 }],
    Array.from({ length: 9 }, () => file), Array.from({ length: 3 }, () => ({ ...file, size: 23 * 1024 * 1024 })), [{ ...file, filename: 'photo.svg' }],
    [{ ...file, url: file.url.replace(post, other) }], [{ ...file, url: file.url.replace(file.id, other) }]
  ]) {
    m.attachments = attachments;
    await expect(forumCommand(worker, listen(post), stop)).rejects.toThrow(/size|MiB|16 KiB|download policy/);
  }
  expect(d.requests).toEqual([]);
});

test('a broken file cannot turn into a silent text-only answer, and the corrected upload can be retried', async () => {
  using d = pictureChat();
  const post = d.create('Chat', 'Describe');
  const m = d.posts.get(post)!.messages[0]!;
  const worker = await d.open(alice);
  const png = d.attachment(post, 'image.png', await swatch('blue'));
  for (const file of [
    { ...png, size: png.size - 1 }, { ...png, size: png.size + 1 }, { ...png, filename: 'fake.webp' },
    d.attachment(post, 'image.png', Buffer.from('<svg/>')), d.attachment(post, 'image.png', Buffer.from('0000ftypmp41'))
  ]) {
    m.attachments = [file];
    await expect(forumCommand(worker, listen(post), stop)).rejects.toThrow(/limit|Incomplete|mislabeled/);
    expect(d.posts.get(post)!.messages).toHaveLength(1);
  }
  m.attachments = [png];
  expect(await forumCommand(worker, listen(post), async () => 'Blue')).toMatchObject({ receipts: [{ input: post }] });
});
