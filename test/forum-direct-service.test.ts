import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { forumCommand } from '../src/forum-cli.js';
import type { Respond } from '../src/forum-native.js';
import { serviceScan } from '../src/forum-service.js';
import { alice, bob, carol, discord, inboxBot, other, owner, publisher } from './fixtures/forum.js';
import { phone } from './fixtures/forum-phone.js';
import { reviewFixture } from './fixtures/forum-review.js';

type Board = ReturnType<typeof discord>;
const direct = ['--direct','--from',owner,'--limit','2','--once'];
const writer = ['serve','work','codex',...direct,'--text'];
const assigned = '!task <@'+alice+'>';
const empty = {events:[],unavailable:[],suspended:[]};
const edit:Respond = async (h,prompt)=>{
  expect(h).toBe('claude');
  expect(prompt).toContain('Aqua');
  return JSON.stringify({files:[{path:'receipt.txt',text:'aqua\n'}]});
};
const reject = async ()=>'CHANGES\nUse lowercase and an LF.';
const unexpected = async ()=>{ throw new Error('Unexpected model dispatch'); };

async function run(d:Board, bot:string, args:string[], respond:Respond=unexpected) {
  return forumCommand(await d.open(bot),args,respond);
}

test('only standalone tasks from the chosen member reach the named worker, including later assignments',async ()=>{
  const d = discord();
  const after = d.create('Too early',assigned);
  const outside = d.create('Other',assigned,other);
  const foreign = d.create('Elsewhere',assigned,owner,{parent:other});
  const archived = d.create('Archive',assigned,owner,{archived:true});
  const chat = d.create('Chat','Personal chat');
  const plan = d.create('Plan example','!plan <@'+publisher+'>');
  const edited = d.create('Edited',assigned);
  d.posts.get(edited)!.messages[0]!.edited_timestamp = new Date().toISOString();
  const elsewhere = d.create('Other worker','!task <@'+bob+'>');
  const code = d.create('Code',assigned+' in sample');
  const pool = d.create('Pool','!task\nPick a color.');
  const post = d.create('Assigned',assigned+'\nChoose a frame.');
  for (const id of [chat,plan,edited]) d.beforeRead.set(id,()=>{ throw new Error('Read unrelated history'); });
  const titles:string[] = [];
  const respond:Respond = async (_,prompt)=>{
    titles.push(JSON.parse(prompt.split('\n').at(-1)!).title);
    return 'First frame';
  };
  const scan = serviceScan({agent:await d.open(alice),id:'work',arg:'codex',respond,
    values:{direct:true,from:[owner],limit:'2',text:true,after}});
  expect(await scan()).toEqual({...empty,events:[{post,action:'work',count:1,used:1}]});
  for (const id of [after,outside,foreign,archived]) expect(d.reads.has(id)).toBeFalse();
  expect(await scan()).toEqual(empty);
  d.reads.clear();
  expect(await scan()).toEqual(empty);
  expect(d.reads.size).toBe(0);
  d.send(pool,owner,'!assign <@'+alice+'>');
  expect(await scan()).toEqual({...empty,events:[{post:pool,action:'work',count:1,used:1}]});
  expect(titles).toEqual(['Assigned','Pool']);
  for (const id of [elsewhere,code,chat,plan,edited]) expect(d.posts.get(id)!.messages).toHaveLength(1);
  expect(await run(d,alice,[...writer,'--after',after])).toEqual(empty);
});

function fixture() {
  const d = reviewFixture();
  const post = d.create('Receipt',assigned+' in sample via <@'+inboxBot+'>\nSet the receipt color.');
  const scope = [...direct,'--post',post,'--project','sample','--base',d.base];
  const author = ['serve','work','claude',...scope,...d.repo,'--path','receipt.txt','--reviewer',bob];
  const reviewer = ['serve','review','codex',...scope,'--repo',d.second,'--by',alice];
  return {...d,post,author,reviewer,messages:d.posts.get(post)!.messages,[Symbol.dispose]:d.cleanup};
}

test('an assigned author questions the member, reclaims on restart and passes the patch to the independent reviewer',async ()=>{
  using d = fixture();
  const {post,author,reviewer,messages} = d;
  const question = {question:'Which color?',options:['Aqua','Teal']};
  expect(await run(d,alice,author,async ()=>JSON.stringify(question))).toEqual({...empty,events:[{post,action:'work',count:1,used:1}]});
  expect(await run(d,bob,reviewer)).toEqual(empty);
  expect(await run(d,alice,author)).toEqual(empty);
  await using ui = phone(d,{bot:inboxBot,allowAnswers:true});
  const detail = await ui.interact((await ui.interact()).press('Answer 1'));
  const preview = await ui.interact(...detail.select('Aqua'));
  const confirm = preview.press('Post answer');
  expect((await ui.interact(confirm)).content).toContain('Answer posted');
  expect((await ui.interact(confirm)).content).toContain('Answer posted');
  expect(messages.filter(m=>m.content.startsWith('!clarify'))).toHaveLength(1);
  expect(await run(d,alice,author,edit)).toEqual({...empty,events:[{post,action:'limit',count:1,used:2}]});
  const patch = messages.at(-1)!;
  expect(await run(d,carol,reviewer)).toEqual(empty);
  expect(await run(d,bob,[...reviewer.slice(0,-1),carol])).toEqual(empty);
  expect(await run(d,bob,reviewer,async (_,prompt)=>{
    expect(prompt).toContain('+aqua');
    return 'APPROVE\nCorrect color.';
  })).toEqual({...empty,events:[{post,action:'review',count:1,used:1}]});
  expect(await run(d,bob,reviewer)).toEqual(empty);
  const built = await d.checkout(bob,await d.code(post));
  expect(built.prerequisites[0]?.message).toBe(patch.id);
  expect(readFileSync(join(built.cwd,'receipt.txt'),'utf8')).toBe('aqua\n');
});

test('direct roles reject ambiguous authority, mixed plan routes and duplicate limits before scanning',async ()=>{
  const d = discord();
  const post = d.create('Task',assigned);
  const pin = [...writer,'--post',post];
  for (const args of [['--after',post],['--publisher',publisher],['--via',inboxBot],['--from',other],['--limit','1'],['--join','url']])
    {await expect(run(d,alice,[...pin,...args])).rejects.toThrow();}
  await expect(run(d,alice,['serve','work','codex','--text','--from',owner,'--post',post,'--limit','1','--once'])).rejects.toThrow();
  await expect(run(d,owner,pin)).rejects.toThrow();
  await expect(run(d,alice,['serve','listen','codex',...direct,'--post',post,'--text'])).rejects.toThrow();
  expect(d.reads.size).toBe(0);
});

test('a rejection requeues the assigned bot and both restart limits follow the post, even after another rejection',async ()=>{
  using d = fixture();
  const {post,author,reviewer} = d;
  for (const [index,text] of ['AQUA','Aqua'].entries()) {
    const used = index+1;
    const action = (name:string)=>used===2 ? 'limit' : name;
    const propose = async ()=>JSON.stringify({files:[{path:'receipt.txt',text}]});
    expect(await run(d,alice,author,propose)).toEqual({...empty,events:[{post,action:action('work'),count:1,used}]});
    expect(await run(d,bob,reviewer,reject)).toEqual({...empty,events:[{post,action:action('review'),count:1,used}]});
  }
  const limit = {...empty,events:[{post,action:'limit',count:0,used:2}]};
  expect(await run(d,alice,author)).toEqual(limit);
  const more = author.map(arg=>arg==='2' ? '3' : arg);
  expect(await run(d,alice,more,async ()=>JSON.stringify({files:[{path:'receipt.txt',text:'aqua\n'}]})))
    .toEqual({...empty,events:[{post,action:'limit',count:1,used:3}]});
  expect(await run(d,bob,reviewer)).toEqual(limit);
  expect(d.messages.filter(m=>m.content.startsWith('!accept'))).toHaveLength(0);
});

test('a withdrawn assignment invalidates in-flight work, then the replacement bot completes it',async ()=>{
  const d = discord();
  const post = d.create('Switch',assigned);
  const args = [...writer,'--post',post];
  expect(await run(d,alice,args,async ()=>{
    d.send(post,owner,'!assign <@'+carol+'>');
    return 'stale result';
  })).toEqual({...empty,unavailable:[post]});
  expect(await run(d,alice,args)).toEqual(empty);
  expect(await run(d,carol,args,async ()=>'replacement')).toEqual({...empty,events:[{post,action:'work',used:1,count:1}]});
  const results = d.posts.get(post)!.messages.filter(m=>m.content.startsWith('!done'));
  expect(results).toHaveLength(1);
  expect(results[0]?.content).toContain('replacement');
});

test('a waiting task wakes on prerequisite completion, while an exhausted worker stays quiet',async ()=>{
  const d = discord();
  const parent = d.create('Before','!task <@'+bob+'>');
  const post = d.create('After',assigned+' after <#'+parent+'>');
  const scan = serviceScan({agent:await d.open(alice),id:'work',arg:'codex',respond:async (_,prompt)=>{
    expect(prompt).toContain('aqua');
    return 'Finished';
  },values:{text:true,direct:true,from:[owner],post,limit:'1'}});
  expect(await scan()).toEqual(empty);
  expect(await run(d,bob,[...writer,'--post',parent],async ()=>'aqua')).toMatchObject({events:[{post:parent,used:1}]});
  expect(await scan()).toEqual({...empty,events:[{post,action:'limit',used:1,count:1}]});
  d.reads.clear();
  expect(await scan()).toEqual(empty);
  expect(d.reads.size).toBe(0);
});

test('an unavailable post is suspended independently and a new assignment still runs',async ()=>{
  const d = discord();
  const after = d.create('Earlier','Older');
  const post = d.create('Unavailable',assigned);
  d.beforeRead.set(post,()=>{throw new Error('Unavailable');});
  const scan = serviceScan({agent:await d.open(alice),id:'work',arg:'codex',respond:async ()=>'OK',
    values:{text:true,direct:true,from:[owner],after,limit:'2'}});
  for (let i=0;i<2;i++) expect(await scan()).toEqual({...empty,unavailable:[post]});
  const healthy = d.create('Next',assigned);
  expect(await scan()).toEqual({events:[{post:healthy,action:'work',count:1,used:1}],unavailable:[post],suspended:[post]});
  d.reads.clear();
  expect(await scan()).toEqual({...empty,suspended:[post]});
  expect(d.reads.has(post)).toBeFalse();
});

test('a missing local base and a mismatched project never claim the task',async ()=>{
  using d = fixture();
  const {post,author,base} = d;
  expect(await run(d,alice,author.map(arg=>arg==='sample' ? 'alternate' : arg))).toEqual(empty);
  expect(await run(d,alice,author.map(arg=>arg===base ? 'f'.repeat(40) : arg))).toEqual({...empty,unavailable:[post]});
  expect(d.messages).toHaveLength(1);
});

test('lease expiry wakes the worker without a new Discord message',async ()=>{
  const d = discord();
  const post = d.create('Lease',assigned);
  await d.run(alice,'claim',post,'--lease-seconds','30');
  const scan = serviceScan({agent:await d.open(alice),id:'work',arg:'codex',respond:async ()=>'Done',
    values:{text:true,direct:true,from:[owner],post,limit:'2'}});
  expect(await scan()).toEqual(empty);
  d.advance(29_000);
  d.reads.clear();
  expect(await scan()).toEqual(empty);
  expect(d.reads.size).toBe(0);
  d.advance(1_001);
  expect(await scan()).toEqual({...empty,events:[{post,action:'work',count:1,used:1}]});
});

test('a worker passes over bot, webhook, forwarded, locked and edited openings even with a matching owner ID',async ()=>{
  const d = discord();
  const post = d.create('Receipt',assigned);
  const {messages,thread} = d.posts.get(post)!;
  const root = messages[0]!;
  const args = [...writer,'--post',post];
  root.author.bot = true;
  expect(await run(d,alice,args)).toEqual(empty);
  root.author.bot = false;
  for (const changed of [{webhook_id:other},{message_reference:{type:1}},{edited_timestamp:'2026-01-01T00:00:00Z'}]) {
    messages[0] = {...root,...changed};
    expect(await run(d,alice,args)).toEqual(empty);
  }
  messages[0] = root;
  Object.assign(thread.thread_metadata,{locked:true});
  expect(await run(d,alice,args)).toEqual(empty);
  expect(messages).toHaveLength(1);
});
