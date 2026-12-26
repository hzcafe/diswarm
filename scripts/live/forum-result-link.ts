import assert from 'node:assert/strict';
import { Routes } from 'discord.js';
import { ForumAgent } from '../../src/forum-agent.js';
import { postReceipt, type Transport } from '../../src/forum-api.js';
import { forumCommand } from '../../src/forum-cli.js';
import { discordId } from '../../src/forum-task.js';
import { archivedTrial } from './forum-transfer.js';
import { checkChoice } from './forum-choices.js';

const title = 'Scripted prerequisite result check';
const editTitle = 'Scripted prerequisite edit check';
const brief = 'Checking a completed preview decision across worker restarts. No action needed.';
const completed = 'Verified the archived prerequisite result.';
type Trial = { actor: string; forum: string; source: string; edit?: boolean; created: (post: string) => void };

async function checkLink(agent: ForumAgent, source: string, post: string, done: boolean) {
  const prior = await agent.inspect(source);
  checkChoice(prior, agent.me);
  assert(prior.archived && prior.result === 'Scripted answer recovered.');
  const child = await agent.inspect(post);
  const expected = { task: source, owner: agent.me, author: agent.me, message: prior.revision, result: prior.result };
  const edited = child.title === editTitle;
  assert(edited || child.title === title);
  assert.equal(child.owner, agent.me);
  assert.deepEqual(child.needs, [source]);
  assert.deepEqual(child.prerequisiteResults, [expected]);
  assert.equal(child.state, done ? 'done' : 'ready');
  assert.deepEqual(child.messages.map(m => m.text), [
    '!task <@' + agent.me + '> after <#' + source + '>\n' + brief,
    ...edited ? ['!needs none', '!needs <#' + source + '>'] : [],
    ...done ? ['!claim', '!done ' + completed] : []
  ]);
  assert(child.messages.every(m => m.applied && m.author === agent.me && m.bot));
  for (const [index, message] of child.messages.entries())
    {if (index) assert.equal(message.replyTo, child.messages[index - 1]?.id);}
  return { post, source, ...edited && { cleared: child.messages[1]?.id, restored: child.messages[2]?.id }, completion: child.revision, sourceMessage: prior.revision, messages: child.messages.length };
}

async function revise(agent: ForumAgent, post: string, source: string, limited: Transport) {
  await forumCommand(agent, ['needs', post, '--none', '--version', post]);
  const cleared = await agent.inspect(post);
  assert.deepEqual(cleared.needs, []);
  assert(!cleared.prerequisiteResults && cleared.state === 'ready');
  const args = ['needs', post, '--needs', source, '--version', cleared.revision];
  const first = await forumCommand(agent, args);
  const restarted = await ForumAgent.connect(limited, agent.forum);
  assert.deepEqual(await forumCommand(restarted, args), first);
}

export async function linkTrial(rest: Transport, { actor, forum, source, created, edit }: Trial) {
  const allowed = new Set<string>([Routes.user('@me'), Routes.currentApplication(), Routes.channel(forum),
    Routes.channel(source), Routes.channelMessages(source)]);
  const total = edit ? 5 : 3;
  let post = ''; let lost = ''; let restore = ''; let writes = 0;
  const limited: Transport = {
    get(path, options) {
      assert(allowed.has(path), 'Read outside the two pilot posts');
      return rest.get(path, options);
    },
    async post(path, options) {
      assert.equal(path, post ? Routes.channelMessages(post) : Routes.threads(forum));
      assert(++writes <= total);
      const response = await rest.post(path, options);
      const id = discordId(postReceipt.parse(response).id);
      if (!post) {
        post = id;
        created(id);
        allowed.add(Routes.channel(id));
        allowed.add(Routes.channelMessages(id));
      } else if (edit && writes === 3) {
        restore = id;
        throw new Error('Scripted edit response loss');
      } else if (writes === total) {
        lost = id;
        throw new Error('Scripted completion response loss');
      }
      return response;
    }
  };
  const creator = await ForumAgent.connect(limited, forum);
  assert.equal(creator.me, actor);
  const prior = await creator.inspect(source);
  checkChoice(prior, actor);
  assert(prior.archived && prior.result === 'Scripted answer recovered.');
  await forumCommand(creator, ['create', edit ? editTitle : title, brief, '--for', actor, '--needs', source]);
  if (edit) await revise(creator, post, source, limited);
  const worker = await ForumAgent.connect(limited, forum);
  await checkLink(worker, source, post, false);
  await forumCommand(worker, ['claim', post]);
  await forumCommand(worker, ['done', post, completed]);
  const reader = await ForumAgent.connect(limited, forum);
  const result = await checkLink(reader, source, post, true);
  assert.equal(result.completion, lost);
  if (edit) assert.equal(result.restored, restore);
  return { ...result, writes, ...edit && { editResponseLost: true, retryMatched: true }, lostResponse: true, unrelatedReads: 0 };
}

if (import.meta.main) {
  const post = discordId(process.argv[2]);
  const source = discordId(process.argv[3]);
  const { agent, forum, production } = await archivedTrial(post, process.argv[4] === '--edit' ? editTitle : title);
  const result = await checkLink(agent, source, post, true);
  console.log(JSON.stringify({ checkedAt: new Date(), forum, archived: true, ...result, production }));
}
