import assert from 'node:assert/strict';
import { Routes } from 'discord.js';
import { ForumAgent } from '../../src/forum-agent.js';
import { postReceipt, type Transport } from '../../src/forum-api.js';
import { forumCommand } from '../../src/forum-cli.js';
import { discordId } from '../../src/forum-task.js';
import { archivedTrial } from './forum-transfer.js';
import { checkChoice } from './forum-choices.js';

const title = 'Scripted prerequisite result check';
const brief = 'Checking a completed preview decision across worker restarts. No action needed.';
const completed = 'Verified the archived prerequisite result.';
type Trial = { actor: string; forum: string; source: string; created: (post: string) => void };

async function checkLink(agent: ForumAgent, source: string, post: string, done: boolean) {
  const prior = await agent.inspect(source);
  checkChoice(prior, agent.me);
  assert(prior.archived && prior.result === 'Scripted answer recovered.');
  const child = await agent.inspect(post);
  const expected = { task: source, owner: agent.me, author: agent.me, message: prior.revision, result: prior.result };
  assert.equal(child.title, title);
  assert.equal(child.owner, agent.me);
  assert.deepEqual(child.needs, [source]);
  assert.deepEqual(child.prerequisiteResults, [expected]);
  assert.equal(child.state, done ? 'done' : 'ready');
  assert.deepEqual(child.messages.map(m => m.text), [
    '!task <@' + agent.me + '> after <#' + source + '>\n' + brief,
    ...done ? ['!claim', '!done ' + completed] : []
  ]);
  assert(child.messages.every(m => m.applied && m.author === agent.me && m.bot));
  return { post, source, completion: child.revision, sourceMessage: prior.revision, messages: child.messages.length };
}

export async function linkTrial(rest: Transport, { actor, forum, source, created }: Trial) {
  const allowed = new Set<string>([Routes.user('@me'), Routes.currentApplication(), Routes.channel(forum),
    Routes.channel(source), Routes.channelMessages(source)]);
  let post = '', lost = '', writes = 0;
  const limited: Transport = {
    get(path, options) {
      assert(allowed.has(path), 'Read outside the two pilot posts');
      return rest.get(path, options);
    },
    async post(path, options) {
      assert.equal(path, post ? Routes.channelMessages(post) : Routes.threads(forum));
      assert(++writes <= 3);
      const response = await rest.post(path, options);
      const id = discordId(postReceipt.parse(response).id);
      if (!post) {
        post = id;
        created(id);
        allowed.add(Routes.channel(id));
        allowed.add(Routes.channelMessages(id));
      } else if (writes === 3) {
        lost = id;
        throw Error('Scripted completion response loss');
      }
      return response;
    }
  };
  const creator = await ForumAgent.connect(limited, forum);
  assert.equal(creator.me, actor);
  const prior = await creator.inspect(source);
  checkChoice(prior, actor);
  assert(prior.archived && prior.result === 'Scripted answer recovered.');
  await forumCommand(creator, ['create', title, brief, '--for', actor, '--needs', source]);
  const worker = await ForumAgent.connect(limited, forum);
  await checkLink(worker, source, post, false);
  await forumCommand(worker, ['claim', post]);
  await forumCommand(worker, ['done', post, completed]);
  const reader = await ForumAgent.connect(limited, forum);
  const result = await checkLink(reader, source, post, true);
  assert.equal(result.completion, lost);
  return { ...result, writes, lostResponse: true, unrelatedReads: 0 };
}

if (import.meta.main) {
  const post = discordId(process.argv[2]);
  const source = discordId(process.argv[3]);
  const { agent, forum, production } = await archivedTrial(post, title);
  const result = await checkLink(agent, source, post, true);
  console.log(JSON.stringify({ checkedAt: new Date(), forum, archived: true, ...result, production }));
}
