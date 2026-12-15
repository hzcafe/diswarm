import assert from 'node:assert/strict';
import { Routes } from 'discord.js';
import { ForumAgent } from '../../src/forum-agent.js';
import type { Transport } from '../../src/forum-api.js';
import { forumCommand } from '../../src/forum-cli.js';
import { discussion } from '../../src/forum-text.js';
import { discordId } from '../../src/forum-task.js';
import { limitedTrial } from './forum-choices.js';
import { archivedTrial } from './forum-transfer.js';

const title = 'Scripted chat conversion check';
const brief = 'One bot is checking recovery of a forum request. No action needed.';
const note = 'This earlier discussion stays outside the task brief.';
const completion = 'Verified the original request.';

async function checkAdoption(agent: ForumAgent, post: string) {
  const view = await agent.snapshot()(post);
  const { task, messages, thread } = view;
  const [root, aside, adoption, claim, done] = messages;
  assert(thread.name === title && thread.owner_id === agent.me && thread.id === post);
  assert.equal(messages.length, 5);
  assert(messages.every(m => m.author.id === agent.me && m.author.bot && !m.webhook_id && !m.edited_timestamp));
  assert(root && root.id === post && root.content === brief && aside?.content === note);
  assert(adoption && task.adoption?.message === adoption.id && adoption.message_reference?.message_id === post);
  assert.equal(adoption.content, '!task <@' + agent.me + '>\n-# Starter SHA-256 `' + task.adoption.version + '`');
  assert(claim?.content === '!claim' && claim.message_reference?.message_id === adoption.id);
  assert(done?.content === '!done ' + completion && done.message_reference?.message_id === claim.id);
  assert.equal(task.state, 'done');
  assert.deepEqual(discussion(view).map(m => m.id), [post, adoption.id]);
  return { post, excluded: aside.id, adoption: adoption.id, starterVersion: task.adoption.version,
    claim: claim.id, completed: done.id, messages: messages.length };
}

export async function adoptTrial(rest: Transport, forum: string, actor: string, created: (post: string) => void) {
  const trial = limitedTrial(rest, forum, created, { limit: 5, losses: [3] });
  const creator = await ForumAgent.connect(trial.transport, forum);
  assert.equal(creator.me, actor);
  await trial.transport.post(Routes.threads(forum), {
    body: { name: title, message: { content: brief, allowed_mentions: { parse: [] } } }
  });
  const { post } = trial;
  await forumCommand(creator, ['post', post, note]);
  const preview = await creator.inspect(post);
  assert(preview.state === 'discussion' && preview.starterVersion);
  const args = ['adopt', post, '--for', actor, '--version'];
  await assert.rejects(forumCommand(creator, [...args, '0'.repeat(64)]), /starter/);
  args.push(preview.starterVersion);
  await forumCommand(creator, args);
  const worker = await ForumAgent.connect(trial.transport, forum);
  assert.equal(worker.me, actor);
  await forumCommand(worker, ['claim', post]);
  await forumCommand(worker, args);
  assert.equal(trial.writes, 4);
  await forumCommand(worker, ['done', post, completion]);
  const result = await checkAdoption(worker, post);
  assert.equal(result.adoption, trial.lost.get(3));
  assert.equal(result.starterVersion, preview.starterVersion);
  return { ...result, writes: trial.writes, staleDenied: true, lostResponse: true, replayWrites: 0, unrelatedReads: 0 };
}

if (import.meta.main) {
  const post = discordId(process.argv[2]);
  const { agent, forum, production } = await archivedTrial(post, title);
  console.log(JSON.stringify({ checkedAt: new Date(), forum, archived: true, ...await checkAdoption(agent, post), production }));
}
