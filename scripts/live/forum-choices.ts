import assert from 'node:assert/strict';
import { Routes } from 'discord.js';
import { ForumAgent } from '../../src/forum-agent.js';
import { postReceipt, type Transport } from '../../src/forum-api.js';
import { forumCommand } from '../../src/forum-cli.js';
import { pickAnswer, readQuestion } from '../../src/forum-question.js';
import { discordId } from '../../src/forum-task.js';
import { archivedTrial } from './forum-transfer.js';

const title = 'Scripted preview choice check';
const brief = 'One bot is checking question and answer recovery. No action needed.';
const caption = 'Preview comparison for this fixture. Still image 24 KiB, animated GIF 2 MiB.';
const labels = ['First frame', 'Full GIF'];
const question = 'Which GIF preview should we use?';

export function checkChoice(view: Awaited<ReturnType<ForumAgent['inspect']>>, actor: string) {
  const [start, claim, example, hold, reply, done] = view.messages;
  assert(start && start.id === view.id && start.text === '!task <@' + actor + '>\n' + brief);
  assert(view.title === title && view.owner === actor && view.state === 'done' && view.messages.length === 6);
  assert(claim?.applied && example?.text === caption && hold?.applied && reply?.applied && done?.applied);
  assert(view.messages.every(m => m.author === actor && m.bot && !m.edited));
  assert.equal(reply.replyTo, hold.id);
  const [decision] = view.decisions ?? [];
  assert(view.decisions?.length === 1 && decision && 'sources' in decision);
  assert.deepEqual(decision.options, labels);
  assert.equal(decision.question, question);
  assert.equal(decision.id, hold.id);
  assert.equal(decision.pending, false);
  assert.deepEqual(decision.sources.map(s => s.id), [start.id, example.id]);
  assert.deepEqual(decision.answer, { id: reply.id, author: actor, creator: actor, text: labels[0] });
  return { post: start.id, question: hold.id, answer: reply.id, selected: decision.answer.text,
    sources: decision.sources, messages: view.messages.length };
}

export function limitedTrial(rest: Transport, forum: string, created: (post: string) => void, scope: { limit: number; losses: number[] }) {
  const allowed = new Set<string>([Routes.user('@me'), Routes.currentApplication(), Routes.channel(forum)]);
  let post = ''; let writes = 0;
  const lost = new Map<number, string>();
  const transport: Transport = {
    get(path, options) {
      assert(allowed.has(path), 'Unexpected read outside the pilot post');
      return rest.get(path, options);
    },
    async post(path, options) {
      assert.equal(path, post ? Routes.channelMessages(post) : Routes.threads(forum));
      assert(++writes <= scope.limit);
      const response = await rest.post(path, options);
      if (!post) {
        post = discordId(postReceipt.parse(response).id);
        created(post);
        allowed.add(Routes.channel(post));
        allowed.add(Routes.channelMessages(post));
        allowed.add(Routes.channelMessage(post, post));
      }
      if (scope.losses.includes(writes)) {
        lost.set(writes, postReceipt.parse(response).id);
        throw new Error('Scripted response loss after Discord accepted the message');
      }
      return response;
    }
  };
  return { transport, lost, get post() { return post; }, get writes() { return writes; } };
}

export async function choiceTrial(rest: Transport, forum: string, actor: string, created: (post: string) => void) {
  const trial = limitedTrial(rest, forum, created, { limit: 6, losses: [5] });
  const { transport } = trial;
  const builder = await ForumAgent.connect(transport, forum);
  assert.equal(builder.me, actor);
  await forumCommand(builder, ['create', title, brief, '--for', actor]);
  const { post } = trial;
  await forumCommand(builder, ['claim', post]);
  await forumCommand(builder, ['post', post, caption]);
  const source = (await builder.inspect(post)).messages.at(-1);
  assert(source?.text === caption);
  await forumCommand(builder, ['block', post, question, ...labels.flatMap(value => ['--option', value]), '--source', post, '--source', source.id]);
  const owner = await ForumAgent.connect(transport, forum);
  assert.equal(owner.me, actor);
  const pending = await owner.snapshot()(post);
  const choice = pickAnswer(readQuestion(pending), ['0']);
  await forumCommand(owner, ['clarify', post, pending.task.revision, choice]);
  const reader = await ForumAgent.connect(transport, forum);
  assert.equal(reader.me, actor);
  await assert.rejects(forumCommand(reader, ['clarify', post, pending.task.revision, 'Full GIF']), /task changed/);
  await forumCommand(reader, ['done', post, 'Scripted answer recovered.']);
  const result = checkChoice(await reader.inspect(post), actor);
  assert.equal(result.answer, trial.lost.get(5));
  return { ...result, lostResponse: true, conflictingAnswerDenied: true, unrelatedReads: 0, writes: trial.writes };
}

if (import.meta.main) {
  const post = discordId(process.argv[2]);
  const { agent, forum, production } = await archivedTrial(post, title);
  const result = checkChoice(await agent.inspect(post), agent.me);
  console.log(JSON.stringify({ checkedAt: new Date(), forum, archived: true, ...result, production }));
}
