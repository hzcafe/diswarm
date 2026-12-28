import { expect, test } from 'bun:test';
import { writingFooter } from '../src/forum-reference.js';
import { ForumAgent } from '../src/forum-agent.js';
import { forumCommand } from '../src/forum-cli.js';
import { taskBrief } from '../src/forum-brief.js';
import type { Respond } from '../src/forum-native.js';
import { alice, bob, discord, forum, inboxBot, other, owner, publisher } from './fixtures/forum.js';
import { phone } from './fixtures/forum-phone.js';
import { reviewFixture } from './fixtures/forum-review.js';

const settings = { bot:inboxBot, allowAnswers:true, forumQuestionOwners:{ [publisher]:owner }, forumPlanPublishers:[publisher] };
const header = '!plan <@'+publisher+'>';
const request = ['--text','--from',publisher,'--ready','--request','example'];

async function setup(d=discord(), options=' with usage', count=1) {
  const rows = Array.from({length:count},(_,i)=>({text:'Task '+i}));
  const neighbor = d.create('Plan unrelated',header+' with usage\nSecret',other);
  const post = d.create('Plan test',header+options+'\n'+JSON.stringify(rows));
  const ui = phone(d,{ ...settings,channelId:post });
  const preview = await ui.interact('plan');
  await ui.interact(preview.press('Confirm publication'));
  const route = ['--from',owner,'--via',inboxBot,'--post',post];
  const { plan } = await forumCommand(await d.open(publisher),['publish',...route]) as { plan:string };
  const tasks = [...d.posts.values()].filter(p=>p.thread.name.startsWith('Task '));
  const task = tasks[0]!;
  const status = async () => (await d.run(bob,'plan',plan)).workers;
  const button = async () => (await ui.interact('plan')).press('Workers & usage');
  const panel = async () => ui.interact(await button());
  const args = ['work','codex',...request,'--plan',plan,'--limit','1'];
  const work = async (respond:Respond) => forumCommand(await d.open(alice),args,respond);
  return { ...d, post, preview, neighbor, ui, task, tasks, plan, route, status, args, work, panel, button,
    [Symbol.asyncDispose]:()=>ui[Symbol.asyncDispose]() };
}

test('the plan preview discloses public counts. Recovery reads the landed reply once, without another task write or prompt',async () => {
  await using t = await setup(discord(),' for 30m with guidance and usage');
  expect(t.preview.content).toContain('public token counts');
  expect(t.posts.get(t.post)!.messages[1]!.content).toContain('Public worker');
  expect((await t.panel()).content).toContain('No claims yet');
  const transport = t.api(alice); const send = transport.post;
  transport.post = async (...args) => {
    await send(...args);
    throw new Error('Lost response');
  };
  const worker = await ForumAgent.connect(transport,forum,t.now);
  const text = 'A'.repeat(1994 - writingFooter('0'.repeat(64)).length);
  await forumCommand(worker,t.args,async (_,prompt,signal,options) => {
    expect(prompt).not.toContain('turns measured');
    expect((await t.status()).participants[0]).toMatchObject({id:alice,held:1});
    for (const n of [100,1234,1234,115,-1,NaN,3.2,Infinity]) options?.observe?.(n);
    return text;
  });
  const reply = t.task.messages.at(-1)!;
  const task = await t.run(bob,'show',t.task.thread.id);
  expect(task.result).toBe(text);
  expect(reply.content).toBe('!done '+text+writingFooter(task.writtenInputs!));
  expect(reply.content).toHaveLength(2000);
  expect(reply.attachments).toHaveLength(0);
  expect(reply.embeds).toEqual([{description:'-# Codex · 1234 tokens · 1/1 turns measured'}]);
  const saved = JSON.stringify([...t.posts]);
  t.reads.clear();
  const control = await t.button();
  await using fresh = phone(t,{...settings,channelId:t.post});
  const card = await fresh.interact(control);
  expect(card.allowedMentions).toEqual({parse:[]});
  expect(card.content).toContain('1,234 tokens');
  expect(card.content).toContain('/'+t.task.thread.id+'/'+reply.id);
  expect(card.content).toContain('sample <t:');
  expect((await fresh.interact(card.press('Refresh'))).content).toBe(card.content);
  expect((await fresh.interact(card.press('All tasks'))).content).toContain('1/1 done');
  expect(await t.status()).toMatchObject({reporting:true,totals:{tokens:1234,measured:1,missing:0},
    participants:[{id:alice,held:0,claims:1,work:1,reviews:0,codex:1234,lastSample:reply.id}]});
  await t.work(async ()=>{ throw new Error('Unexpected inference'); });
  expect(t.reads.has(t.neighbor)).toBeFalse();
  expect(JSON.stringify([...t.posts])).toBe(saved);
});

test('existing plans expose participation without requesting or accepting usage',async () => {
  await using t = await setup(discord(),'');
  expect(t.preview.content).not.toContain('public token counts');
  await t.work(async (_,prompt,signal,options) => {
    expect(options?.observe).toBeUndefined();
    return 'Done';
  });
  const reply = t.task.messages.at(-1)!;
  expect(reply.embeds).toEqual([]);
  reply.embeds = [{description:'-# Codex · 987 tokens · 1/1 turns measured'}];
  expect((await t.status()).totals.tokens).toBeUndefined();
  const card = await t.panel();
  expect(card.content).toContain('<@'+alice+'>');
  expect(card.content).toContain('reporting is off');
  expect(card.content).not.toContain('987 tokens');
});

test('unmeasured results stay unknown. Duplicates, link previews, unrelated and malformed reports never inflate totals',async () => {
  await using t = await setup();
  await t.work(async ()=>'Finished');
  const reply = t.task.messages.at(-1)!;
  const description = '-# Claude Code · 987 tokens · 1/1 turns measured';
  const valid = {type:'rich',description,flags:0};
  const duplicate = t.send(t.task.thread.id,alice,reply.content,{embeds:[valid],message_reference:reply.message_reference});
  t.send(t.task.thread.id,bob,'comment',{embeds:[valid]});
  for (const embeds of [[],[valid,valid],[{...valid,type:'link'}],[{...valid,url:'https://example.org'}],
    [{description:description.replace('1/1','2/1')}],[{description:description+' trailing'}]]) {
    reply.embeds = embeds;
    const {totals} = await t.status();
    expect(totals.tokens).toBeUndefined();
    expect(totals).toMatchObject({replies:1,missing:1,measured:0});
  }
  expect((await t.panel()).content).toContain('No measurements');
  reply.embeds = [valid];
  expect((await t.status()).totals.tokens).toBe(987);
  reply.edited_timestamp = 'edited';
  expect((await t.status()).totals.lastSample).toBe(duplicate.id);
  duplicate.webhook_id = 'webhook';
  expect((await t.status()).totals.tokens).toBeUndefined();
});

test('a worker question and the next reply share one timeline without embedding the usage text in a prompt',async () => {
  await using t = await setup();
  await t.work(async (h,p,s,options) => {
    options?.observe?.(55);
    return '!block {"question":"Which preview?","options":["Still","GIF"]}';
  });
  const message = t.task.messages.at(-1)!;
  expect((await t.status()).totals.tokens).toBe(55);
  const agent = await t.open(alice);
  const view = () => agent.snapshot()(t.task.thread.id);
  message.embeds.push({description:'Unexpected detail'});
  await expect(taskBrief(await view(),{})).rejects.toThrow('non-text');
  message.embeds.pop();
  await using inbox = phone(t,settings);
  const choose = await inbox.interact((await inbox.interact()).press('Answer 1'));
  const card = await inbox.interact(...choose.select('Still'));
  await inbox.interact(card.press('Post answer'));
  await forumCommand(agent,[...t.args.slice(0,-1),'2'],async (_,prompt) => {
    expect(prompt).toContain('Which preview?');
    expect(prompt).not.toContain('turns measured');
    return 'Still.';
  });
  expect((await t.status()).totals).toMatchObject({tokens:55,missing:1,replies:2});
});

const patch = (text:string) => JSON.stringify({files:[{path:'receipt.txt',text}]});

function retry(first:string, next:string, counts:number[]):Respond {
  let attempt = 0;
  return async (_,prompt,signal,options) => {
    expect(prompt).not.toContain('turns measured');
    options?.observe?.(counts[attempt] ?? 0);
    return attempt++ === 0 ? first : next;
  };
}

test('format retries, a rejected patch and the final review are attributed to the sender on each accepted reply',async () => {
  const d = reviewFixture();
  try {
    await using t = await setup(d,' at '+d.base+' with usage');
    const common = ['--ready','--from',publisher,'--plan',t.plan,'--base',d.base,'--retry-format'];
    const author = ['work','codex',...common,...d.repo,'--reviewer',bob,'--path','receipt.txt','--request'];
    const reviewer = ['review','claude',...common,'--by',alice,'--repo',d.second];
    await forumCommand(await d.open(alice),[...author,'one'],retry('{"files":[{"path":"receipt.txt","text":"partial',patch('red'),[13,19]));
    expect((await t.status()).participants).toMatchObject([{id:alice,work:1,tokens:32,held:0},{id:bob,awaiting:1,reviews:0}]);
    const rejected = retry('CHANGES','CHANGES\nWrong shade.',[0,31]);
    expect(await forumCommand(await d.open(bob),reviewer,rejected)).toMatchObject({state:'ready'});
    expect((await t.panel()).content).toContain('3/4 turns measured');
    await forumCommand(await d.open(alice),[...author,'two'],retry(patch('blue'),'', [51]));
    await forumCommand(await d.open(bob),reviewer,retry('APPROVE\nBlue.','',[79]));
    const status = await t.status();
    expect(status.totals).toMatchObject({tokens:193,measured:5,turns:6,replies:4,missing:0});
    expect(status.participants).toMatchObject([{id:alice,codex:83,claims:2,work:2},{id:bob,claude:110,reviews:2,awaiting:0}]);
    expect((await t.panel()).content).toContain('5/6 turns measured');
    expect((await t.run(alice,'show',t.task.thread.id)).state).toBe('done');
  } finally { d.cleanup(); }
});

test('the private worker list is scoped to this plan on every click, including pagination and mid-read access loss',async () => {
  await using t = await setup(discord(),' with usage',6);
  for (const [i,task] of t.tasks.entries()) {
    const id = String(BigInt(alice)+BigInt(i));
    t.send(task.thread.id,id,'!claim',{author:{id,bot:false}});
    t.send(task.thread.id,id,'!done Manual',{author:{id,bot:false},embeds:[{description:'-# Codex · 123 tokens · 1/1 turns measured'}]});
  }
  const button = await t.button();
  const card = await t.ui.interact(button);
  expect(card.content).toContain('6 participants');
  expect(card.content).toContain('Page 1/2');
  expect(card.content).toContain('No measurements');
  const next = await t.ui.interact(card.press('Next'));
  expect(next.content).toContain('Page 2/2');
  expect(next.content).not.toContain('<@'+alice+'>');
  expect((await t.ui.interact(next.press('Previous'))).content).toBe(card.content);
  const revoked = async () => t.ui.interact(next.press('Refresh'));
  const publicClick = await t.ui.interact(button,owner,false);
  const otherOrigin = await t.ui.interact(button,owner,true,{channelId:t.plan});
  const forwarded = await t.ui.interact(button,other);
  t.beforeRead.set(t.task.thread.id,()=>{ t.ui.access.member=false; });
  for (const response of [publicClick,otherOrigin,forwarded,await revoked()]) {
    expect(response.content).not.toContain('participants');
    expect(response.buttons).toEqual([]);
  }
});

test('draft and confirmation bind the sharing choice, with planning separate from task measurement',async () => {
  const d = discord();
  const post = d.create('Plan',header+' with usage\nWrite a greeting');
  await using ui = phone(d,{...settings,channelId:post});
  const draft = await ui.interact('plan');
  expect(draft.content).toContain('public token counts');
  await ui.interact(draft.press('Request draft'));
  const role = ['serve','publish','--once','--post',post,'--from',owner,'--via',inboxBot,'--planner','claude'];
  await forumCommand(await d.open(publisher),role,async (_,p,s,options)=>{
    expect(options?.observe).toBeUndefined();
    return '[{"key":"hello","text":"Write a greeting"}]';
  });
  const confirmation = await ui.interact('plan');
  expect(confirmation.content).toContain('public token counts');
  const control = confirmation.press('Confirm publication');
  d.posts.get(post)!.messages[0]!.content = header+'\nWrite a greeting';
  expect((await ui.interact(control)).content).not.toContain('confirmed');
  expect(await forumCommand(await d.open(publisher),role,async ()=>{ throw new Error('Unexpected draft'); }))
    .toMatchObject({events:[]});
  expect(d.posts.size).toBe(1);
});
