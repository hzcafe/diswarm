import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import type { inspectJoin } from '../../src/forum-join.js';
import { alice, bob, carol, inboxBot, other, owner } from '../../test/fixtures/forum.js';
import { proposal } from '../../test/fixtures/forum-idle.js';
import { phone } from '../../test/fixtures/forum-phone.js';
import { invite, settings } from '../../test/fixtures/forum-plan-answers.js';
import { git, reviewFixture } from '../../test/fixtures/forum-review.js';
import { joinProcess } from './forum-process.js';

type Fixture = ReturnType<typeof reviewFixture>;
type Joined = Awaited<ReturnType<typeof inspectJoin>>;

async function ask(d: Fixture, task: string) {
  const pick = randomBytes(8).toString('hex');
  const otherOption = randomBytes(8).toString('hex');
  await d.run(alice,'claim',task);
  const question = await d.run(alice,'block',task,'Which value goes in the receipt?',
    '--option',otherOption,'--option',pick,'--source',task);
  await using ui = phone(d,settings);
  const detail = await ui.interact((await ui.interact()).press('Answer 1'));
  const preview = await ui.interact(...detail.select(pick));
  assert((await ui.interact(preview.press('Post answer'))).content.includes('Answer posted'));
  const record = d.posts.get(task)!;
  const answer = record.messages.at(-1)!;
  assert.equal(answer.message_reference?.message_id,question.revision);
  assert.equal(answer.author.id,inboxBot);
  await d.run(alice,'done',task,'Decision recorded.');
  record.thread.thread_metadata.archived=true;
  return {pick,question:question.revision,answer:answer.id};
}

function command(info: Joined, role: 'work'|'review', model: string) {
  const cmd = info.commands.find(s=>s.startsWith('diswarm agent serve '+role+' ') && !s.endsWith('--text'));
  assert(cmd);
  return cmd.replace('HARNESS',model).replace('FILE','receipt.txt').replace('REVIEWER_ID',bob)
    .replace('AUTHOR_ID',carol).split(' ').slice(2);
}

async function trial(d: Fixture, author: string, reviewer: string) {
  const neighbor = d.create('Elsewhere','!task',other);
  const run = await proposal(d,[
    {key:'choice',kind:'text',text:'Decide the receipt value.',for:alice},
    {text:'Replace receipt.txt with the exact value chosen in the prerequisite decision followed by one LF. No other changes.',needs:['choice'],for:carol}
  ],' at '+d.base);
  const {task,post,plan,tasks} = run;
  const child = tasks[1]!;
  const {pick,question,answer} = await ask(d,task);
  d.reads.clear();
  const execute = (actor:string,args:string[],writes=0) => joinProcess(d,child,[post,plan,task],{actor,args,writes});
  const inspect = ['join',...invite(run)];
  const first:Joined = await execute(carol,inspect);
  const work = [...command(first,'work',author),...d.repo,'--retry-format'];
  assert.equal((await execute(carol,work,2)).events[0].count,1);
  const candidate = d.posts.get(child)!.messages.at(-1)!;
  const second:Joined = await execute(bob,inspect);
  const review = [...command(second,'review',reviewer),'--repo',d.second,'--retry-format'];
  assert.equal((await execute(bob,review,1)).events[0].count,1);
  const record = await d.run(bob,'show',child);
  const {approved,prerequisiteDecisions:decisions} = record;
  assert(approved && approved.reviewer===bob && approved.message===candidate.id);
  assert(decisions && decisions.items.length===1);
  const selected = decisions.items[0]!;
  assert.equal(selected.post,task);
  assert.equal(selected.question,question);
  assert.equal(selected.answer.id,answer);
  assert.equal(selected.answer.member,owner);
  assert.equal(selected.answer.text,pick);
  assert(candidate.content.includes(decisions.version) && !candidate.content.includes(pick));
  await execute(carol,work);
  await execute(bob,review);
  const checkout = await execute(bob,['checkout',child,'--output',d.output,'--repo',d.second]);
  assert.deepEqual(checkout.prerequisiteDecisions,decisions);
  assert.equal(checkout.sha256,approved.hash);
  assert.equal(await Bun.file(join(checkout.cwd,'receipt.txt')).text(),pick+'\n');
  const combined = await execute(bob,['checkout','--plan',plan,'--from',first.publisher,'--after',run.release,
    '--output',d.output,'--base',d.base,'--repo',d.second]);
  assert.equal(await Bun.file(join(combined.cwd,'receipt.txt')).text(),pick+'\n');
  assert.equal(git(combined.cwd,'rev-parse','HEAD').toString().trim(),combined.combined);
  assert.equal(git(combined.cwd,'status','--porcelain').length,0);
  assert(!d.reads.has(neighbor));
  return {author,reviewer,processes:8,archived:true,exactAnswer:true,independentReview:true,patch:approved.hash,
    decisions:decisions.version,combined:combined.combined,clean:true,replayWrites:0,unrelatedReads:0};
}

const trials = [];
for (const [author,reviewer] of [['codex','claude'],['claude','codex']] as const) {
  const d=reviewFixture();
  try { trials.push(await trial(d,author,reviewer)); }
  finally { d.cleanup(); }
}
console.log(JSON.stringify({discord:'simulated',phone:'scripted',trials}));
