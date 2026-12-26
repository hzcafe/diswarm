import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { ApplicationFlags, ChannelType, Routes } from 'discord.js';
import { sha256Json } from '../src/digest.js';
import { answer } from '../src/forum-answer.js';
import { ForumAgent } from '../src/forum-agent.js';
import { messageSchema, type Transport } from '../src/forum-api.js';
import { forumCommand } from '../src/forum-cli.js';

const guild = '100000000000000001'; const forum = '100000000000000002'; const bot = '100000000000000003'; const owner = '100000000000000004';
const post = '200000000000000000'; const content = 'The preview is ready.';
const body = { content, allowed_mentions: { parse: [], replied_user: false } };
const mode = Bun.argv[3] ?? 'post';
assert(mode === 'post' || mode === 'answer', 'Choose post or answer');
const delayMs = Number(Bun.argv[2] ?? 5);
assert(Number.isSafeInteger(delayMs) && delayMs >= 0 && delayMs <= 100, 'Use bun scripts/bench-reply.ts [0–100 ms per simulated request] [post|answer]');

const snowflake = (i: number) => String(BigInt(post) + (BigInt(i) << 22n));

function fixture(replies: number) {
  const messages = Array.from({ length: replies + 1 }, (_, i) => ({
    id: snowflake(i), channel_id: post, author: { id: owner }, attachments: [],
    content: i === 0 ? 'Preview' : 'Feedback ' + i
  }));
  const input = snowflake(replies);
  const reference = { channel_id: post, message_id: input, fail_if_not_exists: true };
  const expected = mode === 'answer' ? { ...body, message_reference: reference,
    enforce_nonce: true, nonce: sha256Json(['answer', post, input, bot]).slice(0, 24) } : body;
  const receipt = { id: snowflake(messages.length), message_reference: mode === 'answer' ? reference : undefined, channel_id: post, author: { id: bot, bot: true }, attachments: [], content };
  const positions = new Map(messages.map((m, i) => [m.id, i]));
  const stats = { requests: 0, messagesRead: 0, writes: 0 };
  async function request() {
    stats.requests++;
    if (delayMs) await sleep(delayMs);
  }
  const rest: Transport = {
    async get(route, options) {
      await request();
      if (route === Routes.channel(forum)) return { id: forum, guild_id: guild, type: ChannelType.GuildForum };
      if (route === Routes.user('@me')) return { id: bot, bot: true };
      if (route === Routes.currentApplication()) return { id: bot, flags: ApplicationFlags.GatewayMessageContentLimited };
      if (route === Routes.channel(post)) {return {
        id: post, name: 'Preview', type: ChannelType.PublicThread, guild_id: guild, parent_id: forum, owner_id: owner,
        last_message_id: messages.at(-1)!.id, message_count: replies
      };}
      if (route === Routes.channelMessage(post, post)) {
        stats.messagesRead++;
        return messages[0];
      }
      assert.equal(route, Routes.channelMessages(post));
      const before = options?.query?.get('before');
      const end = before ? positions.get(before) : messages.length;
      assert(end !== undefined);
      const page = messages.slice(Math.max(0, end - 100), end).toReversed();
      stats.messagesRead += page.length;
      return page;
    },
    async post(route, options) {
      await request();
      assert.equal(route, Routes.channelMessages(post));
      assert.deepEqual(options?.body, expected);
      assert(!options.files);
      stats.writes++;
      return receipt;
    }
  };
  return { rest, stats, receipt, input };
}

async function run(replies: number, replay: boolean) {
  const { rest, stats, receipt, input } = fixture(replies);
  const start = performance.now();
  const agent = await ForumAgent.connect(rest, forum);
  if (replay && mode === 'answer') {
    const read = async () => (await agent.discussion(post)).messages;
    const sent = await answer(rest, read, { post, guild, input, me: bot, body });
    assert.equal(sent.id, receipt.id);
  } else if (replay) {
    await agent.snapshot()(post);
    const sent = messageSchema.parse(await rest.post(Routes.channelMessages(post), { body }));
    assert.equal(sent.id, receipt.id);
  } else {
    const args = mode === 'answer' ? [mode, post, input, content] : [mode, post, content];
    const sent = await forumCommand(agent, args);
    assert(sent && typeof sent === 'object' && 'id' in sent && sent.id === receipt.id);
  }
  const ms = performance.now() - start;
  assert.equal(stats.writes, 1);
  return { ...stats, ms };
}

async function compare(replies: number) {
  type Sample = Awaited<ReturnType<typeof run>>;
  const before: Sample[] = []; const after: Sample[] = [];
  for (let i = 0; i < 7; i++) {
    if (i % 2 === 0) before.push(await run(replies, true));
    after.push(await run(replies, false));
    if (i % 2 !== 0) before.push(await run(replies, true));
  }
  const median = (samples: Sample[]) => samples.toSorted((a, b) => a.ms - b.ms)[3]!;
  const replay = median(before); const command = median(after);
  console.log(JSON.stringify({ mode, replies, delayMs, replay, command, speedup: replay.ms / command.ms }));
}

await run(100, true);
await run(100, false);
for (const count of [0, 500, 1000, 3000, 5000]) await compare(count);
