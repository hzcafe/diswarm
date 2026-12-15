import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import type { assemble } from '../../src/forum-assembly.js';
import { forumCommand } from '../../src/forum-cli.js';
import type { Harness } from '../../src/forum-native.js';
import { alice, bob, inboxBot, other, owner, publisher } from '../../test/fixtures/forum.js';
import { phone } from '../../test/fixtures/forum-phone.js';
import { git, reviewFixture } from '../../test/fixtures/forum-review.js';
import { joinProcess, receiptGoal } from './forum-process.js';

type Fixture = ReturnType<typeof reviewFixture>;
const settings = { bot:inboxBot, allowAnswers:true, forumQuestionOwners:{ [publisher]:owner }, forumPlanPublishers:[publisher] };

function commandArgs(command:string) {
  assert(command.startsWith('diswarm agent '));
  return command.split(' ').slice(2);
}

async function start(d:Fixture, word:string) {
  const post = d.create('Plan test','!plan <@'+publisher+'> at '+d.base+' with usage\n'+JSON.stringify([{text:receiptGoal(word)}]));
  const scope = ['--from',owner,'--via',inboxBot,'--post',post];
  await using ui = phone(d,{ ...settings,channelId:post });
  await ui.interact((await ui.interact('plan')).press('Confirm publication'));
  const { plan,release } = await forumCommand(await d.open(publisher),['publish',...scope]) as {plan:string;release:string};
  const panel = await ui.interact('plan');
  const card = await ui.interact(panel.press('Join plan'));
  const command = card.content.split('\n').find(line=>line.startsWith('diswarm agent join '));
  assert(command && !command.includes(word));
  const task = [...d.posts.values()].find(p=>p.thread.name.startsWith('One code task'))?.thread.id;
  assert(task);
  return { plan, release, post, task, scope, inspect:commandArgs(command) };
}

async function trial(d:Fixture, author:Harness, reviewer:Harness) {
  const neighbor = d.create('Plan private','Secret',other);
  const word = randomBytes(6).toString('hex');
  const { plan, release, post, task, scope, inspect } = await start(d,word);
  const run = (actor:string, args:string[], writes=0) => joinProcess(d,task,[post,plan],{ actor,args,writes });
  const first = await run(alice,inspect);
  assert(first.readOnly && first.bot === alice && first.release === release && first.commands.length === 2);
  const edit = [...commandArgs(first.commands[0].replace('HARNESS',author).replace('FILE','receipt.txt').replace('REVIEWER_ID',bob)),...d.repo,'--retry-format'];
  assert.equal((await run(alice,edit,2)).events[0].count,1);
  const second = await run(bob,inspect);
  assert(second.readOnly && second.bot===bob && second.tasks[0].reviewer===bob);
  const review = [...commandArgs(second.commands[1].replace('HARNESS',reviewer).replace('AUTHOR_ID',alice)),'--repo',d.second,'--retry-format'];
  assert.equal((await run(bob,review,1)).events[0].count,1);
  const { approved } = await d.run(publisher,'show',task);
  assert(approved?.reviewer===bob);
  const { workers } = await d.run(publisher,'plan',plan);
  assert.equal(workers.totals.missing,0);
  assert(workers.totals.tokens && workers.totals.tokens>0);
  await forumCommand(await d.open(publisher),['report',...scope,'--base',d.base,...d.repo]);
  const report = d.posts.get(post)!.messages.at(-1)!.content;
  const combined = /Combined commit `([a-f0-9]+)`/.exec(report)?.[1];
  assert(combined);
  const saved = JSON.stringify([...d.posts]);
  assert.deepEqual((await run(alice,inspect)).commands,[]);
  for (const [id,cmd] of [[alice,edit],[bob,review]] as const) assert((await run(id,cmd)).closed);
  const result = await forumCommand(await d.open(bob),['checkout','--plan',plan,'--after',release,'--from',publisher,
    '--base',d.base,'--repo',d.second,'--version',combined,'--output',d.output]) as Awaited<ReturnType<typeof assemble>>;
  assert.equal(result.patches[0]?.sha256,approved.hash);
  assert.equal(await Bun.file(join(result.cwd,'receipt.txt')).text(),word+'\n');
  assert.equal(git(result.cwd,'rev-parse','HEAD').toString().trim(),combined);
  assert.equal(git(result.cwd,'status','--porcelain').length,0);
  assert.equal(JSON.stringify([...d.posts]),saved);
  assert(!d.reads.has(neighbor));
  return { author,reviewer,processes:7,readOnlyInspections:3,patch:approved.hash,combined,tokens:workers.totals.tokens,
    clean:true, matched:true, replayWrites:0, unrelatedReads:0 };
}

const trials = [];
for (const [author,reviewer] of [['codex','claude'],['claude','codex']] as const) {
  const d = reviewFixture();
  try { trials.push(await trial(d,author,reviewer)); }
  finally { d.cleanup(); }
}
console.log(JSON.stringify({ discord:'simulated',phone:'scripted',trials }));
