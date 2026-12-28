import assert from 'node:assert/strict';
import { join } from 'node:path';
import { sha256Hex } from '../../src/digest.js';
import { ForumAgent } from '../../src/forum-agent.js';
import type { Transport } from '../../src/forum-api.js';
import { taskBrief } from '../../src/forum-brief.js';
import { forumCommand } from '../../src/forum-cli.js';
import { discordId } from '../../src/forum-task.js';
import { temporaryDirectory } from '../../src/temporary-directory.js';
import { limitedTrial } from './forum-choices.js';
import { archivedTrial } from './forum-transfer.js';

const title = 'Scripted shared notes check';
const text = 'Testing public Markdown history on this task. No action needed.';
const first = '# Fixture plan\n- Verify the attachment\n';
const second = '# Fixture plan\n- Verified the attachment ✓\n- Read back both revisions\n';

async function check(agent: ForumAgent, post: string) {
  const view = await agent.snapshot()(post);
  const [starter, claim, initial, final, done] = view.messages;
  assert.equal(view.messages.length, 5);
  assert.equal(view.task.state, 'done');
  assert(starter?.content === '!task <@' + agent.me + '>\n' + text && claim && initial && final && done);
  assert.deepEqual([...view.accepted], [starter.id, claim.id, done.id]);
  assert.deepEqual((await taskBrief(view)).history.map(m => m.id), [post]);
  assert.equal(initial.message_reference?.message_id, post);
  assert.equal(final.message_reference?.message_id, initial.id);
  assert.equal(done.message_reference?.message_id, claim.id);
  const revisions = [];
  for (const [message, body] of [[initial, first], [final, second]] as const) {
    const [file] = message.attachments;
    assert(file && file.size === Buffer.byteLength(body));
    const version = message.id; const digest = sha256Hex(body);
    const note = await forumCommand(agent, ['notes', post, '--version', version]);
    assert.deepEqual(note, { version, author: agent.me, base: version === initial.id ? '0' : initial.id, digest, body, bytes: file.size });
    revisions.push({ version, attachment: file.id, digest, bytes: file.size });
  }
  const current = await forumCommand(agent, ['notes', post]);
  assert.deepEqual(current, await forumCommand(agent, ['notes', post, '--version', final.id]));
  assert.equal((await agent.inspect(post)).notesVersion, final.id);
  return { post, revisions, taskControls: 3, messages: view.messages.length };
}

export async function notesTrial(rest: Transport, forum: string, actor: string, created: (post: string) => void) {
  const trial = limitedTrial(rest, forum, created, { limit: 5, losses: [3, 4] });
  const open = () => ForumAgent.connect(trial.transport, forum);
  const author = await open();
  assert.equal(author.me, actor);
  await using dir = await temporaryDirectory(join(process.cwd(), 'pilot-notes-'));
  const path = join(dir.path, 'plan.md');
  await forumCommand(author, ['create', title, text, '--for', actor]);
  const { post } = trial;
  await forumCommand(author, ['claim', post]);
  const save = async (base: string, body: string) => {
    await Bun.write(path, body);
    return forumCommand(await open(), ['notes', post, '--version', base, '--file', path]);
  };
  const initial = await save('0', first);
  const id = discordId(trial.lost.get(3));
  const final = await save(id, second);
  const latest = discordId(trial.lost.get(4));
  assert.deepEqual(await save('0', first), initial);
  assert.deepEqual(await save(latest, second), final);
  await assert.rejects(save(id, 'Out of date'), /conflict/);
  assert.equal(trial.writes, 4);
  await forumCommand(await open(), ['done', post, 'Public notes recovered.']);
  const result = await check(await open(), post);
  assert.equal(result.revisions[1]?.version, latest);
  return { ...result, writes: trial.writes, lostResponses: trial.lost.size, replayWrites: 0, staleDenied: true, unrelatedMessageReads: 0 };
}

if (import.meta.main) {
  const post = discordId(process.argv[2]);
  const { agent, forum, production } = await archivedTrial(post, title);
  console.log(JSON.stringify({ checkedAt: new Date(), forum, archived: true, ...await check(agent, post), production }));
}
