import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Harness } from '../../src/forum-native.js';
import { temporaryDirectory } from '../../src/temporary-directory.js';
import { alice, bob, discord, forum, guild, other, owner } from '../../test/fixtures/forum.js';
import { verifyWorker, workerProcess } from './forum-cutover.js';

const d = discord(1024n);
const tag = { name: 'Diswarm chat', id: '700000000000000001' };
d.tags.push(tag);
const post = d.create('From my phone', 'Team discussion');
const topic = d.posts.get(post)!;
topic.thread.applied_tags = [tag.id];
const quote = (message_id: string) => ({ message_reference: { message_id } });

async function worker(dir: string, bot: string, harness: Harness) {
  const file = join(dir, 'token');
  await writeFile(file, 'fixture-worker', { mode: 0o600 });
  const run = workerProcess(dir, { forum, bot, file, preload: join(import.meta.dir, '../../test/fixtures/forum-restart.ts') });
  const remote = join(dir, 'discord.json');
  const replyOffset = bot === alice ? 1 : 2;
  const snapshot = (scope: string) => writeFile(remote, JSON.stringify({ ...topic, tags: d.tags, bot, scope, replyOffset, confirm: true }));
  await snapshot('identity');
  await verifyWorker({ actor: owner, guild, forum }, bot, run);
  return async (input?: string) => {
    await snapshot('post');
    const result = await run(['listen', harness, '--mentioned', '--post', post, '--from', owner, '--from', other, '--limit', '1']);
    const { messages } = await Bun.file(remote).json() as typeof topic;
    assert.deepEqual(messages.slice(0, topic.messages.length), JSON.parse(JSON.stringify(topic.messages)));
    assert.equal(messages.length, topic.messages.length + Number(!!input));
    const reply = messages.at(-1)!;
    const receipts = input ? [{ post, input, reply: reply.id }] : [];
    assert.deepEqual(result, { me: bot, harness, receipts });
    if (input) {
      assert.equal(reply.author.id, bot);
      assert.equal(reply.message_reference?.message_id, input);
    }
    return reply;
  };
}

async function exercise() {
  await using left = await temporaryDirectory(join(tmpdir(), 'forum-codex-'));
  await using right = await temporaryDirectory(join(tmpdir(), 'forum-claude-'));
  const codex = await worker(left.path, alice, 'codex');
  const claude = await worker(right.path, bob, 'claude');
  const round = async (leftInput: string, rightInput: string) => {
    const answers = await Promise.all([codex(leftInput), claude(rightInput)]);
    assert(BigInt(answers[0].id) < BigInt(answers[1].id));
    topic.messages.push(...answers);
    topic.thread.last_message_id = answers[1].id;
    return answers;
  };
  const a = randomBytes(4).toString('hex'); const b = randomBytes(4).toString('hex'); const c = randomBytes(4).toString('hex');
  const first = d.send(post, owner, '<@' + alice + '> Choose either ' + a + ' or ' + b + '. Reply only with the selected code.');
  const second = d.send(post, other, '<@' + bob + '> Respond only with this code: ' + c);
  const again = 'What was your previous answer? Repeat just that exact code.';
  const queued = d.send(post, other, again, quote(first.id));
  const [choice, color] = await round(first.id, second.id);
  assert([a, b].includes(choice.content));
  assert.equal(color.content, c);
  const follow = d.send(post, owner, again, quote(color.id));
  const [remembered, echoed] = await round(queued.id, follow.id);
  assert.equal(remembered.content, choice.content);
  assert.equal(echoed.content, c);
  await Promise.all([codex(), claude()]);
  console.log(JSON.stringify({ discord: 'simulated', harnesses: ['codex', 'claude'], tagged: true, members: 2,
    messages: topic.messages.length, answers: 4, concurrentRounds: 2, queued: true, replayWrites: 0 }));
}

await exercise();
