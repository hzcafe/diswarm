import { expect, test } from 'bun:test';
import { forumCommand } from '../src/forum-cli.js';
import type { inspectJoin } from '../src/forum-join.js';
import type { Respond } from '../src/forum-native.js';
import { alice, bob, carol, discord, guild, inboxBot, other, owner, publisher } from './fixtures/forum.js';
import { proposal } from './fixtures/forum-idle.js';
import { phone } from './fixtures/forum-phone.js';
import { invite, preview, settings } from './fixtures/forum-plan-answers.js';

async function fixture(suffix='') {
  const d = discord();
  const run = await proposal(d,[{text:'Choose preview'},{text:'Export'}],suffix);
  const {task,post} = run;
  const original = await preview(d,task);
  const args = invite(run);
  const join = async () => await forumCommand(await d.open(bob),['join',...args]) as Awaited<ReturnType<typeof inspectJoin>>;
  const find = (...extra:string[]) => d.run(bob,'decisions','preview','--join',...args,...extra);
  const answer = async (text:string) => {
    const question = await d.run(alice,'block',task,'Preview?');
    return d.send(task,inboxBot,'!clarify <@'+owner+'> via Inbox\n'+text,{message_reference:{message_id:question.revision}});
  };
  const ask = async (respond:Respond) => {
    const info = await join();
    const argv = info.planChat!.replace('HARNESS','claude').replace('--wait-seconds 300','--wait-seconds 0').split(' ').slice(2);
    d.send(post,owner,'<@'+bob+'> What was decided?');
    return forumCommand(await d.open(bob),argv,respond);
  };
  d.reads.clear();
  return {...d,...run,original,args,join,find,answer,ask};
}

test('another worker can recover accepted decisions from the pinned plan including archived tasks',async()=>{
  const t=await fixture();
  const neighbor=await proposal(t,[{text:'Preview'}]);
  await preview(t,neighbor.task,'Full GIF');
  const second=t.tasks[1]!;
  const newer=await preview(t,second,'Full GIF');
  const {question,answer}=t.original;
  t.send(t.task,publisher,'!clarify Forged',{message_reference:{message_id:question}});
  t.send(t.task,other,'First frame');
  t.posts.get(t.task)!.thread.thread_metadata.archived=true;
  const before=JSON.stringify([...t.posts]);
  t.reads.clear();
  expect((await t.join()).decisions).toBe('diswarm agent decisions QUERY --join '+t.args.join(' '));
  const head=await t.find('--limit','1','--by',owner);
  expect(head).toMatchObject({plan:t.plan,release:t.release,items:[{number:2,post:second,id:newer.answer}],nextBefore:newer.answer});
  const url='https://discord.com/channels/'+guild+'/'+t.task+'/';
  const tail=await t.find('--before',newer.answer);
  expect(tail).toMatchObject({items:[{number:1,archived:true,questionUrl:url+question,answerUrl:url+answer,
    answer:{text:'First frame',member:owner,author:inboxBot,creator:publisher}}],nextBefore:null,unavailable:[]});
  expect(tail.items).toHaveLength(1);
  expect((await t.find('--by',inboxBot)).items).toEqual([]);
  expect((await t.run(bob,'decisions','FIRST   frame','--join',...t.args)).items).toEqual(tail.items);
  expect(t.reads).toEqual(new Set([t.plan,t.post,...t.tasks]));
  expect(JSON.stringify([...t.posts])).toBe(before);
});

test('an invalid invitation, missing trust or overlapping scope cannot open forum search',async()=>{
  const t=await fixture(' workers <@'+alice+'> reviewers <@'+bob+'>');
  const unrelated=t.create('Elsewhere','!task');
  await expect(t.run(carol,'decisions','preview','--join',...t.args)).rejects.toThrow('outside');
  expect(t.reads).toEqual(new Set([t.post]));
  t.reads.clear();
  await expect(t.find('--post',unrelated)).rejects.toThrow();
  await expect(t.find('--from',owner)).rejects.toThrow();
  await expect(t.find('--join',t.args[0]!)).rejects.toThrow();
  await expect(t.run(bob,'decisions','preview','--via',inboxBot)).rejects.toThrow('--join');
  await expect(t.run(bob,'decisions','preview','--publisher',publisher)).rejects.toThrow('--join');
  await expect(t.run(bob,'decisions','preview','--join',t.args[0]!)).rejects.toThrow();
  expect(t.reads.size).toBe(0);
  t.posts.get(t.post)!.messages.find(m=>m.id===t.receipt)!.edited_timestamp='later';
  await expect(t.find()).rejects.toThrow();
  expect(t.reads.has(unrelated)).toBeFalse();
});

test('private history pages link the exact answers and recheck access on navigation',async()=>{
  const t=await fixture();
  for(let i=0;i<6;i++) await t.answer('@everyone <@'+other+'> '+i+'😊'.repeat(550));
  const unrelated=t.create('Unrelated','!task');
  const before=JSON.stringify([...t.posts]);
  await using ui=phone(t,{...settings,allowAnswers:false});
  const plans=await ui.interact('plans');
  t.reads.clear();
  const home=await ui.interact(plans.press('Plan 1'));
  const open=home.press('Plan decisions');
  const first=await ui.interact(open);
  expect(first.content).toContain('7 answered');
  expect(first.content).not.toContain('@everyone');
  expect(first.allowedMentions?.parse).toEqual([]);
  const second=await ui.interact(first.press('Next'));
  const last=await ui.interact(second.press('Next'));
  for(const card of [first,second,last]) {
    expect(card.content.length).toBeLessThanOrEqual(2000);
    expect(card.content.isWellFormed()).toBeTrue();
    expect(card.buttons.every(b=>!b.custom_id || b.custom_id.length<=100)).toBeTrue();
    expect(card.components?.every(row=>row.toJSON().components.length<=5)).toBeTrue();
  }
  expect(last.content).toContain('First frame');
  expect(last.buttons.filter(b=>b.url).map(b=>b.url?.split('/').at(-1))).toEqual([t.original.question,t.original.answer]);
  expect((await ui.interact(last.press('Previous'))).content).toBe(second.content);
  expect((await ui.interact(second.press('All tasks'))).content).toBe(home.content);
  expect((await ui.interact(open,other)).content).not.toContain('answered');
  expect((await ui.interact(open,owner,false)).content).not.toContain('answered');
  ui.access.member=false;
  expect((await ui.interact(last.press('Refresh'))).content).not.toContain('First frame');
  expect(t.reads.has(unrelated)).toBeFalse();
  expect(JSON.stringify([...t.posts])).toBe(before);
});

test('changed evidence is marked on the phone and excluded from the next plan answer',async()=>{
  const t=await fixture();
  t.original.example.content='Changed sample';
  expect((await t.find()).items[0]?.evidenceUnavailable).toBeTrue();
  await using ui=phone(t,settings);
  const home=await ui.interact((await ui.interact('plans')).press('Plan 1'));
  expect((await ui.interact(home.press('Plan decisions'))).content).toContain('Evidence changed or unavailable');
  await t.ask(async(_,prompt)=>{
    expect(prompt).toContain('"unavailable":1');
    expect(prompt).not.toMatch(/First frame|Changed sample/);
    return 'Evidence changed.';
  });
});

test('an archived decision is quoted with attribution and changed evidence cancels delivery',async()=>{
  const t=await fixture();
  t.posts.get(t.task)!.thread.thread_metadata.archived=true;
  t.send(t.task,other,'Unrelated commentary');
  await expect(t.ask(async(_,prompt)=>{
    expect(prompt).toContain('Which GIF preview?');
    expect(prompt).toContain('First frame');
    expect(prompt).toContain('"member":"'+owner+'"');
    expect(prompt).not.toMatch(/Unrelated commentary|Full GIF|Sample for review/);
    t.original.example.edited_timestamp='later';
    return 'First frame';
  })).rejects.toThrow('changed');
  expect(t.posts.get(t.post)!.messages.at(-1)!.author.id).toBe(owner);
});

test('even a hidden decision is rechecked during inference and the prompt stays bounded',async()=>{
  const t=await fixture();
  for(let i=0;i<9;i++) await t.answer('Selected '+i);
  await expect(t.ask(async(_,prompt)=>{
    expect(prompt).toContain('Selected 8');
    expect(prompt).toContain('"omitted":2');
    expect(prompt).not.toMatch(/First frame|Selected 0/);
    t.original.example.content='Changed';
    return 'Selected 8';
  })).rejects.toThrow('changed');
  for(let i=0;i<4;i++) await t.answer('中'.repeat(1400)+i);
  await t.ask(async(_,prompt)=>{
    expect(Buffer.byteLength(prompt)).toBeLessThan(12000);
    expect(prompt).toContain('中'.repeat(1400)+'3');
    expect(prompt).not.toContain('中'.repeat(1400)+'2');
    return 'Latest only';
  });
});
