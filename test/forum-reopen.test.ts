import { expect, test } from 'bun:test';
import { forumCommand } from '../src/forum-cli.js';
import type { inspectJoin } from '../src/forum-join.js';
import type { Respond } from '../src/forum-native.js';
import { requestKeys } from '../src/forum-rounds.js';
import { alice, bob, carol, discord, inboxBot, other, owner, publisher } from './fixtures/forum.js';
import { proposal } from './fixtures/forum-idle.js';
import { phone } from './fixtures/forum-phone.js';
import { reviewFixture } from './fixtures/forum-review.js';

const idle = {closed:false,events:[],unavailable:[],suspended:[]};
const never:Respond = async ()=>{throw new Error('Unexpected inference');};
async function setup(d=discord(),suffix=' with controls') {
  const neighbor = d.create('Other plan','Private',other);
  const {post,plan,task,release} = await proposal(d,[{text:'Choose a colour'}],suffix);
  const ui = phone(d,{bot:inboxBot,channelId:post,allowAnswers:true,forumQuestionOwners:{[publisher]:owner},forumPlanPublishers:[publisher]});
  const panel = () => ui.interact('plan');
  const invite = async ()=>{
    const card = await ui.interact((await panel()).press('Join plan'));
    return card.content.split('\n').find(line=>line.startsWith('diswarm agent join '))!.split(' ').slice(2);
  };
  const args = await invite();
  const joined = ['--once','--join',...args.slice(1)];
  const work = async (respond=never,limit=2) => forumCommand(await d.open(alice),
    ['serve','work','codex','--text','--limit',String(limit),...joined],respond);
  const inspect = async (actor=alice) => await forumCommand(await d.open(actor),args,never) as Awaited<ReturnType<typeof inspectJoin>>;
  const fail = async (actor=carol)=>{
    if (actor===carol) await d.run(actor,'claim',task);
    await d.run(actor,'fail',task,'Tests failed',...actor===carol ? [] : ['--claim',messages.at(-1)!.id]);
  };
  const reopen = async ()=>{
    const menu = await ui.interact((await panel()).press('Manage 1'));
    const confirm = await ui.interact(menu.press('Reopen'));
    expect((await ui.interact(confirm.press('Confirm change'))).content).toContain('View receipt');
  };
  const held = async ()=>{
    const agent = await d.open(alice);
    const [key] = requestKeys(agent,'serve',1,plan);
    await agent.change(task,'!claim 900 '+key);
  };
  const saved = ()=>JSON.stringify([...d.posts]);
  const {thread,messages} = d.posts.get(task)!;
  return {post,plan,task,release,neighbor,invite,args,joined,work,inspect,fail,reopen,held,saved,messages,metadata:thread.thread_metadata,
    [Symbol.asyncDispose]:()=>ui[Symbol.asyncDispose]()};
}

test('a fresh host can still join a failed plan and waits for the operator to reopen it',async()=>{
  const d = discord();
  await using t = await setup(d);
  await t.fail();
  const before = t.saved();
  expect(await t.work()).toEqual(idle);
  expect(await t.invite()).toEqual(t.args);
  const info = await t.inspect();
  expect(info.progress).toMatchObject({phase:'failed',terminal:false});
  expect(info.commands).toHaveLength(1);
  expect(t.saved()).toBe(before);
  await t.reopen();
  const answer = await t.work(async ()=>'Sky blue');
  expect(answer).toMatchObject({events:[{action:'work',plan:t.plan,release:t.release,count:1,used:1}]});
  expect(await d.run(bob,'show',t.task)).toMatchObject({state:'done',holder:alice});
  expect(await t.work()).toMatchObject({closed:true,events:[{action:'closed'}]});
  expect((await t.inspect()).commands).toEqual([]);
  expect(d.reads.has(t.neighbor)).toBeFalse();
});

test('a failed claim consumes its turn across Reopen and a restart',async()=>{
  const d = discord();
  await using t = await setup(d);
  await t.held();
  await t.fail(alice);
  expect(await t.work(never,1)).toMatchObject({closed:true,events:[{action:'limit',used:1,count:0}]});
  expect(await t.work()).toEqual(idle);
  await t.reopen();
  expect(await t.work(never,1)).toMatchObject({closed:true,events:[{action:'limit',used:1,count:0}]});
  expect(await t.work(async ()=>'Green')).toMatchObject({closed:true,events:[{action:'limit',used:2,count:1}]});
  expect(t.messages.filter(m=>m.content.startsWith('!claim '))).toHaveLength(2);
});

test.each(['available','held','expired'])('an archived %s task waits without writing or losing its claim history',async state=>{
  const d = discord();
  await using t = await setup(d);
  if (state!=='available') await t.held();
  t.metadata.archived=true;
  const before = t.saved();
  expect(await t.work(never,1)).toEqual(idle);
  expect((await t.inspect()).commands).toHaveLength(1);
  if (state==='expired') {
    d.advance(900001);
    expect(await t.work(never,1)).toMatchObject({closed:true,events:[{action:'limit',used:1,count:0}]});
  }
  expect(t.saved()).toBe(before);
  t.metadata.archived=false;
  const used = state==='expired' ? 2 : 1;
  expect(await t.work(async ()=>'Silver',used)).toMatchObject({closed:true,events:[{action:'limit',count:1,used}]});
  expect(t.messages.filter(m=>m.content.startsWith('!claim '))).toHaveLength(used);
});

test.each(['stop','deadline'])('waiting for Reopen ends on %s',async end=>{
  const d = discord();
  await using t = await setup(d,' for 5m');
  await t.fail();
  expect(await t.work()).toEqual(idle);
  if (end==='stop') await d.run(publisher,'stop-plan',t.plan,t.release);
  else d.advance(300001);
  expect(await t.work()).toMatchObject({closed:true,events:[{action:'closed'}]});
  expect((await t.inspect()).progress.terminal).toBeTrue();
});

test('the independent reviewer remains available through failure and an archived submission',async()=>{
  const d = reviewFixture();
  try {
    await using t = await setup(d,' at '+d.base+' with controls');
    const review = async (respond=never)=>forumCommand(await d.open(bob),
      ['serve','review','claude','--by',alice,'--limit','1','--repo',d.second,'--base',d.base,...t.joined],respond);
    await t.fail();
    expect(await review()).toEqual(idle);
    expect((await t.inspect(bob)).commands.some(cmd=>cmd.includes('serve review'))).toBeTrue();
    await t.reopen();
    await d.run(alice,'claim',t.task);
    const {cwd} = await d.checkout(alice,t.task);
    await d.submit(t.task,d.patch(cwd,'receipt.txt','Blue\n'));
    t.metadata.archived=true;
    const before = t.saved();
    expect(await review()).toEqual(idle);
    expect(t.saved()).toBe(before);
    t.metadata.archived=false;
    expect(await review(async ()=>'APPROVE\nBlue matches the request.')).toMatchObject({closed:true,events:[{action:'limit',used:1,count:1}]});
    expect((await d.run(alice,'show',t.task)).approved?.reviewer).toBe(bob);
    expect(d.reads.has(t.neighbor)).toBeFalse();
  } finally { d.cleanup(); }
});

test('a pending follow-up keeps the joined service open on the same snapshot as the last answer',async()=>{
  const d = discord();
  const {post,plan,task} = await proposal(d,[{text:'Pick a colour'}],' with follow-ups');
  await using ui = phone(d,{bot:inboxBot,channelId:post,allowAnswers:true,forumQuestionOwners:{[publisher]:owner},forumPlanPublishers:[publisher]});
  const panel = await ui.interact('plan');
  const modal = await ui.interact(panel.press('Add task'));
  const preview = await ui.interact(modal.modal,owner,true,{fields:{brief:'Summarize',kind:'text'}});
  expect((await ui.interact(preview.press('Confirm task'))).content).toContain('Task requested');
  await d.run(carol,'claim',task);
  await d.run(carol,'done',task,'Blue');
  const card = await ui.interact(panel.press('Join plan'));
  const args = card.content.split('\n').find(line=>line.startsWith('diswarm agent join '))!.split(' ').slice(3);
  const command = ['serve','work','codex','--text','--limit','1','--once','--join',...args];
  let reads = 0;
  d.beforeRead.set(plan,()=>{ reads++; });
  expect(await forumCommand(await d.open(alice),command,never)).toEqual(idle);
  expect(reads).toBe(1);
  await forumCommand(await d.open(publisher),['serve','publish','--from',owner,'--via',inboxBot,'--post',post,'--once']);
  const result = await forumCommand(await d.open(alice),command,async ()=>'Verified');
  expect(result).toMatchObject({closed:true,events:[{action:'limit',used:1,count:1,plan}]});
});
