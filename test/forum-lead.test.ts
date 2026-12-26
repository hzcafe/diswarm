import {expect, test} from 'bun:test';
import {Routes} from 'discord.js';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {prepareDiscordPayload} from '../src/components.js';
import {ForumAgent} from '../src/forum-agent.js';
import {forumCommand} from '../src/forum-cli.js';
import type {Respond} from '../src/forum-native.js';
import {serviceScan} from '../src/forum-service.js';
import {sessionCard} from '../src/render.js';
import {alice,bob,carol,discord,forum,inboxBot,other,owner,publisher} from './fixtures/forum.js';
import {reply} from './fixtures/forum-discussion.js';
import {phone} from './fixtures/forum-phone.js';
import {reviewFixture} from './fixtures/forum-review.js';

const tag = '700000000000000001';
const extra = '700000000000000002';
const settings = ['--inbox',owner,'--via',inboxBot,'--tag',tag];
const route = ['--direct','--from-bot',publisher,...settings,'--limit','2','--once'];
const writer = ['serve','work','codex','--text'];
const listen = ['serve','listen','claude',...route];
const work = [...writer,...route];
const named = ['Preview','Choose a frame.','--for',alice,...settings];
const empty = {events:[],unavailable:[],suspended:[]};
const answer = async ()=>'Still.';
const denied = async ()=>{throw new Error('Unexpected inference');};
type Board = ReturnType<typeof discord>;

function prepare(d:Board=discord()) {
  d.tags.push({id:tag,name:'Build'},{id:extra,name:'Elsewhere'});
  return d;
}

async function run(d:Board,actor:string,args:string[],respond:Respond=denied) {
  return forumCommand(await d.open(actor),args,respond);
}

const worked = (post:string)=>({...empty,events:[{post,action:'work',used:1,count:1}]});

test('an explicitly trusted lead can publish a named task or open it to the tagged pool',async()=>{
  const d = prepare();
  const after = d.create('Earlier','!task');
  const mine = await d.run(publisher,'create',...named);
  const pool = await d.run(publisher,'create','Open','Choose a color.',...settings,'--request','open');
  const colleague = await d.run(publisher,'create','Theirs','Work.',...settings,'--for',bob);
  const unmarked = await d.run(publisher,'create',...named.slice(0,-2));
  const foreign = await d.run(bob,'create',...named);
  const scope = ['--after',after];
  d.reads.clear();
  expect(await run(d,alice,[...writer,'--direct','--tag',tag,'--from',publisher,'--once','--limit','2',...scope])).toEqual(empty);
  expect(await run(d,alice,[...work,...scope],answer)).toEqual(worked(mine.id));
  expect(await run(d,alice,[...work,'--pool',...scope],answer)).toEqual(worked(pool.id));
  expect(await run(d,alice,[...work,'--pool',...scope])).toEqual(empty);
  for (const id of [unmarked.id,foreign.id,after]) expect(d.reads.has(id)).toBeFalse();
  expect(d.posts.get(colleague.id)!.messages).toHaveLength(1);
  expect(await d.run(publisher,'create','Open','Choose a color.',...settings,'--request','open')).toMatchObject({id:pool.id,state:'done'});
});

test('lead routes reject incomplete or conflicting identities before opening any post',async()=>{
  const d = prepare();
  const {id} = await d.run(publisher,'create',...named);
  const base = [...work,'--post',id];
  d.reads.clear();
  for (const flag of ['--via','--inbox','--tag','--from-bot','--direct']) {
    const args = [...base];
    args.splice(args.indexOf(flag),flag==='--direct'?1:2);
    await expect(run(d,alice,args)).rejects.toThrow();
  }
  for (const more of [['--tag',extra],['--join','url'],['--publisher',carol],['--from',owner],['--from-bot',carol],['--via',carol],['--inbox',other]])
    {await expect(run(d,alice,[...base,...more])).rejects.toThrow();}
  for (const actor of [publisher,inboxBot,owner]) await expect(run(d,actor,base)).rejects.toThrow();
  for (const flag of [publisher,owner]) await expect(run(d,alice,base.map(v=>v===flag ? inboxBot : v))).rejects.toThrow();
  for (const actor of [publisher,inboxBot,owner]) {await expect(run(d,bob,
    ['serve','review','codex',...route,'--post',id,'--by',actor,'--base','1'.repeat(40)])).rejects.toThrow();}
  expect(d.reads.size).toBe(0);
});

test('a lead can restart after creating an inert draft and the active worker wakes only on activation',async()=>{
  const d = prepare();
  const api=d.api(publisher); const send=api.post;
  api.post = async (path,options)=>{
    if (path!==Routes.threads(forum)) throw new Error('Disconnected');
    return send(path,options);
  };
  const args = [...named,'--request','launch'];
  await expect(forumCommand(await ForumAgent.connect(api,forum,d.now),['create',...args])).rejects.toThrow();
  const [post] = d.posts.keys();
  const scan = serviceScan({agent:await d.open(alice),id:'work',arg:'codex',
    values:{direct:true,text:true,limit:'2','from-bot':publisher,inbox:owner,via:inboxBot,tag:[tag],post},respond:answer});
  expect(await scan()).toEqual(empty);
  expect((await d.run(publisher,'create',...args)).id).toBe(post!);
  expect(await scan()).toEqual(worked(post!));
  expect(await scan()).toEqual(empty);
  expect((await d.run(publisher,'create',...args))).toMatchObject({id:post!,state:'done'});
  expect(d.posts.size).toBe(1);
});

test('a lead cannot route an edited, relayed, misdirected or changed request through a trusted tag',async()=>{
  const d = prepare();
  const after = d.create('Earlier','!task');
  const make = async (key:string)=>{
    const {id} = await d.run(publisher,'create',...named,'--request',key);
    return d.posts.get(id)!;
  };
  const changed = await make('changed');
  changed.thread.name='Changed';
  (await make('tags')).thread.applied_tags=[tag,extra];
  const header = await make('header');
  header.messages[1]!.content=header.messages[1]!.content.replace('<@'+alice+'> ','');
  const forwarded = await make('forwarded');
  forwarded.messages[0]!.message_reference={message_id:after,type:1};
  const unanchored = await make('unanchored');
  delete unanchored.messages[1]!.message_reference;
  (await make('relay')).messages[0]!.webhook_id=publisher;
  (await make('edited')).messages[1]!.edited_timestamp=new Date().toISOString();
  (await make('actor')).messages[0]!.author.bot=false;
  (await make('reply')).messages[1]!.author.bot=false;
  (await make('authority')).messages[1]!.content='!task <@'+alice+'> via <@'+inboxBot+'> ask <@'+other+'>';
  const simple = await d.run(publisher,'create',...named);
  d.posts.get(simple.id)!.messages[0]!.author.bot=false;
  await d.run(publisher,'create',...named.map(v=>v===owner?other:v));
  await d.run(publisher,'create',...named.map(v=>v===inboxBot?carol:v));
  await d.run(publisher,'create','No owner','Brief','--tag',tag,'--for',alice);
  expect(await run(d,alice,[...work,'--pool','--after',after])).toEqual(empty);
  for (const {messages} of d.posts.values()) expect(messages.some(m=>m.author.id===alice)).toBeFalse();
});

test('session links and plan children never enter a trusted lead queue',async()=>{
  const d = prepare();
  const after = d.create('Cutoff','!task');
  const {id} = await d.run(publisher,'create',...named,'--request','linked');
  const card = sessionCard({label:'Session',cwd:'/private',threadId:'t',channelId:id,parentThreadId:null,initialTurnId:null,checkpoint:null});
  d.send(id,inboxBot,'',{components:JSON.parse(JSON.stringify(prepareDiscordPayload(card).payload.components))});
  const plan = d.create('Plan','!plan',publisher);
  const child = d.create('Child','!task <@'+alice+'> via <@'+inboxBot+'> ask <@'+owner+'> under <#'+plan+'>\nBrief',publisher);
  d.posts.get(child)!.thread.applied_tags=[tag];
  d.reads.clear();
  const scan = serviceScan({agent:await d.open(alice),id:'work',arg:'codex',
    values:{direct:true,text:true,limit:'2','from-bot':publisher,inbox:owner,via:inboxBot,tag:[tag],after},respond:denied});
  for (let i=0;i<4;i++) expect(await scan()).toEqual(empty);
  expect(d.reads.has(plan)).toBeFalse();
  expect(d.posts.get(id)?.messages).toHaveLength(3);
  expect(d.posts.get(child)?.messages).toHaveLength(1);
});

test('the delegated member answers from their Inbox and can ask both bots about the reviewed result',async()=>{
  const fixture = reviewFixture();
  using d = {...fixture,[Symbol.dispose]:fixture.cleanup};
  prepare(d);
  const args = [...named,'--request','verify','--project','sample'];
  const {id} = await d.run(publisher,'create',...args);
  const dependent = await d.run(publisher,'create','Follow','Use the answer.','--project','sample','--needs',id,
    '--for',carol,'--request','follow',...settings);
  const scope = [...route,'--project','sample','--base',d.base];
  const author = ['serve','work','codex',...scope,...d.repo,'--path','receipt.txt','--reviewer',bob];
  const current = [...author,'--post',id];
  const peer = ['serve','review','claude',...scope,'--repo',d.second,'--by',alice,'--post',id];
  const rows = d.posts.get(id)!.messages;
  const decision = {question:'Which preview?',options:['First frame','Last frame']};
  expect(await run(d,alice,current,async ()=>JSON.stringify(decision))).toEqual(worked(id));
  expect(await run(d,carol,[...author,'--post',dependent.id])).toEqual(empty);
  await using wrong = phone(d,{bot:inboxBot,allowAnswers:true,forumQuestionOwners:{[publisher]:other}});
  expect((await wrong.interact()).content).not.toContain('Which preview?');
  await using ui = phone(d,{bot:inboxBot,allowAnswers:true,forumQuestionOwners:{[publisher]:owner}});
  const detail = await ui.interact((await ui.interact()).press('Answer 1'));
  const preview = await ui.interact(...detail.select('First frame'));
  const confirmation = preview.press('Post answer');
  for (let i=0;i<2;i++) expect((await ui.interact(confirmation)).content).toContain('Answer posted');
  expect(rows.filter(m=>m.content.startsWith('!clarify'))).toHaveLength(1);
  const output = await run(d,alice,current,async (_,prompt)=>{
    expect(prompt).toContain('First frame');
    expect(prompt).toContain('Choose a frame.');
    return JSON.stringify({files:[{path:'receipt.txt',text:'first\n'}]});
  });
  expect(output).toMatchObject({events:[{action:'limit',post:id,used:2}]});
  const patch = rows.at(-1)!;
  expect(await run(d,bob,peer,async (_,prompt)=>{
    expect(prompt).toContain('+first');
    expect(prompt).toContain('First frame');
    return 'APPROVE\nFirst frame matches.';
  })).toMatchObject({events:[{action:'review',post:id}]});
  const verdict = rows.at(-1)!;
  const child = await run(d,carol,[...author,'--post',dependent.id],async (_,prompt)=>{
    expect(JSON.parse(prompt.split('\n').at(-1)!).files).toEqual([{path:'receipt.txt',text:'first\n'}]);
    return JSON.stringify({files:[{path:'receipt.txt',text:'first verified\n'}]});
  });
  expect(child).toEqual(worked(dependent.id));
  const secondReview = peer.map(v=>v===id?dependent.id:v===alice?carol:v);
  expect(await run(d,bob,secondReview,async (_,prompt)=>{
    expect(prompt).toContain('+first verified');
    return 'APPROVE\nConfirmed.';
  })).toMatchObject({events:[{action:'review',post:dependent.id}]});
  const checkout = await d.checkout(carol,dependent.id);
  expect(checkout.prerequisites[0]?.message).toBe(patch.id);
  expect(readFileSync(join(checkout.cwd,'receipt.txt'),'utf8')).toBe('first verified\n');
  d.send(id,publisher,'Do not loop',reply(patch.id));
  d.send(id,other,'Unrelated member',reply(verdict.id));
  const discussion = [...listen,'--post',id];
  for (const actor of [alice,bob]) expect(await run(d,actor,discussion)).toEqual(empty);
  for (const [actor,anchor] of [[alice,patch],[bob,verdict]] as const) {
    const question = d.send(id,owner,'What did we select?',reply(anchor.id));
    expect(await run(d,actor,discussion,async (_,prompt)=>{
      expect(prompt).toContain('First frame');
      expect(prompt).not.toMatch(/Do not loop|Unrelated member|Starter SHA-256|Task request ·/);
      return 'First frame.';
    })).toMatchObject({events:[{action:'listen',post:id,used:1}]});
    expect(rows.at(-1)?.message_reference?.message_id).toBe(question.id);
    expect(await run(d,actor,discussion)).toEqual(empty);
  }
  expect(await d.run(publisher,'create',...args)).toMatchObject({id,state:'done'});
});

test('a retitled keyed request cannot receive a late answer and can recover its claim if restored',async()=>{
  const d = prepare();
  const {id} = await d.run(publisher,'create',...named,'--request','title');
  const {thread,messages} = d.posts.get(id)!;
  const args = [...work,'--post',id];
  const outcome = await run(d,alice,args,async ()=>{
    thread.name='Changed';
    return 'Do not deliver';
  });
  expect(outcome).toEqual({...empty,unavailable:[id]});
  expect(messages.at(-1)?.content).toStartWith('!claim ');
  expect(await run(d,alice,args)).toEqual(empty);
  thread.name='Preview';
  expect(await run(d,alice,args,answer)).toEqual(worked(id));
  expect(messages.filter(m=>m.content.startsWith('!claim '))).toHaveLength(1);
});

test('a mismatched lead delegation cannot open the history of a prerequisite',async()=>{
  const d = prepare();
  const parent = d.create('Separate','!task',other);
  for (const flags of [[],['--request','dependency']]) {
    const {id} = await d.run(publisher,'create',...named.map(v=>v===owner?other:v),'--needs',parent,...flags);
    d.reads.clear();
    expect(await run(d,alice,[...work,'--post',id])).toEqual(empty);
    expect(d.reads.has(parent)).toBeFalse();
  }
});
