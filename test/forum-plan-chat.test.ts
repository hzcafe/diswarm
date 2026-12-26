import { expect, test } from 'bun:test';
import { Routes } from 'discord.js';
import { ForumAgent } from '../src/forum-agent.js';
import { forumCommand } from '../src/forum-cli.js';
import { idleConversation } from '../src/forum-idle.js';
import type { inspectJoin } from '../src/forum-join.js';
import type { Respond } from '../src/forum-native.js';
import type { listenResults } from '../src/forum-results-chat.js';
import { alice, bob, discord, forum, guild, inboxBot, other, owner, publisher } from './fixtures/forum.js';
import { reply } from './fixtures/forum-discussion.js';
import { proposal } from './fixtures/forum-idle.js';
import { phone } from './fixtures/forum-phone.js';

const settings={bot:inboxBot,forumPlanPublishers:[publisher],forumQuestionOwners:{[publisher]:owner},allowAnswers:true};
const address='<@'+alice+'> ';
const never:Respond=async()=>{throw new Error('Unexpected model turn');};
const pollIdle=async()=>{};
type Join=Awaited<ReturnType<typeof inspectJoin>>;
type Delivery=Awaited<ReturnType<typeof listenResults>>;

async function fixture(suffix=' with controls and pause',rows:unknown[]=[{key:'a',text:'Write',for:alice},{text:'Check',needs:['a']}]) {
  const d=discord();
  const run=await proposal(d,rows,suffix);
  const {post,plan,receipt}=run;
  const invite=['join','https://discord.com/channels/'+guild+'/'+post+'/'+receipt,'--from',owner,'--via',inboxBot,'--publisher',publisher];
  const inspect=async()=>await forumCommand(await d.open(alice),invite) as Join;
  const info=await inspect();
  const args=info.planChat!.split(' ').slice(2).map(x=>x==='HARNESS'?'codex':x==='300'?'0':x);
  const ask=async(respond=never,extra:string[]=[])=>await forumCommand(await d.open(alice),[...args,...extra],respond) as Delivery;
  const source=d.posts.get(post)!;
  const status=()=>d.run(publisher,'plan',plan);
  d.reads.clear();
  return {...d,...run,source,inspect,info,args,ask,status,invite};
}

test('the private plan card offers an opt-in public discussion from the proposal while work is running',async()=>{
  const t=await fixture();
  await using ui=phone(t,settings);
  const home=await ui.interact((await ui.interact('plans')).press('Plan 1'));
  const card=await ui.interact(home.press('Join plan'));
  expect(card.content).toContain('planChat');
  expect(card.content).toContain('diswarm agent '+t.invite.join(' '));
  expect(card.content.length).toBeLessThanOrEqual(2000);
  expect(t.info.planChat).toContain('listen HARNESS --join '+t.invite.slice(1).join(' '));
  expect(t.info.discussion).toBeUndefined();
  await t.run(alice,'claim',t.task);
  t.send(t.task,other,'PRIVATE CHAT IN TASK');
  t.send(t.post,owner,'Unaddressed message');
  const question=t.send(t.post,owner,address+'Which step is waiting?');
  const before=await t.status();
  const response=await t.ask(async (harness,prompt)=>{
    expect(harness).toBe('codex');
    expect(prompt).toContain('Which step is waiting?');
    expect(prompt).toContain('"phase":"running"');
    expect(prompt).toContain('"state":"prerequisite"');
    expect(prompt).toContain('"holder":"'+alice+'"');
    expect(prompt).not.toMatch(/PRIVATE CHAT|Unaddressed message/);
    return 'Check is waiting on Write.';
  });
  const answer=t.source.messages.at(-1)!;
  expect(answer.message_reference?.message_id).toBe(question.id);
  expect(response.receipts).toEqual([{post:t.post,input:question.id,reply:answer.id}]);
  expect(await t.status()).toEqual(before);
  expect((await t.ask()).receipts).toEqual([]);
});

test('a fresh listener follows the worker’s answer with updated status and an explicitly trusted friend',async()=>{
  const t=await fixture();
  t.send(t.post,owner,address+'What is next?');
  const first=await t.ask(async ()=>'Write first.');
  const next=t.send(t.post,other,'And now?',reply(first.receipts[0]!.reply));
  await t.run(alice,'claim',t.task);
  await t.run(alice,'done',t.task,'Finished');
  expect((await t.ask()).receipts).toEqual([]);
  const second=await t.ask(async(_,prompt)=>{
    expect(prompt).toContain('Write first.');
    expect(prompt).toContain('And now?');
    expect(prompt).toContain('"done":1');
    expect(prompt).toContain('"ready":1');
    return 'Check is ready.';
  },['--by',other]);
  expect(second.receipts).toMatchObject([{post:t.post,input:next.id}]);
  expect((await t.ask(never,['--by',other])).receipts).toEqual([]);
});

test('neither the regular listener nor a general remark, a quote of the publication or a different addressee starts a plan conversation',async()=>{
  const t=await fixture();
  t.send(t.post,owner,'Any news?',reply(t.receipt));
  t.send(t.post,owner,'A mention in the middle '+address);
  t.send(t.post,owner,'<@'+bob+'> Ask '+address);
  t.send(t.post,owner,address+'Edited',{edited_timestamp:'later'});
  t.send(t.post,owner,address+'Webhook',{webhook_id:other});
  t.send(t.post,owner,address+'Forward',{message_reference:{message_id:t.receipt,type:1}});
  t.send(t.post,other,address+'Untrusted');
  t.send(t.post,bob,address+'Bot');
  t.send(t.task,owner,address+'Task message');
  expect((await t.ask(never,['--by',bob])).receipts).toEqual([]);
  t.send(t.post,owner,address+'For this listener');
  const regular=t.args.filter(a=>a!=='--plan-chat');
  expect(await forumCommand(await t.open(alice),regular,never)).toMatchObject({receipts:[]});
  await expect(forumCommand(await t.open(alice),['listen','codex','--post',t.post,'--from',owner,'--plan-chat'],never)).rejects.toThrow('--join');
});

test('withdrawal before and during a turn survives restart and does not affect the run',async()=>{
  const t=await fixture();
  const old=t.send(t.post,owner,address+'Earlier');
  t.send(t.post,owner,'!stop',reply(old.id));
  const input=t.send(t.post,owner,address+'Later');
  t.send(t.post,other,'!stop',reply(input.id));
  const before=await t.status();
  const sent=await t.ask(async(_,prompt)=>{
    expect(prompt).not.toContain('Earlier');
    expect(prompt).toContain('Later');
    t.send(t.post,owner,'!stop',reply(input.id));
    return 'Stale';
  },['--by',other]);
  expect(sent.receipts).toEqual([]);
  expect(await t.status()).toEqual(before);
  expect((await t.ask()).receipts).toEqual([]);
});

test.each(['claim','pause','archive','receipt','edit'])('a change during inference prevents a stale public answer (%s)',async fault=>{
  const t=await fixture();
  const question=t.send(t.post,owner,address+'Can someone pick this up?');
  const work=t.ask(async()=>{
    if(fault==='claim') await t.run(alice,'claim',t.task);
    if(fault==='archive') t.source.thread.thread_metadata.archived=true;
    if(fault==='receipt') t.source.messages.find(m=>m.id===t.receipt)!.edited_timestamp='later';
    if(fault==='edit') question.content=address+'New question';
    if(fault==='pause') {
      await using ui=phone(t,{...settings,channelId:t.post});
      const ask=await ui.interact((await ui.interact('plan')).press('Pause pickup'));
      await ui.interact(ask.press('Confirm pause'));
    }
    return 'Obsolete';
  });
  await expect(work).rejects.toThrow();
  expect(t.source.messages.some(m=>m.content==='Obsolete')).toBeFalse();
});

test('stopping a release prevents further model calls and removes the join hint',async()=>{
  const t=await fixture();
  t.send(t.post,owner,address+'Status?');
  const result=await t.ask(async()=>{
    t.send(t.plan,owner,'!stop-plan',reply(t.release));
    return 'Too late.';
  });
  expect(result.receipts).toEqual([]);
  expect((await t.ask()).receipts).toEqual([]);
  expect((await t.inspect()).planChat).toBeUndefined();
});

test('a deadline reached in the model suppresses its answer and a new listener stays quiet',async()=>{
  const t=await fixture(' for 5m');
  t.send(t.post,owner,address+'Status?');
  await expect(t.ask(async()=>{t.advance(300000);return 'Late';})).rejects.toThrow('time limit');
  expect((await t.ask()).receipts).toEqual([]);
  expect((await t.inspect()).planChat).toBeUndefined();
});

test('an answer cannot exercise operator controls',async()=>{
  const t=await fixture();
  t.send(t.post,owner,address+'Cancel it');
  const before=JSON.stringify([...t.posts]);
  await expect(t.ask(async()=>'!stop-plan')).rejects.toThrow('task command');
  expect(JSON.stringify([...t.posts])).toBe(before);
});

test('losing Discord’s send response recovers the exact reply without scanning other proposals',async()=>{
  const t=await fixture();
  const outside=await proposal(t,[{text:'Unrelated'}]);
  t.send(outside.post,owner,address+'Secret');
  t.send(t.post,owner,address+'Update?');
  const api=t.api(alice); const get=api.get; const post=api.post;
  t.reads.clear();
  let sends=0;
  api.get=async(path,opts)=>{
    if(path===Routes.guildActiveThreads(guild)||path.includes('/archived')) throw new Error('Unexpected directory scan');
    return get(path,opts);
  };
  api.post=async(path,opts)=>{
    expect(path).toBe(Routes.channelMessages(t.post));
    await post(path,opts);
    sends++;
    throw new Error('Lost response');
  };
  const worker=await ForumAgent.connect(api,forum,t.now);
  const run=await forumCommand(worker,t.args,async()=> 'Recovered') as Delivery;
  expect(run.receipts[0]?.reply).toBe(t.source.messages.at(-1)?.id);
  expect((await t.ask()).receipts).toEqual([]);
  expect(sends).toBe(1);
  expect(t.reads).toEqual(new Set([t.post,t.plan,...t.tasks]));
});

test('a change beyond the visible queue invalidates the answer while totals cover the entire plan',async()=>{
  const t=await fixture('',Array.from({length:34},(_,i)=>({title:'Step '+(i+1),text:'Review'})));
  t.send(t.post,owner,address+'What is ready?');
  await expect(t.ask(async(_,prompt)=>{
    expect(prompt).toContain('"total":34');
    expect(prompt).toContain('"omitted":2');
    expect(prompt).toContain('"number":32,');
    expect(prompt).not.toContain('"number":34,');
    await t.run(publisher,'assign',t.tasks[33]!,bob);
    return 'All ready.';
  })).rejects.toThrow('changed');
  expect(t.source.messages.at(-1)?.author.id).toEqual(owner);
});

test('a different bot cannot borrow the command from a team member',async()=>{
  const t=await fixture(' workers '+alice);
  t.send(t.post,owner,'<@'+bob+'> Any progress?');
  t.reads.clear();
  await expect(forumCommand(await t.open(bob),t.args,never)).rejects.toThrow('outside the confirmed team');
  expect(t.reads).toEqual(new Set([t.post]));
});

test('the proposal remains available to discuss a finished plan with a verified report',async()=>{
  const t=await fixture('',[{text:'Write'}]);
  await t.run(alice,'claim',t.task);
  await t.run(alice,'done',t.task,'All set');
  await t.run(publisher,'report','--post',t.post,'--from',owner,'--via',inboxBot);
  const report=t.source.messages.at(-1)!;
  t.send(t.post,owner,address+'How did it end?');
  const result=await t.ask(async(_,prompt)=>{
    expect(prompt).toContain('"terminal":true');
    expect(prompt).toContain('"report":{"message":"'+report.id+'"');
    return 'The task is done.';
  });
  expect(result.receipts).toHaveLength(1);
  report.edited_timestamp='later';
  t.send(t.post,owner,address+'Check again?');
  await expect(t.ask()).rejects.toThrow();
});

test('idle checks expire and a release stop wakes the listener even with no new question',async()=>{
  const t=await fixture();
  const worker=await t.open(alice);
  const gate=await worker.snapshot()(t.plan);
  const idle=idleConversation(worker,t.source,gate)!;
  t.advance(59999);
  expect(await idle()).toBeTrue();
  t.advance(1);
  expect(await idle()).toBeFalse();
  const next=idleConversation(worker,t.source,gate)!;
  t.send(t.plan,owner,'!stop-plan',reply(t.release));
  expect(await next()).toBeFalse();
  const stale={...gate,thread:{...gate.thread,last_message_id:t.plan}};
  expect(idleConversation(worker,t.source,stale)).toBeUndefined();
});

test.each([false,true])('idle polling checks only the two heads until an addressed question arrives (wake %p)',async wake=>{
  const t=await fixture('',Array.from({length:16},(_,i)=>({text:'Review '+i})));
  const api=t.api(alice);
  const agent=await ForumAgent.connect(api,forum,t.now);
  const calls:string[]=[];
  const get=api.get;
  let onPoll=pollIdle;
  api.get=async(path,options)=>{
    calls.push(path);
    await onPoll();
    return get(path,options);
  };
  await forumCommand(agent,t.args,never);
  const initial=calls.length;
  calls.length=0;
  onPoll=async()=>{
    if (calls.length!==initial+1 || !wake) return;
    await t.run(alice,'claim',t.task);
    t.send(t.post,owner,address+'Is the plan running?');
  };
  const args=t.args.map(arg=>arg==='0'||arg==='4'?'1':arg);
  const result=await forumCommand(agent,args,async(_,prompt)=>{
    expect(wake).toBeTrue();
    expect(prompt).toContain('"phase":"running"');
    return 'Yes.';
  }) as Delivery;
  expect(calls.slice(initial,initial+2)).toEqual([Routes.channel(t.post),Routes.channel(t.plan)]);
  if (!wake) expect(calls.length).toEqual(initial+2);
  expect(result.receipts.length).toBe(wake?1:0);
});
