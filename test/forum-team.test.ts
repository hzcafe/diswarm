import { expect, test } from 'bun:test';
import { forumCommand } from '../src/forum-cli.js';
import type { inspectJoin } from '../src/forum-join.js';
import type { Respond } from '../src/forum-native.js';
import { alice, bob, carol, discord, inboxBot, other, owner, publisher } from './fixtures/forum.js';
import { phone } from './fixtures/forum-phone.js';
import { reviewFixture } from './fixtures/forum-review.js';

const settings = { bot:inboxBot,allowAnswers:true,forumQuestionOwners:{[publisher]:owner},forumPlanPublishers:[publisher] };
const member = (id:string)=>'<@'+id+'>';
const author = ' workers '+member(alice);
const team = author+' '+carol+' reviewers <@!'+bob+'>';
const task = '[{"text":"Choose a colour"}]';
const never:Respond = async ()=>{ throw new Error('Unexpected inference'); };
const argv = (command:string)=>command.split(' ').slice(2);
const start = (suffix:string,body:string)=>'!plan '+member(publisher)+suffix+'\n'+body;

async function setup(suffix=author,body=task,d=discord()) {
  const neighbor = d.create('Private','Untouched',other);
  const post = d.create('Plan task',start(suffix,body));
  const ui = phone(d,{...settings,channelId:post});
  const preview = await ui.interact('plan');
  await ui.interact(preview.press('Confirm publication'));
  const route = ['--from',owner,'--via',inboxBot,'--post',post];
  const execute = (bot:string,args:string[],reply=never)=>d.open(bot).then(agent=>forumCommand(agent,args,reply));
  const {plan,release} = await execute(publisher,['publish',...route]) as {plan:string;release:string};
  const status = ()=>d.run(alice,'plan',plan);
  const first = (await status()).tasks[0]!.id;
  const home = ()=>ui.interact('plan');
  const join = await ui.interact((await home()).press('Join plan'));
  const args = argv(join.content.split('\n').find(line=>line.startsWith('diswarm agent join '))!);
  const inspect = async (bot:string)=>await execute(bot,args) as Awaited<ReturnType<typeof inspectJoin>>;
  const show = ()=>d.run(alice,'show',first);
  const snapshot = ()=>JSON.stringify([...d.posts]);
  d.reads.clear();
  return {...d,neighbor,post,ui,preview,route,execute,plan,release,status,first,home,join,args,inspect,show,snapshot,
    [Symbol.asyncDispose]:()=>ui[Symbol.asyncDispose]() };
}

test('a forum reader can comment but cannot claim, complete or direct a restricted task',async()=>{
  await using t = await setup(' with controls'+author);
  expect(t.preview.content).toContain(member(alice));
  expect(t.join.content).toContain(member(alice));
  expect((await t.status()).team).toEqual({workers:[alice],reviewers:[]});
  const {first} = t;
  const before = await t.show();
  const message_reference = {message_id:before.revision};
  t.send(first,other,'What about turquoise?');
  t.send(first,other,'!claim');
  t.send(first,other,'!done unverified');
  t.send(first,other,'!assign '+member(bob));
  t.send(first,bob,'!claim',{message_reference});
  t.send(first,alice,'!claim',{message_reference,webhook_id:alice});
  t.send(first,alice,'!claim',{message_reference,author:{id:alice,bot:false}});
  t.send(first,alice,'!claim',{message_reference,edited_timestamp:new Date().toISOString()});
  const view = await (await t.open(bob)).snapshot()(first);
  expect(view.task).toMatchObject({state:'ready',revision:before.revision});
  expect(view.messages.some(m=>m.content==='What about turquoise?')).toBe(true);
  expect(view.accepted.size).toBe(1);
  await t.run(alice,'claim',first);
  t.send(first,alice,'!done wrong principal',{author:{id:alice,bot:false}});
  expect((await t.show()).state).toBe('claimed');
  await t.run(alice,'done',first,'Blue');
  expect(await t.show()).toMatchObject({state:'done',result:'Blue'});
  expect(t.reads.has(t.neighbor)).toBe(false);
});

test('legacy plans stay open and a pool assignment on a restricted plan keeps the team',async()=>{
  await using open = await setup('');
  open.send(open.first,other,'!claim');
  open.send(open.first,other,'!done human answer');
  expect(await open.show()).toMatchObject({state:'done',holder:other});
  await using t = await setup(team);
  await t.run(alice,'claim',t.first);
  const before = t.snapshot();
  await expect(t.run(alice,'handoff',t.first,bob)).rejects.toThrow();
  await expect(t.run(alice,'handoff',t.first,other)).rejects.toThrow();
  await expect(t.run(publisher,'assign',t.first,bob)).rejects.toThrow();
  expect(t.snapshot()).toBe(before);
  await t.run(alice,'handoff',t.first,carol);
  expect((await t.show()).assignee).toBe(carol);
  await expect(t.run(alice,'claim',t.first)).rejects.toThrow();
  await t.run(publisher,'assign',t.first);
  await expect(t.run(bob,'claim',t.first)).rejects.toThrow();
  await t.run(carol,'claim',t.first);
  await t.run(carol,'done',t.first,'Approved worker');
});

test.each([
  ' workers', ' workers '+owner,' workers '+publisher,' workers '+inboxBot,author+' '+alice,
  author+' reviewers '+alice,author+' reviewers '+inboxBot,author+' reviewers '+bob+' '+bob,
  author+' reviewers '+bob+' reviewers '+carol,author+' reviewers',author+' <@&'+bob+'>',
  ' reviewers '+bob,' workers bad',' in sample'+author
])('invalid team never falls back to an open proposal (%s)',async suffix=>{
  const d=discord();
  const channelId=d.create('Plan test',start(suffix,task));
  await using ui=phone(d,{...settings,channelId});
  const reply=await ui.interact('plan');
  expect(reply.buttons.map(b=>b.label)).not.toContain('Confirm publication');
  expect(d.posts.get(channelId)!.messages).toHaveLength(1);
});

test('an assignment outside the team is denied at first publication and for phone controls',async()=>{
  const d=discord();
  const channelId=d.create('Plan test',start(author,JSON.stringify([{text:'Choose',for:bob}])));
  await using ui=phone(d,{...settings,channelId});
  expect((await ui.interact('plan')).buttons.map(b=>b.label)).not.toContain('Confirm publication');
  await using t=await setup(' with follow-ups and controls'+team);
  const before=t.snapshot();
  const menu=await t.ui.interact((await t.home()).press('Manage 1'));
  expect(menu.content).toContain('Eligible workers · '+member(alice)+' '+member(carol));
  const assign=await t.ui.interact(menu.press('Assign'));
  const invalid=await t.ui.interact(assign.modal,owner,true,bob);
  expect(invalid.content).toContain('Eligible workers');
  expect(invalid.buttons.map(b=>b.label)).not.toContain('Confirm change');
  const modal=await t.ui.interact((await t.home()).press('Add task'));
  const add=(id:string)=>t.ui.interact(modal.modal,owner,true,{fields:{kind:'text',brief:'Write a report',assignee:id}});
  expect((await add(bob)).buttons.map(b=>b.label)).not.toContain('Confirm task');
  expect(t.snapshot()).toBe(before);
  const preview=await add(carol);
  await t.ui.interact(preview.press('Confirm task'));
  await t.execute(publisher,['serve','publish',...t.route,'--once']);
  const child=(await t.status()).tasks[1]!.id;
  await t.run(publisher,'assign',child);
  await expect(t.run(bob,'claim',child)).rejects.toThrow();
  await t.run(alice,'claim',child);
  expect((await t.run(alice,'show',child)).team).toEqual({workers:[alice,carol],reviewers:[bob]});
});

test('a worker and reviewer join from clean clients with only their permitted role and peers',async()=>{
  const d=reviewFixture();
  try {
    await using t=await setup(' at '+d.base+' for 30m with guidance and usage and follow-ups and controls'+team,task,d);
    const saved=t.snapshot();
    const authorInfo=await t.inspect(alice);
    const reviewerInfo=await t.inspect(bob);
    expect(authorInfo.commands).toHaveLength(1);
    expect(reviewerInfo.commands).toHaveLength(1);
    expect(authorInfo.commands[0]).toEndWith('--reviewer '+bob);
    expect(reviewerInfo.commands[0]).toEndWith('--by '+alice+' --by '+carol);
    const edit=argv(authorInfo.commands[0]!.replace('HARNESS','codex').replace('FILE','receipt.txt'));
    const review=argv(reviewerInfo.commands[0]!.replace('HARNESS','claude'));
    await expect(t.execute(alice,[...edit.map(v=>v===bob?carol:v),...d.repo])).rejects.toThrow('confirmed team');
    await expect(t.execute(carol,[...review.slice(0,-2),'--repo',d.second])).rejects.toThrow('confirmed team');
    await expect(t.execute(bob,[...review,'--by',other,'--repo',d.second])).rejects.toThrow('confirmed team');
    await expect(t.execute(other,[...edit,...d.repo])).rejects.toThrow('confirmed team');
    expect(t.snapshot()).toBe(saved);
    await t.execute(alice,[...edit,...d.repo],async()=>JSON.stringify({files:[{path:'receipt.txt',text:'Blue\n'}]}));
    const candidate=await t.show();
    expect(candidate.review?.reviewer).toBe(bob);
    const vote='!accept '+candidate.revision+' '+candidate.review!.hash;
    const message_reference={message_id:candidate.revision};
    for (const id of [alice,carol,other,inboxBot,publisher]) t.send(t.first,id,vote,{message_reference});
    t.send(t.first,bob,vote,{message_reference,author:{id:bob,bot:false}});
    expect((await t.show()).state).toBe('review');
    await t.execute(bob,[...review,'--repo',d.second],async()=>'APPROVE\nChecked');
    expect((await t.show()).approved?.hash).toBe(candidate.review!.hash);
    expect((await t.inspect(alice)).commands).toEqual([]);
    expect(t.reads.has(t.neighbor)).toBe(false);
  } finally { d.cleanup(); }
});

test('a mismatched reviewer cannot cause a claim, inference, submission or upload',async()=>{
  const d=reviewFixture();
  try {
    await using t=await setup(' at '+d.base+team,task,d);
    const unlisted=['work','codex','--reviewer',carol,'--path','receipt.txt','--base',d.base,'--from',publisher,...d.repo];
    const before=t.snapshot();
    let turns=0;
    const reply=async()=>{ turns++; return 'Unexpected'; };
    const ready=[...unlisted,'--ready','--request','check','--plan',t.plan,'--limit','1'];
    expect(await t.execute(alice,ready,reply)).toMatchObject({used:0,reason:'idle'});
    expect(t.snapshot()).toBe(before);
    const held=await t.run(alice,'claim',t.first,'--lease-seconds','60');
    const saved=t.snapshot();
    const claim=['--claim',held.revision];
    await expect(t.execute(alice,[...unlisted,t.first,...claim],reply)).rejects.toThrow('reviewer');
    const file=d.patch(d.seed,'receipt.txt','Blue\n');
    await expect(t.run(alice,'submit',t.first,carol,'--file',file,...claim,...d.repo)).rejects.toThrow('reviewer');
    expect(turns).toBe(0);
    expect(t.snapshot()).toBe(saved);
    expect(t.files.size).toBe(0);
  } finally { d.cleanup(); }
});

test('unlisted bots skip restricted plans without charging a pickup or starving later work',async()=>{
  await using t=await setup();
  const before=t.snapshot();
  t.reads.clear();
  await expect(t.inspect(carol)).rejects.toThrow('confirmed team');
  expect(t.reads.has(t.first)).toBe(false);
  await expect(t.run(carol,'claim',t.first)).rejects.toThrow();
  await expect(t.run(carol,'claim','--ready','--from',publisher,'--plan',t.plan,'--request','attempt')).rejects.toThrow();
  const args=['serve','work','codex','--text','--from',owner,'--via',inboxBot,'--publisher',publisher,'--after',t.neighbor,'--limit','1','--once'];
  expect(await t.execute(carol,args)).toMatchObject({events:[],unavailable:[],suspended:[]});
  expect(t.snapshot()).toBe(before);
  const second=t.create('Plan public',start('',task));
  await using ui=phone(t,{...settings,channelId:second});
  await ui.interact((await ui.interact('plan')).press('Confirm publication'));
  await t.execute(publisher,['publish','--post',second,'--from',owner,'--via',inboxBot]);
  const result=await t.execute(carol,args,async()=>'Available answer');
  expect(result).toMatchObject({events:[{post:second,count:1}],unavailable:[],suspended:[]});
  expect((await t.show()).state).toBe('ready');
  const later=t.create('Later','!task\nAnswer next',publisher);
  const claim=await t.run(carol,'claim','--ready','--from',publisher,'--request','take');
  expect(claim.id).toBe(later);
});

test('changing the team after confirmation invalidates pickup and an edited gate fails closed',async()=>{
  await using t=await setup();
  const starter=t.posts.get(t.post)!.messages[0]!;
  const original=starter.content;
  starter.content=original.replace(alice,bob);
  await expect(t.inspect(bob)).rejects.toThrow();
  starter.content=original;
  const gate=t.posts.get(t.plan)!.messages[0]!;
  gate.content=gate.content.replace(alice,bob);
  gate.edited_timestamp=new Date().toISOString();
  const before=t.snapshot();
  await expect(t.run(alice,'claim',t.first)).rejects.toThrow();
  await expect(t.run(bob,'claim',t.first)).rejects.toThrow();
  expect(t.snapshot()).toBe(before);
});

test('a natural language proposal keeps role lists outside the planner prompt across restarts',async()=>{
  const d=discord();
  const post=d.create('Plan delivery',start(' with usage'+author,'Choose a colour'));
  const route=['--from',owner,'--via',inboxBot,'--post',post];
  {
    await using ui=phone(d,{...settings,channelId:post});
    const preview=await ui.interact('plan');
    expect(preview.content).toContain(member(alice));
    await ui.interact(preview.press('Request draft'));
  }
  await forumCommand(await d.open(publisher),['publish',...route,'--planner','codex'],async(_,text)=>{
    expect(text).not.toContain(alice);
    return '[{"key":"pick","kind":"text","text":"Choose a colour"}]';
  });
  await using again=phone(d,{...settings,channelId:post});
  const card=await again.interact('plan');
  expect(card.content).toContain(member(alice));
  await again.interact(card.press('Confirm publication'));
  const {plan}=await forumCommand(await d.open(publisher),['publish',...route]) as {plan:string};
  const item=(await d.run(alice,'plan',plan)).tasks[0]!;
  await expect(d.run(bob,'claim',item.id)).rejects.toThrow();
  await d.run(alice,'claim',item.id);
  await d.run(alice,'done',item.id,'Green');
  expect((await d.run(alice,'plan',plan)).done).toBe(1);
});
