import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import type { assemble } from '../../src/forum-assembly.js';
import { forumCommand } from '../../src/forum-cli.js';
import type { Harness } from '../../src/forum-native.js';
import { alice, bob, inboxBot, other, owner, publisher } from '../../test/fixtures/forum.js';
import { phone } from '../../test/fixtures/forum-phone.js';
import { git, reviewFixture } from '../../test/fixtures/forum-review.js';
import { forumProcess, receiptGoal, receiptProgress, recoverDraft } from './forum-process.js';

const settings = { bot:inboxBot, allowAnswers:true, forumQuestionOwners:{ [publisher]:owner }, forumPlanPublishers:[publisher] };

type Job = { task:string; plan:string; author:Harness; reviewer:Harness; ready:string[] };

async function implement(d: ReturnType<typeof reviewFixture>, { task, plan, author, reviewer, ready }: Job) {
  const revisions = [];
  for (const key of ['edit','revise']) {
    const work = await forumProcess(d, task, 'work',{ actor:alice,related:[plan],
      args:[author,...ready,'--path','receipt.txt','--request',key,'--reviewer',bob,...d.repo] });
    assert(work.review && work.review.reviewer === bob,JSON.stringify({ author, key, state:work.state, last:work.messages.at(-1)?.text }));
    const review = await forumProcess(d, task, 'review',{ actor:bob,related:[plan],
      args:[reviewer,...ready,'--by',alice,'--repo',d.second] });
    if (review.approved) {
      assert.equal(review.approved.hash,work.review.hash);
      return { patch:work.review.hash, revisions };
    }
    const last = review.messages.at(-1);
    if (review.state !== 'ready' || !last?.text.startsWith('!reject ')) throw new Error(JSON.stringify(review.messages));
    revisions.push({ rejected:work.review.hash, message:last.text });
  }
  throw new Error(JSON.stringify(revisions));
}

function longGoal(word:string) {
  const history=Array.from({length:26},()=>randomBytes(32).toString('hex'));
  return ['These are previous receipt hashes from the test history. The new value to write follows this list.',
    ...history,receiptGoal(word)].join('\n');
}

async function exercise(planner: Harness) {
  const d = reviewFixture();
  try {
    const neighbor = d.create('Plan private','!plan <@' + publisher + '>\nPrivate conversation',other);
    const word = randomBytes(6).toString('hex');
    const paged = planner==='codex';
    const goal = paged ? longGoal(word) : receiptGoal(word);
    const body = '!plan <@' + publisher + '> at ' + d.base + '\n' + goal;
    assert(body.length<=2000);
    const source = d.create('Plan receipt',body);
    const options = { ...settings, channelId:source };
    const route = ['--post',source,'--from',owner,'--via',inboxBot];
    const args = ['publish',...route,'--planner',planner];
    {
      await using ui = phone(d,options);
      const start = await ui.interact('plan');
      const decision = paged ? await ui.interact(start.press('Next')) : start;
      if (paged) assert(!start.buttons.some(b=>b.label==='Request draft'));
      assert(start.content.length<=2000 && decision.content.length<=2000);
      assert((start.content+decision.content).includes(word));
      assert.equal(d.posts.get(source)?.messages.length,1);
      assert((await ui.interact(decision.press('Request draft'))).content.includes('Waiting'));
    }
    const draft = await recoverDraft(d,source,publisher,args);
    assert.equal(d.posts.size,2);
    await using ui = phone(d,options);
    const preview = await ui.interact('plan');
    assert(preview.content.includes(word) && preview.content.includes('receipt.txt'),preview.content);
    const confirm = preview.press('Confirm publication');
    await ui.interact(confirm);
    await ui.interact(confirm);
    const messages = d.posts.get(source)!.messages;
    assert.equal(messages.length,4);
    assert.equal(messages[3]?.message_reference?.message_id,draft);
    const create = async () => forumCommand(await d.open(publisher),args,async () => { throw new Error('Unexpected replan'); });
    const publication = await create() as { plan:string; release:string };
    const { plan, release } = publication;
    assert.equal(d.posts.size,4,receiptProgress(d,source));
    const task = [...d.posts.keys()].find(id => ![plan,source,neighbor].includes(id))!;
    const ready = ['--ready','--plan',plan,'--from',publisher,'--base',d.base,'--retry-format'];
    const author = planner === 'claude' ? 'codex' : 'claude';
    const { patch, revisions } = await implement(d,{ task, plan, author, reviewer:planner, ready });
    const report = async () => forumCommand(await d.open(publisher),['report',...route,'--base',d.base,...d.repo]);
    const status = await report() as {combined:string; approved:number};
    assert(status.combined && status.approved === 1);
    const saved = JSON.stringify([...d.posts]);
    assert.deepEqual(await create(),publication);
    assert.deepEqual(await report(),status);
    assert((await ui.interact('plan')).content.includes(status.combined));
    const result = await forumCommand(await d.open(bob),['checkout','--plan',plan,'--after',release,'--from',publisher,
      '--base',d.base,'--repo',d.second,'--version',status.combined,'--output',d.output]) as Awaited<ReturnType<typeof assemble>>;
    assert.equal(await Bun.file(join(result.cwd,'receipt.txt')).text(),word+'\n');
    assert.equal(git(result.cwd,'status','--porcelain').length,0);
    assert.equal(result.patches[0]?.sha256,patch);
    assert.equal(messages.length,6);
    assert.equal(JSON.stringify([...d.posts]),saved);
    assert(!d.reads.has(neighbor));
    return { planner, goalPages:paged ? 2 : 1, author, reviewer:planner, draft, recovered:true, publication, patch, revisions,
      combined:status.combined, verified:true, proposalMessages:messages.length, replayWrites:0, unrelatedReads:0 };
  } finally {
    d.cleanup();
  }
}

console.log(JSON.stringify({discord:'simulated', phone:'scripted', trials:[await exercise('codex'),await exercise('claude')]}));
