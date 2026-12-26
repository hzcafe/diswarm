import { expect, test } from 'bun:test';
import { sha256Hex } from '../src/digest.js';
import { ForumAgent } from '../src/forum-agent.js';
import { forumCommand } from '../src/forum-cli.js';
import { listenForum } from '../src/forum-listen.js';
import type { Respond } from '../src/forum-native.js';
import { alice, bob, discord, forum, owner } from './fixtures/forum.js';
import { reviewFixture } from './fixtures/forum-review.js';

const long = '## Notes\n\n' + '🌊'.repeat(6200) + '\n\nThe last color is aqua.';
const listen = ['listen', 'codex', '--from', owner];
const unexpected: Respond = async () => { throw new Error('Unexpected inference'); };

function chat() {
  const d = reviewFixture();
  const post = d.create('Phone', 'Summarize the changes');
  const messages = d.posts.get(post)!.messages;
  const ask = async (respond: Respond) => forumCommand(await d.open(alice), [...listen, '--post', post], respond);
  return { ...d, post, messages, ask, [Symbol.dispose]: d.cleanup };
}

test('a long phone reply lands once and a fresh listener restores the complete answer without repeating its preview', async () => {
  using d = chat();
  const result = await d.ask(async () => long);
  const reply = d.messages[1]!;
  expect(result).toMatchObject({ receipts: [{ post: d.post, input: d.post, reply: reply.id }] });
  expect(reply.message_reference?.message_id).toBe(d.post);
  expect(reply.content.length).toBeLessThanOrEqual(2000);
  expect(reply.content).toContain('## Notes');
  expect(reply.content).not.toContain('aqua');
  expect(reply.content).not.toContain('�');
  expect(reply.attachments).toHaveLength(1);
  const file = reply.attachments[0]!;
  expect(file.filename).toBe('reply.md');
  expect(d.files.get(file.id)?.toString()).toBe(long);
  expect(await d.ask(unexpected)).toMatchObject({ receipts: [] });
  d.send(d.post, owner, 'Which color was last?', { message_reference: { message_id: reply.id } });
  await d.ask(async (_, prompt) => {
    expect(prompt.split('## Notes')).toHaveLength(2);
    expect(prompt).toContain('Assistant — ' + long + '\nUser ' + owner + ' — Which color was last?');
    return 'Aqua';
  });
  expect(d.messages).toHaveLength(4);
});

test('a lost upload acknowledgement recovers one answer and a different suffix conflicts on replay', async () => {
  using d = chat();
  const rest = d.api(alice); const post = rest.post;
  rest.post = async (route, options) => {
    await post(route, options);
    throw new Error('Lost response');
  };
  const agent = await ForumAgent.connect(rest, forum);
  const args = ['answer', d.post, d.post, long];
  const first = await forumCommand(agent, args);
  expect(first).toMatchObject({ sha256: sha256Hex(long), replyTo: d.post });
  expect(await forumCommand(await d.open(alice), args)).toEqual(first);
  await expect(d.run(alice, 'answer', d.post, d.post, long + 'Changed')).rejects.toThrow('already answered');
  expect(d.files.size).toBe(1);
  expect(d.messages).toHaveLength(2);
});

test('an unsupported input stays pending while another post gets its answer and a correction can be retried', async () => {
  const d = discord();
  const after = d.create('Old', 'Outside');
  const bad = d.create('One', 'Unsupported');
  const skipped = d.posts.get(bad)!.messages[0]!;
  skipped.attachments = [{ id: bob, filename: 'private.zip', url: 'https://example.invalid', size: 4 }];
  const good = d.create('Two', 'Hello');
  const run = async (respond: Respond) => forumCommand(await d.open(alice), [...listen, '--after', after, '--limit', '1'], respond);
  const output = await run(async (_, prompt) => {
    expect(prompt).not.toContain('Unsupported');
    return 'Hi';
  });
  expect(output).toMatchObject({ receipts: [{ post: good }], unanswered: [{ post: bad, input: bad, reason: 'prompt' }] });
  expect(JSON.stringify(output)).not.toMatch(/private|example|Unsupported/);
  expect(d.posts.get(bad)!.messages).toHaveLength(1);
  await expect(forumCommand(await d.open(alice), [...listen, '--post', bad], unexpected)).rejects.toThrow('16 KiB');
  skipped.attachments = [];
  expect(await run(async () => 'Recovered')).toMatchObject({ receipts: [{ post: bad }] });
  expect(d.posts.get(good)!.messages).toHaveLength(2);
});

test('the inline limit preserves a complete Unicode preview and keeps control words out of replies', async () => {
  using d = chat();
  const inline = '🌊'.repeat(1000);
  await d.ask(async () => inline);
  expect(d.messages[1]).toMatchObject({ content: inline, attachments: [] });
  d.send(d.post, owner, 'More');
  const text = 'x'.repeat(1099) + '🌊' + 'y'.repeat(900);
  await d.ask(async () => text);
  const reply = d.messages.at(-1)!;
  expect(reply.content.startsWith('x'.repeat(1099) + '…')).toBe(true);
  expect(d.files.get(reply.attachments[0]!.id)?.toString()).toBe(text);
  d.send(d.post, owner, 'Now?');
  await expect(d.ask(async () => '!claim\n' + long)).rejects.toThrow('task command');
  expect(d.messages).toHaveLength(5);
});

test('a changed question or replaced attachment during download prevents a delivery receipt', async () => {
  for (const race of ['edit', 'replace']) {
    using d = chat();
    const fetch = globalThis.fetch;
    globalThis.fetch = Object.assign(async (input: string | Request | URL, init?: RequestInit) => {
      const response = await fetch(input, init);
      if (race === 'edit') d.messages[0]!.content = 'Wait';
      else d.messages[1]!.attachments[0]!.id = bob;
      return response;
    }, fetch);
    await expect(d.run(alice, 'answer', d.post, d.post, long)).rejects.toThrow('changed');
    expect(d.messages).toHaveLength(2);
  }
});

test('a damaged full answer blocks replay and inference, including forged previews and missing attachments', async () => {
  using d = chat();
  await d.ask(async () => long);
  const reply = d.messages[1]!; const file = reply.attachments[0]!;
  d.files.set(file.id, Buffer.alloc(file.size));
  await expect(d.run(alice, 'answer', d.post, d.post, long)).rejects.toThrow('digest');
  d.send(d.post, owner, 'Follow up');
  await expect(d.ask(unexpected)).rejects.toThrow('digest');
  d.files.set(file.id, Buffer.from(long));
  reply.content = 'Changed ' + reply.content;
  await expect(d.ask(unexpected)).rejects.toThrow('preview');
  reply.attachments = [];
  await expect(d.ask(unexpected)).rejects.toThrow('missing');
  expect(d.messages).toHaveLength(3);
});

test('an incoming copy keeps member attachment limits and a large assistant reply keeps the prompt budget', async () => {
  using d = chat();
  await d.ask(async () => 'f'.repeat(65537));
  const reply = d.messages[1]!;
  d.send(d.post, owner, 'Follow up');
  await expect(d.ask(unexpected)).rejects.toThrow('64 KiB');
  d.messages.splice(1);
  Object.assign(d.messages[0]!, { content: reply.content, attachments: reply.attachments });
  await expect(d.ask(unexpected)).rejects.toThrow('16 KiB');
});

test('a model or send failure still stops a scan before the next post', async () => {
  for (const failure of ['model', 'send']) {
    const d = discord();
    const after = d.create('Old', 'Outside');
    d.create('One', 'Run');
    const other = d.create('Two', 'Later');
    const api = d.api(alice);
    api.post = async () => { throw new Error('send'); };
    const worker = await ForumAgent.connect(api, forum);
    const result = forumCommand(worker, [...listen, '--after', after], async () => {
      if (failure === 'model') throw new Error('model');
      return 'Hello';
    });
    await expect(result).rejects.toThrow(failure);
    expect(d.reads.has(other)).toBe(false);
  }
});

test('a phone stop clears the pending error and lets the same scan answer the next question', async () => {
  const d = discord();
  const after = d.create('Old', 'Outside');
  const post = d.create('Chat', 'Withdraw this');
  d.posts.get(post)!.messages[0]!.attachments = [{ id: bob, filename: 'video.mov', size: 1, url: 'https://example.invalid' }];
  const options = { after, harness: 'codex' as const, actors: new Set([owner]), bot: false, limit: 1, seconds: 3 };
  let next = '';
  const result = await listenForum(await d.open(alice), options, async (_, prompt) => {
    expect(prompt).not.toContain('Withdraw');
    return 'Ready';
  }, async () => {
    expect(next).toBe('');
    d.send(post, owner, '!stop', { message_reference: { message_id: post } });
    next = d.send(post, owner, 'Ready?').id;
  });
  expect(result).not.toHaveProperty('unanswered');
  expect(result.receipts).toMatchObject([{ post, input: next }]);
});

const checkRestored: Respond = async (_, prompt) => {
  expect(prompt).toContain(long);
  return 'Aqua';
};

test('two queued follow-ups reuse verified bytes and a fresh listener checks Discord again', async () => {
  using d = chat();
  await d.ask(async () => long);
  d.send(d.post, owner, 'One');
  d.send(d.post, owner, 'Two');
  const fetch = globalThis.fetch;
  let reads = 0;
  globalThis.fetch = Object.assign(async (input: string | Request | URL, init?: RequestInit) => {
    reads++;
    return fetch(input, init);
  }, fetch);
  await forumCommand(await d.open(alice), [...listen, '--post', d.post, '--limit', '2', '--wait-seconds', '2'], checkRestored);
  expect(d.messages).toHaveLength(6);
  expect(reads).toBe(1);
  d.send(d.post, owner, 'Three');
  await d.ask(checkRestored);
  expect(reads).toBe(2);
});
