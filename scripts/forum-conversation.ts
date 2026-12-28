import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { ChannelType, Routes, type APIMessage, type APIThreadChannel, type REST } from 'discord.js';
import { ForumAgent } from '../src/forum-agent.js';
import { forumCommand } from '../src/forum-cli.js';
import { compareIds, replyTo } from '../src/forum-task.js';
import type { Harness } from '../src/forum-native.js';

export type Site = { rest: Pick<REST, 'get' | 'post'>; guild: string; forum: string; actor: string };
type Exchange = { input: string; answer: string; file?: string };
type Turn = { post: string; input: string; prior?: string; messages: string[]; expected: Exchange };
export type Trial =
  | { mode: 'relay'; worker: string; respond: (turn: Turn) => Promise<void> }
  | { mode: 'automatic'; worker: string; timeoutMs: number; settleMs: number; pollMs?: number;
      restart?: { harness: Harness; listen: (post: string, idle: boolean) => Promise<unknown> } };
const quiet = { parse: [], replied_user: false };

function prompts(): Exchange[] {
  const project = 'Firefly-' + randomBytes(4).toString('hex');
  const shade = 'aqua-' + randomBytes(4).toString('hex');
  return [
    { input: 'Hello! Can you remember the project name ' + project + '? Reply with just the name.', answer: project },
    { input: 'Can you name the preview using the project name and the color in my attachment? Reply with just PROJECT/COLOR.',
      answer: project + '/' + shade, file: shade },
    { input: 'Actually, change the color to white. What’s the preview called now? Reply in the same format.',
      answer: project + '/white' },
    { input: 'What was the original color before my correction? Just the color, please.', answer: shade },
  ];
}

function visible(message: APIMessage) {
  const lines = [message.content];
  function collect(components: readonly unknown[]) {
    for (const item of components) {
      const component = item as { content?: string; components?: unknown[] };
      if (component.content) lines.push(component.content);
      if (component.components) collect(component.components);
    }
  }
  collect(message.components ?? []);
  const text = lines.join('\n').split('\n').map(s => s.trim());
  const status = text.find(s => s.startsWith('-# ') && s.includes(' · '));
  if (status && !status.endsWith(' · Complete')) return undefined;
  return text.filter(s => s && !s.startsWith('-# ')).join('\n');
}

function checkReply(message: APIMessage, guild: string, post: string, input: string) {
  assert(message.author.bot && replyTo(message, { id: post, guild_id: guild }) === input,
    'The responder did not reply directly to the expected input');
}

export async function conversation(site: Site, trial: Trial, opened: (post: string) => void) {
  const { rest, guild, forum, actor } = site;
  if (trial.mode === 'automatic') assert.notEqual(actor, trial.worker, 'Automatic checks need a distinct responder');
  const cases = prompts();
  const name = 'Scripted chat check · ' + trial.mode + ' · ' + cases[0]!.answer;
  const created = await rest.post(Routes.threads(forum), { body: {
    name, message: { content: cases[0]!.input, allowed_mentions: quiet }
  } }) as APIThreadChannel;
  assert(created.type === ChannelType.PublicThread && created.guild_id === guild && created.parent_id === forum &&
    created.owner_id === actor && created.name === name, 'Unexpected forum post');
  const post = created.id;
  opened(post);
  const restart = trial.mode === 'automatic' ? trial.restart : undefined;
  const confirm = (input: string, reply: APIMessage, receipt: unknown) => {
    if (trial.mode === 'automatic') checkReply(reply, guild, post, input);
    if (restart) {assert.deepEqual(receipt, { me: trial.worker, harness: restart.harness,
      receipts: [{ post, input, reply: reply.id }] }, 'Worker receipt disagrees with the Discord transcript');}
  };
  const ids: string[] = [];
  const lines: string[] = [];
  const read = async () => {
    const messages = await rest.get(Routes.channelMessages(post), { query: new URLSearchParams({ limit: '100' }) }) as APIMessage[];
    assert(messages.every(m => m.channel_id === post && !m.webhook_id), 'Wrong post or webhook in transcript');
    const ordered = messages.toSorted((a, b) => compareIds(a.id, b.id));
    for (let i = 0; i < ids.length; i++) {
      const m = ordered[i];
      assert(m && m.id === ids[i] && m.author.id === (i % 2 ? trial.worker : actor) && visible(m) === lines[i],
        'A message was lost, reordered, changed, or attributed to the wrong participant');
      if (trial.mode === 'automatic' && i % 2) checkReply(m, guild, post, ids[i - 1]!);
    }
    return ordered.slice(ids.length);
  };
  for (const expected of cases) {
    const prior = ids.at(-1);
    const reference = prior && (trial.mode === 'relay' || expected.file);
    const input = prior ? (await rest.post(Routes.channelMessages(post), {
      body: { content: expected.input, allowed_mentions: quiet,
        message_reference: reference ? { message_id: prior, channel_id: post } : undefined },
      files: expected.file ? [{ name: 'color.txt', data: Buffer.from(expected.file) }] : undefined
    }) as APIMessage).id : post;
    ids.push(input);
    lines.push(expected.input);
    if (trial.mode === 'relay') await trial.respond({ post, input, prior, messages: [...lines], expected });
    const receipt = await restart?.listen(post, false);
    const end = Date.now() + (trial.mode === 'automatic' ? trial.timeoutMs : 0);
    let working: string | undefined;
    for (;;) {
      const replies = await read();
      assert(replies.length <= 1, 'Duplicate answers or extra progress messages');
      const reply = replies[0];
      if (reply) {
        assert(reply.author.bot && reply.author.id === trial.worker, 'Unexpected responder');
        assert(!working || working === reply.id, 'Progress was replaced with a different message');
        working = reply.id;
      }
      if (reply && visible(reply) === expected.answer) {
        confirm(input, reply, receipt);
        ids.push(reply.id);
        lines.push(expected.answer);
        break;
      }
      if (Date.now() >= end) {throw new Error('Turn ' + (ids.length + 1) / 2 +
        (reply ? ' did not produce the expected answer' : ' received no answer'));}
      if (trial.mode === 'automatic') await sleep(Math.min(trial.pollMs ?? 1500, Math.max(0, end - Date.now())));
    }
  }
  if (restart) {assert.deepEqual(await restart.listen(post, true),
    { me: trial.worker, harness: restart.harness, receipts: [] }, 'A fresh worker replayed a completed turn');}
  if (trial.mode === 'automatic') await sleep(trial.settleMs);
  assert.equal((await read()).length, 0, 'Unexpected late reply or feedback loop');
  return { mode: trial.mode, post, ids, turns: cases.length };
}

export function scriptedRelay(site: Site, dir: string, answer: (history: string) => Promise<string>): Trial {
  const fresh = () => ForumAgent.connect(site.rest, site.forum);
  return { mode: 'relay', worker: site.actor, async respond({ post, input, prior, messages, expected }) {
    const agent = await fresh();
    assert.equal(agent.me, site.actor);
    const view = await agent.inspect(post);
    assert.equal(view.state, 'discussion');
    assert(view.messages.length === messages.length && view.messages.every((m, i) => m.text === messages[i]),
      'Unexpected input in scripted conversation');
    const latest = view.messages.at(-1)!;
    assert(latest.id === input && latest.replyTo === prior);
    const delta = await agent.inspect(post, prior);
    assert.deepEqual(delta.messages.map(m => m.id), [input]);
    const history: string[] = [];
    for (const [index, m] of view.messages.entries()) {
      history.push((index % 2 ? 'Assistant' : 'User') + ' — ' + m.text);
      if (m.id === input && expected.file) {
        const attachment = m.files[0];
        assert(attachment && attachment.name === 'color.txt' && m.files.length === 1);
        const path = join(dir, 'color.txt');
        await forumCommand(await fresh(), ['file', post, input, attachment.id, '--output', path]);
        const color = await readFile(path, 'utf8');
        assert.equal(color, expected.file, 'Attachment changed in transit');
        history.push('color.txt — ' + color);
      }
    }
    const response = (await answer(history.join('\n'))).trim();
    assert(response === expected.answer, 'Harness answer did not match the scripted request');
    await forumCommand(await fresh(), ['post', post, response]);
  }};
}
