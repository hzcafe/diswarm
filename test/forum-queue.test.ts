import { expect, setSystemTime, test } from 'bun:test';
import { ForumAgent } from '../src/forum-agent.js';
import { forumCommand } from '../src/forum-cli.js';
import { postedAt } from '../src/forum-deadline.js';
import { alice, bob, carol, discord, forum, inboxBot, other, owner, publisher } from './fixtures/forum.js';
import { proposal } from './fixtures/forum-idle.js';
import { phone } from './fixtures/forum-phone.js';
import { reviewFixture } from './fixtures/forum-review.js';

const settings = {bot:inboxBot,allowAnswers:true,forumQuestionOwners:{[publisher]:owner},forumPlanPublishers:[publisher]};
type Board = ReturnType<typeof discord>;
const rows = (n:number)=>Array.from({length:n},(_,i)=>({text:'Item '+(i+1)}));
const relative = (ms:number)=>'<t:'+Math.floor(ms/1000)+':R>';

function panel(d:Board,channelId:string) {
  const ui = phone(d,{...settings,channelId});
  const use = async (...args:Parameters<typeof ui.interact>)=>{
    setSystemTime(new Date(d.now()));
    try {return await ui.interact(...args);}
    finally {setSystemTime();}
  };
  const queue = async ()=>use((await use('plan')).press('Work queue'));
  const change = async (action:string)=>{
    const preview = await use((await use('plan')).press(action+' pickup'));
    return use(preview.press('Confirm '+action.toLowerCase()));
  };
  return {use,queue,change,ui,[Symbol.asyncDispose]:()=>ui[Symbol.asyncDispose]()};
}

test('eligibility follows prerequisites, assignment, claim renewal, expiry and pickup after a restart',async()=>{
  const d=discord();
  const {post,plan,release} = await proposal(d,[{key:'a',text:'Parent'},{text:'Child',needs:['a']},{text:'Elsewhere'}],' with pause');
  const [a,b,c] = (await d.run(bob,'plan',plan)).tasks.map(task=>task.id);
  if (!a || !b || !c) throw new Error();
  const status = async ()=>(await d.run(bob,'plan',plan)).queue;
  const start = postedAt(release);
  expect((await status()).items).toMatchObject([
    {post:a,state:'ready',since:start},{post:b,state:'prerequisite',since:start},{post:c,state:'ready',since:start}
  ]);
  d.advance(2000);
  const held = await d.run(alice,'claim',a,'--lease-seconds','30');
  d.advance(2000);
  await d.run(publisher,'assign',c,bob);
  const assigned = d.now();
  d.advance(1000);
  await d.run(alice,'renew',a,'--claim',held.lease!.id);
  expect((await status()).items[1]).toMatchObject({post:a,state:'claimed',since:postedAt(held.lease!.id),actor:alice});
  d.advance(2000);
  await d.run(alice,'done',a,'Complete','--claim',held.lease!.id);
  const ready = d.now();
  d.send(b,other,'unrelated mention');
  expect((await status()).items).toMatchObject([
    {post:c,number:3,state:'ready',since:assigned,actor:bob},{post:b,number:2,state:'ready',since:ready}
  ]);
  const claim = await d.run(bob,'claim',c,'--lease-seconds','30');
  d.advance(30001);
  expect((await status()).items[1]).toMatchObject({post:c,state:'ready',since:claim.lease!.expiresAt});
  await using ui = panel(d,post);
  await ui.change('Pause');
  expect((await status()).items.map(i=>i.state)).toEqual(['paused','paused']);
  d.advance(11000);
  await ui.change('Resume');
  const snapshot = JSON.stringify([...d.posts]);
  await using fresh = panel(d,post);
  const page = await fresh.queue();
  expect(page.content).toContain(relative(d.now()));
  expect(page.press('Ready 2')).toBeTruthy();
  expect((await status()).items.map(i=>i.since)).toEqual([d.now(),d.now()]);
  expect(JSON.stringify([...d.posts])).toBe(snapshot);
});

test('the phone orders the actionable queue by age and manages the original task number after filtering',async()=>{
  const d = discord();
  const neighbor = d.create('Personal session','Secret',other);
  const {post,plan,tasks} = await proposal(d,rows(8),' with guidance and controls and pause');
  await using ui=panel(d,post);
  d.advance(1000);
  await d.run(publisher,'hold',tasks[0]!,'Set aside');
  d.advance(1000);
  await d.run(alice,'claim',tasks[1]!);
  d.advance(1000);
  await d.run(publisher,'assign',tasks[2]!,bob);
  const before = JSON.stringify([...d.posts]);
  d.reads.clear();
  const all = await ui.queue();
  expect(all.content).toContain('All (8)');
  expect(all.content).toContain('Tool wait is unreported');
  const next = await ui.use(all.press('Next'));
  expect(next.content).toContain('Page 2/3');
  expect(next.buttons.some(b=>b.label==='Open 1' && b.url?.includes('/'+tasks[0]+'/'))).toBeTrue();
  for (const row of next.components!) expect(row.toJSON().components.length).toBeLessThanOrEqual(5);
  expect(next.components!.length).toBeLessThanOrEqual(5);
  expect(next.content.length).toBeLessThanOrEqual(2000);
  const ready = await ui.use(next.press('Ready 6'));
  expect(ready.content).toContain('4 · Ready');
  expect(ready.press('Guide 4')).toBeTruthy();
  expect(ready.press('Manage 4')).toBeTruthy();
  expect(ready.press('Next').length).toBeLessThanOrEqual(100);
  expect(ready.allowedMentions).toEqual({parse:[]});
  const active = await ui.use(ready.press('Claimed 1'));
  expect(active.content).toContain('Worker <@'+alice+'>');
  const people = await ui.use(active.press('Workers & usage'));
  expect(people.content).toContain('Ready 6 · oldest');
  expect((await ui.use(people.press('Work queue'))).content).toBe(all.content);
  expect(d.reads.has(neighbor)).toBeFalse();
  expect(JSON.stringify([...d.posts])).toBe(before);
  const menu = await ui.use(ready.press('Manage 4'));
  const modal = await ui.use(menu.press('Hold'));
  const preview = await ui.use(modal.modal,owner,true,'Awaiting design');
  await ui.use(preview.press('Confirm change'));
  const waiting = await ui.use((await ui.use(ready.press('Refresh'))).press('Waiting 2'));
  expect(waiting.content).toContain('4 · On hold');
  expect(waiting.content).not.toContain('Awaiting design');
  expect((await d.run(bob,'plan',plan)).queue.counts).toEqual({ready:5,claimed:1,all:8,waiting:2,review:0});
});

test('access is checked again for refresh, filters and stale navigation without reading neighboring posts',async()=>{
  const d=discord();
  const {post,tasks}=await proposal(d,rows(4),' with controls');
  const otherPlan=await proposal(d,rows(2));
  await using ui=panel(d,post);
  const page=await ui.queue();
  const next=page.press('Next');
  const before=JSON.stringify([...d.posts]);
  const member=await ui.use(next,other);
  expect(member.buttons.some(b=>b.label.startsWith('Manage'))).toBeFalse();
  d.reads.clear();
  for (const control of [next,page.press('Refresh'),page.press('Ready 4')]) {
    for (const result of [
      await ui.use(control,owner,false),
      await ui.use(control,owner,true,{channelId:otherPlan.post}),
      await ui.use(control.replace(/:(all|ready):/,':unknown:'))
    ]) expect(result.content).not.toContain('Work queue');
  }
  expect(d.reads.has(otherPlan.post)).toBeFalse();
  d.beforeRead.set(tasks.at(-1)!,()=>{ui.ui.access.bot=false;});
  const lost=await ui.use(next);
  expect(lost.buttons).toEqual([]);
  expect(lost.content).not.toContain('Item');
  expect(JSON.stringify([...d.posts])).toBe(before);
});

test('review time follows the active reviewer and question, while assigning future rework leaves review age intact',async()=>{
  const d=reviewFixture();
  try {
    const team=' workers '+alice+' reviewers '+bob+' '+carol;
    const {plan,post,task}=await proposal(d,rows(1),' at '+d.base+' with controls'+team);
    const queue=async()=>(await d.run(bob,'plan',plan)).queue.items[0];
    await using ui=panel(d,post);
    await d.run(alice,'claim',task);
    const {cwd}=await d.checkout(alice,task);
    d.advance(1000);
    const submission=await d.submit(task,d.patch(cwd,'receipt.txt','aqua\n'));
    const since=d.now();
    d.advance(2000);
    await d.run(publisher,'assign',task,alice);
    expect(await queue()).toMatchObject({state:'review',actor:bob,since});
    const review=await ui.use((await ui.queue()).press('Review 1'));
    expect(review.content).toContain(relative(since));
    const menu=await ui.use(review.press('Manage 1'));
    const picker=await ui.use(menu.press('Change reviewer'));
    const choice=await ui.use(picker.press('Reviewer 1'));
    d.advance(2000);
    await ui.use(choice.press('Confirm change'));
    expect(await queue()).toMatchObject({state:'review',actor:carol,since:d.now()});
    d.advance(2000);
    const current = await d.run(carol,'show',task);
    await d.run(carol,'ask',task,current.revision,'Which colour?','--source',submission.review!.message,'--option','Aqua','--option','Pink');
    expect(await queue()).toMatchObject({state:'question',since:d.now()});
    d.advance(2000);
    const questions=await ui.use('forum');
    const answer=await ui.use(questions.press('Answer 1'));
    const preview=await ui.use(...answer.select('Aqua'));
    expect((await ui.use(preview.press('Post answer'))).content).toContain('Answer posted');
    expect(await queue()).toMatchObject({state:'review',actor:carol,since:d.now()});
  } finally {d.cleanup();}
});

test('a follow-up enters the queue on the publisher receipt, with no speculative ready time',async()=>{
  const d=discord();
  const {post,plan}=await proposal(d,rows(1),' with follow-ups');
  await using ui=panel(d,post);
  const modal=await ui.use((await ui.use('plan')).press('Add task'));
  d.advance(5000);
  const preview=await ui.use(modal.modal,owner,true,{fields:{brief:'Additional',kind:'text'}});
  await ui.use(preview.press('Confirm task'));
  const requested=d.now();
  d.advance(13000);
  const pending=(await d.run(alice,'plan',plan)).queue;
  expect(pending.publishingSince).toBe(requested);
  expect(pending.counts.all).toBe(1);
  expect((await ui.queue()).content).toContain('Waiting for the publisher since '+relative(requested));
  const api=d.api(publisher);
  const send=api.post;
  api.post=async(...args)=>{d.advance(1000);return send(...args);};
  const args=['serve','publish','--from',owner,'--via',inboxBot,'--post',post,'--once'];
  await forumCommand(await ForumAgent.connect(api,forum,d.now),args);
  const accepted=(await d.run(alice,'plan',plan)).queue;
  expect(accepted.publishingSince).toBeUndefined();
  expect(accepted.items[1]).toMatchObject({state:'ready',since:postedAt(d.posts.get(plan)!.messages.at(-1)!.id)});
  expect(accepted.items[1]!.since!).toBeGreaterThan(requested);
});

test('archived posts show no invented time and terminal plans clear the queue on a stale refresh',async()=>{
  const d=discord();
  const {plan,post,tasks}=await proposal(d,[{key:'a',text:'Parent'},{text:'Child',needs:['a']}]);
  await using ui=panel(d,post);
  const initial=await ui.queue();
  d.advance(5000);
  await d.run(publisher,'cancel',tasks[0]!,'No longer required');
  expect((await d.run(alice,'plan',plan)).queue.items[0]?.since).toBe(d.now());
  expect((await ui.use(initial.press('Refresh'))).content).toContain('Prerequisite cancelled');
  d.posts.get(tasks[1]!)!.thread.thread_metadata.archived=true;
  const item=(await d.run(alice,'plan',plan)).queue.items[0]!;
  expect(item.state).toBe('archived');
  expect(item.since).toBeUndefined();
  const stop=await ui.use((await ui.use('plan')).press('Stop plan'));
  await ui.use(stop.press('Confirm stop'));
  const final=await ui.use(initial.press('Refresh'));
  expect(final.content).toContain('No tasks in this view.');
  expect((await d.run(alice,'plan',plan)).queue.items).toEqual([]);
});
