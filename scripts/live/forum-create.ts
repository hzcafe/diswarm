import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Routes } from 'discord.js';
import { ForumAgent } from '../../src/forum-agent.js';
import { forumThreads, type Transport } from '../../src/forum-api.js';
import { taskBrief } from '../../src/forum-brief.js';
import { starterLine } from '../../src/forum-graph.js';
import { forumCommand } from '../../src/forum-cli.js';
import { discordId } from '../../src/forum-task.js';
import { limitedTrial } from './forum-choices.js';
import { archivedTrial } from './forum-transfer.js';

const title = 'Scripted task creation check';
const brief = 'Testing recovery after two lost responses. No action needed.';
const completion = 'Recovered the same task.';
type Trial = ReturnType<typeof limitedTrial>;

// The pilot bot also owns linked sessions. Give the creator only its test entry from the real directory.
function scoped(rest: Transport, trial: Trial, site: { forum: string; guild: string }): Transport {
  return {
    post: trial.transport.post,
    async get(path, options) {
      const archive = path === Routes.channelThreads(site.forum, 'public');
      if (!archive && path !== Routes.guildActiveThreads(site.guild)) return trial.transport.get(path, options);
      const threads = [];
      for await (const thread of forumThreads(rest, site, archive))
        {if (thread.id === trial.post && !!thread.thread_metadata?.archived === archive) threads.push(thread);}
      return { threads, has_more: false };
    }
  };
}

async function check(agent: ForumAgent, post: string) {
  const view = await agent.snapshot()(post);
  const { thread, messages, task, accepted } = view;
  const [start, open, claim, done] = messages;
  assert(thread.name === title && thread.owner_id === agent.me && messages.length === 4);
  assert(messages.every(m => m.author.id === agent.me && m.author.bot && !m.edited_timestamp && !m.webhook_id));
  assert(start && start.id === post && start.content.startsWith('-# Task request · ') && start.content.endsWith('\n' + brief));
  assert(open && open.id === task.adoption?.message && open.message_reference?.message_id === post);
  assert.equal(open.content, '!task <@' + agent.me + '>' + starterLine(task.adoption.version));
  assert(claim?.content === '!claim' && claim.message_reference?.message_id === open.id);
  assert(done?.content === '!done ' + completion && done.message_reference?.message_id === claim.id);
  assert.equal(task.state, 'done');
  assert.deepEqual([...accepted], [open.id, claim.id, done.id]);
  assert.equal((await taskBrief(view)).history[0]?.text, brief);
  return { post, activation: open.id, starterVersion: task.adoption.version, claim: claim.id, completed: done.id, messages: messages.length };
}

export async function createTrial(rest: Transport, forum: string, actor: string, created: (post: string) => void) {
  const trial = limitedTrial(rest, forum, created, { limit: 4, losses: [1, 2] });
  const site = await ForumAgent.connect(trial.transport, forum);
  assert.equal(site.me, actor);
  const connect = () => ForumAgent.connect(scoped(rest, trial, site), forum);
  const key = randomUUID();
  const args = ['create', title, brief, '--request', key, '--for', actor];
  await forumCommand(await connect(), args);
  const { post } = trial;
  const first = await site.inspect(post);
  assert(first.state === 'ready' && first.messages.length === 2 && first.assignee === actor);
  assert(!first.messages[0]?.text.includes(key));
  assert.equal(trial.lost.get(1), post);
  assert.equal(trial.lost.get(2), first.revision);
  await forumCommand(site, ['claim', post]);
  await forumCommand(await connect(), args);
  await assert.rejects(forumCommand(await connect(), args.map(value => value === brief ? 'Different' : value)), /Conflicting/);
  assert.equal(trial.writes, 3);
  await forumCommand(site, ['done', post, completion]);
  await forumCommand(await connect(), args);
  return { ...await check(site, post), writes: trial.writes, lostResponses: trial.lost.size, replayWrites: 0,
    conflictDenied: true, unrelatedMessageReads: 0, directory: 'restricted to fixture post' };
}

if (import.meta.main) {
  const post = discordId(process.argv[2]);
  const { agent, forum, production } = await archivedTrial(post, title);
  console.log(JSON.stringify({ checkedAt: new Date(), forum, archived: true, ...await check(agent, post), production }));
}
