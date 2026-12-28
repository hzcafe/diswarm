import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { Routes } from 'discord.js';
import { ForumAgent } from '../../src/forum-agent.js';
import type { assemble } from '../../src/forum-assembly.js';
import { forumCommand } from '../../src/forum-cli.js';
import type { inspectJoin } from '../../src/forum-join.js';
import { nativeReply, type Harness, type Respond } from '../../src/forum-native.js';
import { alice, bob, carol, forum, inboxBot, other, owner, publisher } from '../../test/fixtures/forum.js';
import { proposal } from '../../test/fixtures/forum-idle.js';
import { phone } from '../../test/fixtures/forum-phone.js';
import { git, reviewFixture } from '../../test/fixtures/forum-review.js';
import { receiptGoal } from './forum-process.js';

type Fixture = ReturnType<typeof reviewFixture>;
type Plan = Awaited<ReturnType<typeof proposal>>;
type Job = { actor:string; harness:Harness; args:string[] };

async function invitation(d:Fixture, plan:Plan, ui:ReturnType<typeof phone>, {actor,harness}:Pick<Job,'actor'|'harness'>):Promise<Job> {
  const card = await ui.interact((await ui.interact('plan')).press('Join plan'));
  const command = card.content.split('\n').find(line=>line.startsWith('diswarm agent join '));
  assert(command);
  const info = await forumCommand(await d.open(actor),command.split(' ').slice(2)) as Awaited<ReturnType<typeof inspectJoin>>;
  assert.equal(info.progress.phase,'failed');
  assert.equal(info.release,plan.release);
  assert.equal(info.commands.length,1);
  const role = info.commands[0]!;
  assert(role.startsWith('diswarm agent serve '+(actor===alice?'work':'review')+' HARNESS '));
  const repo = actor===alice ? d.seed : d.second;
  const args = role.replace('HARNESS',harness).replace('FILE','receipt.txt').split(' ').slice(2).filter(arg=>arg!=='--once');
  return { actor,harness,args:[...args,'--repo',repo,'--retry-format'] };
}

async function recover(d:Fixture, plan:Plan, jobs:Job[], reopen:()=>Promise<void>) {
  const saved = JSON.stringify([...d.posts]);
  const waiting = new Set<string>();
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal,AbortSignal.timeout(180000)]);
  let ready = false; let calls = 0;
  async function serve({actor,harness,args}:Job) {
    const reads = new Set<string>();
    const api = d.api(actor,undefined,reads);
    const agent = await ForumAgent.connect(api,forum,d.now);
    const get = api.get;
    let scans = 0;
    api.get = async (path,options)=>{
      if (path===Routes.channelMessages(plan.post) && ++scans===2) {
        assert(reads.has(plan.task));
        waiting.add(actor);
        if (waiting.size===jobs.length) {
          assert.equal(calls,0);
          assert.equal(JSON.stringify([...d.posts]),saved);
          await reopen();
          ready=true;
        }
      }
      return get(path,options);
    };
    const respond:Respond = async (model,...rest)=>{
      calls++;
      assert(ready && model===harness);
      return nativeReply(model,...rest);
    };
    const result = await forumCommand(agent,args,respond,signal);
    assert.deepEqual(result,{closed:true,events:[{post:plan.post,action:'limit',plan:plan.plan,release:plan.release,count:1,used:1}],
      unavailable:[],suspended:[]});
    assert.deepEqual(reads,new Set([plan.post,plan.plan,plan.task]));
  }
  const running = jobs.map(serve);
  try { await Promise.all(running); }
  finally { controller.abort(); await Promise.allSettled(running); }
  assert.equal(ready,true);
  assert(calls>=2);
  return {waiting:waiting.size,calls,earlyWrites:0,earlyCalls:0};
}

async function check(d:Fixture,author:Harness,reviewer:Harness) {
  const neighbor = d.create('Unrelated plan','Private',other);
  const word = randomBytes(6).toString('hex');
  const team = ' workers '+alice+' '+carol+' reviewers '+bob;
  const plan = await proposal(d,[{text:receiptGoal(word)}],' at '+d.base+' with controls'+team);
  const {task,post,release} = plan;
  await d.run(carol,'claim',task);
  await d.run(carol,'fail',task,'Interrupted before delivery');
  await using ui = phone(d,{bot:inboxBot,channelId:post,allowAnswers:true,forumQuestionOwners:{[publisher]:owner},forumPlanPublishers:[publisher]});
  const jobs = [await invitation(d,plan,ui,{actor:alice,harness:author}),await invitation(d,plan,ui,{actor:bob,harness:reviewer})];
  const recovery = await recover(d,plan,jobs,async ()=>{
    const menu = await ui.interact((await ui.interact('plan')).press('Manage 1'));
    const preview = await ui.interact(menu.press('Reopen'));
    const token = preview.press('Confirm change');
    const receipt = await ui.interact(token);
    assert(receipt.content.includes('View receipt'));
    assert.equal((await ui.interact(token)).content,receipt.content);
  });
  const {approved,holder} = await d.run(publisher,'show',task);
  assert(approved?.reviewer===bob && holder===alice);
  const history = d.posts.get(task)!.messages;
  assert.equal(history.filter(m=>m.content.startsWith('!plan-control ')).length,1);
  assert.equal(history.filter(m=>m.content.startsWith('!claim')).length,2);
  await forumCommand(await d.open(publisher),['report','--post',post,'--via',inboxBot,'--from',owner,'--base',d.base,...d.repo]);
  const report = d.posts.get(post)!.messages.at(-1)!.content;
  const combined = /Combined commit `([a-f0-9]+)`/.exec(report)?.[1];
  assert(combined);
  const saved = JSON.stringify([...d.posts]);
  for (const {actor,args} of jobs) {
    const result = await forumCommand(await d.open(actor),[...args,'--once'],async ()=>{throw new Error('Repeated inference');});
    assert.deepEqual(result,{closed:true,events:[{post,action:'closed'}],unavailable:[],suspended:[]});
  }
  const result = await forumCommand(await d.open(bob),['checkout','--plan',plan.plan,'--after',release,'--from',publisher,
    '--base',d.base,'--repo',d.second,'--version',combined,'--output',d.output]) as Awaited<ReturnType<typeof assemble>>;
  assert.deepEqual(result.patches.map(p=>p.sha256),[approved.hash]);
  assert.equal(await Bun.file(join(result.cwd,'receipt.txt')).text(),word+'\n');
  assert.equal(git(result.cwd,'rev-parse','HEAD').toString().trim(),combined);
  assert.equal(git(result.cwd,'status','--porcelain').length,0);
  assert.equal(JSON.stringify([...d.posts]),saved);
  assert(!d.reads.has(neighbor));
  return {author,reviewer,...recovery,reopenReceipts:1,patch:approved.hash,combined,clean:true,matched:true,replayWrites:0,unrelatedReads:0};
}

for (const [author,reviewer] of [['codex','claude'],['claude','codex']] as const) {
  const d = reviewFixture();
  try { console.log(JSON.stringify({discord:'simulated',phone:'scripted',...await check(d,author,reviewer)})); }
  finally { d.cleanup(); }
}
