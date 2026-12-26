import assert from 'node:assert/strict';
import { randomInt } from 'node:crypto';
import { forumCommand } from '../../src/forum-cli.js';
import { alice, owner, other } from '../../test/fixtures/forum.js';
import { pictureChat, swatch } from '../../test/fixtures/forum-images.js';

async function run(harness: string) {
  using d = pictureChat();
  const post = d.create('Palette', 'Which two colors are shown in order? Reply with only the two color names separated by a space.');
  const neighbor = d.create('Unrelated', 'Private', other);
  const messages = d.posts.get(post)!.messages;
  const colors = ['red', 'blue', 'yellow', 'green', 'black', 'white'];
  const pick = () => colors.splice(randomInt(colors.length), 1)[0]!;
  const first = pick(); const second = pick(); const third = pick();
  messages[0]!.attachments = [d.attachment(post, '1.png', await swatch(first)), d.attachment(post, '2.png', await swatch(second))];
  const args = ['listen', harness, '--images', '--from', owner, '--post', post, '--limit', '1'];
  const answer = async (input: string, expected: string) => {
    const result = await forumCommand(await d.open(alice), args);
    const reply = messages.at(-1)!;
    assert.deepEqual(result, { me: alice, harness, receipts: [{ post, input, reply: reply.id }] });
    assert.equal(reply.message_reference?.message_id, input);
    assert.equal(reply.content.toLowerCase().replace(/[^a-z]+/g, ' ').trim(), expected);
  };
  await answer(post, first + ' ' + second);
  const follow = d.send(post, owner, 'Replace the first swatch with this one. Reply with only the updated two color names in order separated by a space.',
    { attachments: [d.attachment(post, '3.png', await swatch(third))] });
  await answer(follow.id, third + ' ' + second);
  assert.deepEqual(await forumCommand(await d.open(alice), args), { me: alice, harness, receipts: [] });
  assert.equal(messages.length, 4);
  assert.equal(d.requests.length, 5);
  assert.deepEqual(d.reads, new Set([post]));
  assert.equal(d.posts.get(neighbor)!.messages.length, 1);
  console.log(JSON.stringify({ harness, discord: 'simulated', colors: [first, second, third], replies: 2,
    downloads: d.requests.length, duplicates: 0, unrelatedReads: 0 }));
}

for (const harness of ['codex', 'claude']) await run(harness);
