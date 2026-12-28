import assert from 'node:assert/strict';
import { discord, forum as fixtureForum, guild, inboxBot, owner } from '../../test/fixtures/forum.js';
import { phone } from '../../test/fixtures/forum-phone.js';
import { ForumAgent } from '../../src/forum-agent.js';
import type { Transport } from '../../src/forum-api.js';
import { forumCommand } from '../../src/forum-cli.js';
import { discordId } from '../../src/forum-task.js';
import { limitedTrial } from './forum-choices.js';
import { archivedTrial } from './forum-transfer.js';

const title = 'Scripted task pause check';
const brief = 'One bot is checking task holds and decision recovery. No action needed.';
const reason = 'Wait for a build';
const question = 'Which preview?';
const answer = 'First frame';

function checkPause(view: Awaited<ReturnType<ForumAgent['inspect']>>, actor: string) {
  const [start, hold, resume, claim, block, assign, reply, reclaim, done] = view.messages;
  assert(start && start.id === view.id && start.text === '!task <@' + actor + '>\n' + brief);
  assert(view.title === title && view.owner === actor && view.state === 'done' && view.messages.length === 9);
  assert(view.messages.every(m => m.author === actor && m.bot && !m.edited && m.applied));
  assert(hold?.text === '!hold ' + reason && resume?.text === '!resume' && resume.replyTo === hold.id);
  assert(claim?.text === '!claim' && block?.text === '!block ' + question && assign?.text === '!assign <@' + actor + '>');
  assert(reply?.text === '!clarify ' + answer && reply.replyTo === block.id);
  assert(reclaim?.text === '!claim' && done?.text === '!done Verified the resumed task.');
  assert(!view.hold && !view.questionId);
  const [decision] = view.decisions ?? [];
  assert(view.decisions?.length === 1 && decision && 'answer' in decision && !decision.pending && decision.id === block.id);
  assert.deepEqual(decision.answer, { id: reply.id, author: actor, creator: actor, text: answer });
  return { post: start.id, hold: hold.id, resume: resume.id, question: block.id, reassigned: assign.id,
    answer: reply.id, selected: answer, completed: done.id, messages: view.messages.length };
}

export async function pauseTrial(rest: Transport, forum: string, actor: string, created: (post: string) => void) {
  const trial = limitedTrial(rest, forum, created, { limit: 9, losses: [3, 7] });
  const connect = async () => {
    const agent = await ForumAgent.connect(trial.transport, forum);
    assert.equal(agent.me, actor);
    return agent;
  };
  const creator = await connect();
  await forumCommand(creator, ['create', title, brief, '--for', actor]);
  const { post } = trial;
  await forumCommand(creator, ['hold', post, reason, '--version', post]);
  const worker = await connect();
  const held = await worker.inspect(post);
  assert(held.state === 'blocked' && held.hold?.reason === reason && !held.decisions);
  await assert.rejects(forumCommand(worker, ['claim', post]), /unavailable/);
  await assert.rejects(forumCommand(worker, ['resume', post]), /hold/);
  await forumCommand(worker, ['resume', post, held.hold.id]);
  await forumCommand(worker, ['claim', post]);
  await forumCommand(worker, ['block', post, question]);
  const blocked = await creator.inspect(post);
  assert(blocked.questionId && blocked.holder === actor);
  await forumCommand(creator, ['assign', post, actor, '--version', blocked.questionId]);
  const pending = await worker.inspect(post);
  assert(pending.questionId === blocked.questionId && pending.state === 'blocked' && !pending.holder);
  await assert.rejects(forumCommand(worker, ['claim', post]), /unavailable/);
  await forumCommand(creator, ['clarify', post, blocked.questionId, answer]);
  const reader = await connect();
  await assert.rejects(forumCommand(reader, ['clarify', post, blocked.questionId, 'Full GIF']), /task changed/);
  await forumCommand(reader, ['claim', post]);
  await forumCommand(reader, ['done', post, 'Verified the resumed task.']);
  const result = checkPause(await reader.inspect(post), actor);
  assert.equal(result.resume, trial.lost.get(3));
  assert.equal(result.answer, trial.lost.get(7));
  return { ...result, lostResponses: trial.lost.size, preventedPickups: 2, conflictingAnswerDenied: true, unrelatedReads: 0, writes: trial.writes };
}

async function replayInbox({ agent, thread, messages }: Awaited<ReturnType<typeof archivedTrial>>, trial: ReturnType<typeof checkPause>) {
  assert(thread.thread_metadata?.archived && messages.length === trial.messages);
  const d = discord();
  const member = new Set([trial.post, trial.hold, trial.resume, trial.reassigned, trial.answer]);
  d.posts.set(trial.post, {
    thread: { ...thread, thread_metadata:thread.thread_metadata, owner_id:owner, parent_id:fixtureForum, guild_id:guild },
    messages: messages.map(m => ({
      ...m, author:member.has(m.id) ? { ...m.author, id:owner, bot:false } : m.author,
      message_reference:m.message_reference && { ...m.message_reference, guild_id:guild }
    }))
  });
  await using ui = phone(d, { bot:inboxBot });
  const list = await ui.interact();
  assert(list.content.includes('0 waiting') && d.reads.size === 0);
  const history = await ui.interact(list.press('Answered'));
  const targets = history.buttons.flatMap(b => b.url ? [b.url] : []);
  assert.deepEqual(targets, [trial.question, trial.answer].map(id => 'https://discord.com/channels/' + guild + '/' + trial.post + '/' + id));
  assert(history.content.includes(trial.selected) && history.content.includes('Archived'));
  assert.deepEqual(d.reads, new Set([trial.post]));
  const prompt = await ui.interact(list.press('Find answer'));
  assert(prompt.modal);
  const found = await ui.interact(prompt.modal, owner, true, 'Preview');
  assert.deepEqual(found.buttons.flatMap(b => b.url ? [b.url] : []), targets);
  const args = ['decisions', answer, '--archived', '--post', trial.post, '--from', agent.me, '--by', agent.me];
  const result = await forumCommand(agent, args);
  const base = 'https://discord.com/channels/' + agent.guild + '/' + trial.post + '/';
  assert.deepEqual(result, { unavailable: [], nextBefore: null, items: [{
    post: trial.post, title, archived: true, id: trial.answer, question: trial.question, asker: agent.me, text: question,
    pending: false, answer: { id: trial.answer, author: agent.me, creator: agent.me, text: answer },
    questionUrl: base + trial.question, answerUrl: base + trial.answer
  }] });
  return { phone:'simulated', creator:'scripted member', targetsMatched:true, selected:trial.selected, search:'live post and scripted phone' };
}

if (import.meta.main) {
  const post = discordId(process.argv[2]);
  const archive = await archivedTrial(post, title);
  const { agent, forum, production } = archive;
  const result = checkPause(await agent.inspect(post), agent.me);
  const inbox = process.argv.includes('--inbox') ? await replayInbox(archive, result) : undefined;
  console.log(JSON.stringify({ checkedAt: new Date(), forum, archived: true, ...result, production, inbox }));
}
