import assert from 'node:assert/strict';
import { randomBytes, randomInt } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Harness } from '../../src/forum-native.js';
import { alice, bob, carol, other, owner } from '../../test/fixtures/forum.js';
import { briefFixture } from '../../test/fixtures/forum-brief.js';
import { swatch } from '../../test/fixtures/forum-images.js';
import { joinProcess, restartBrief, restartNotes } from './forum-process.js';

async function convert(d: ReturnType<typeof briefFixture>, harness: Harness, color: string) {
  const first = d.messages[0]!;
  const header = first.content.split('\n')[0]!;
  first.content = 'What color is the attached square? Answer with the color name only.';
  await d.run(alice, 'listen', harness, '--post', d.post, '--from', owner, '--images');
  const answer = d.messages.at(-1)!;
  assert(answer.author.id === alice && answer.message_reference?.message_id === d.post);
  assert(answer.content.toLowerCase().includes(color));
  d.send(d.post, owner, 'Discarded draft', { attachments: [d.attachment('unrelated.zip', Buffer.from('skipped'))] });
  const control = d.send(d.post, owner, header + '\nNow implement the requested change in the original instructions.md.',
    { message_reference: { channel_id: d.post, message_id: d.post } });
  d.reviewer[d.reviewer.indexOf('--after') + 1] = control.id;
  const again = await d.run(alice, 'listen', harness, '--post', d.post, '--from', owner, '--images');
  assert.deepEqual(again, { me: alice, harness, receipts: [] });
  return control.id;
}

async function exercise(author: Harness, reviewer: Harness) {
  const adopt = process.argv.includes('--adopt');
  const project = adopt || process.argv.includes('--project') ? 'sample' : undefined;
  using d = briefFixture(project);
  if (project) assert(!d.messages[0]!.content.includes(d.base));
  const colors = ['red', 'blue', 'yellow', 'black', 'white'];
  const color = colors[randomInt(colors.length)]!;
  const code = randomBytes(5).toString('hex');
  const brief = [
    ...adopt ? ['When this becomes a task, follow these instructions.'] : [],
    'Replace the entire contents of receipt.txt with one line, followed by exactly one newline.',
    'Write the color of the attached solid square in lowercase (' + colors.join(', ') + '),',
    'then a hyphen, then the exact verification code from the creator’s follow-up message.'
  ].join(' ');
  d.messages[0]!.attachments = [
    d.attachment('instructions.md', Buffer.from(brief)),
    d.attachment('square.png', await swatch(color))
  ];
  const neighbor = d.create('Unrelated', 'Ignore', other);
  const adoption = adopt ? await convert(d, author, color) : undefined;
  const notes = process.argv.includes('--notes') ? await restartNotes(d, d.post, adoption ?? d.post) : undefined;
  const instruction = d.send(d.post,owner,'Verification code: '+code).id;
  const message = await restartBrief({ ...d, instruction }, [author, ...d.author, '--images'], [reviewer, ...d.reviewer, '--images']);
  const approved = await d.run(bob, 'show', d.post);
  assert.equal(approved.state, 'done');
  assert.equal(approved.project, project);
  assert.equal(approved.commit, d.base);
  assert.equal(approved.adoption?.message, adoption);
  assert.equal(approved.notesVersion, notes);
  if (project) assert(approved.messages.some(m => m.applied && m.text.includes('in ' + project + ' at ' + d.base)));
  assert.equal(approved.approved?.message, message);
  const dependent = await d.code(d.post);
  const child = d.create('Announce', '!task after <#'+d.post+'>\nReply with exactly APPROVED');
  const args = ['work',author,'--text','--ready','--post',child,'--from',owner,'--request','announce','--limit','1'];
  const announce = (writes:number) => joinProcess(d,child,[d.post],{actor:carol,args,writes});
  const history = d.posts.get(d.post)!.messages;
  const index = history.findIndex(m=>m.id===instruction);
  assert(index>=0);
  const [removed] = history.splice(index,1);
  await assert.rejects(d.checkout(alice,dependent),/guidance differs/);
  const waiting = await d.run(carol,'show',child);
  assert.equal(waiting.state,'waiting');
  assert.deepEqual(waiting.evidenceIssue,{scope:'dependency',reason:'instructions'});
  assert.deepEqual(await announce(0),{reason:'idle',used:0,receipts:[]});
  history.splice(index,0,removed!);
  const announced = await announce(2);
  assert.equal(announced.receipts[0].state,'done');
  assert.equal((await d.run(carol,'show',child)).result,'APPROVED');
  assert.deepEqual(await announce(0),{reason:'limit',used:1,receipts:[]});
  const result = await d.checkout(alice, dependent);
  assert.equal(readFileSync(join(result.cwd, 'receipt.txt'), 'utf8'), color + '-' + code + '\n');
  assert.deepEqual(result.prerequisites, [{ task: d.post, message, sha256: approved.approved.hash }]);
  assert.equal(d.reads.has(neighbor), false);
  assert.equal(d.posts.get(neighbor)!.messages.length, 1);
  console.log(JSON.stringify({ discord: 'simulated', author, reviewer, color, project, inputs: 2, processes: 9, interruptedWrites: 2,
    editedInstructionDenied:true, deletedInstructionDenied:true, textWaited:true, textResumed:true,
    ...notes && { noteRevisions: 2, noteProcesses: 4, recoveredNote: true, notesExcluded: true },
    ...adopt && { adopted: true, chatReplies: 1, excludedDraft: true }, replayWrites: 0, dependentMatched: true, unrelatedReads: 0 }));
}

await exercise('codex', 'claude');
await exercise('claude', 'codex');
