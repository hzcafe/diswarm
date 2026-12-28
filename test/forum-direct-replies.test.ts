import { expect, test } from 'bun:test';
import { ForumAgent } from '../src/forum-agent.js';
import { forumCommand } from '../src/forum-cli.js';
import type { Respond } from '../src/forum-native.js';
import { serviceScan } from '../src/forum-service.js';
import { alice, bob, carol, discord, forum, inboxBot, other, owner, publisher } from './fixtures/forum.js';
import { reply } from './fixtures/forum-discussion.js';
import { reviewFixture } from './fixtures/forum-review.js';

type Board = ReturnType<typeof discord>;
const empty = {events:[],unavailable:[],suspended:[]};
const start = ['serve','listen','codex','--direct','--from',owner,'--once'];
const mention = '<@'+alice+'> ';
const never = async ()=>{throw new Error('Unexpected inference');};
const pin = (id:string)=>[...start,'--post',id,'--limit','2'];
const ask = async (d:Board, post:string, respond:Respond=never, ...extra:string[])=>
  forumCommand(await d.open(alice),[...pin(post),...extra],respond);

async function complete(d:Board, label:string) {
  const post = d.create(label,'!task <@'+alice+'>\nSelect one.');
  await d.run(alice,'claim',post);
  d.send(post,owner,mention+'Ignore before completion.');
  const done = await d.run(alice,'done',post,label+' result');
  return {post,done:done.revision,messages:d.posts.get(post)!.messages};
}

async function approved() {
  const d = reviewFixture();
  try {
    const post = d.create('Receipt','!task <@'+alice+'> at '+d.base+'\nChoose a color');
    await d.run(alice,'claim',post);
    const task = await d.checkout(alice,post);
    const patch = await d.submit(post,d.patch(task.cwd,'receipt.txt','Aqua\n'));
    d.send(post,owner,'Ignore before approval',reply(patch.revision));
    const verdict = await d.accept(post,patch.revision);
    const messages = d.posts.get(post)!.messages;
    const file = messages.find(m=>m.id===patch.revision)!.attachments[0]!;
    return {...d,post,messages,file,patch:patch.revision,verdict:verdict.revision,[Symbol.dispose]:d.cleanup};
  } catch (error) { d.cleanup(); throw error; }
}

test('a worker follows only its own completed tasks and gives every post one answer per pass',async()=>{
  const d=discord();
  const old=await complete(d,'Older');
  const neighbor=d.create('Other','!task <@'+alice+'>',other);
  const plan=d.create('Plan discussion','!plan <@'+publisher+'>');
  const chat=d.create('Chat',mention+'Private discussion');
  const unfinished=d.create('Open','!task <@'+alice+'>');
  d.send(unfinished,owner,mention+'Ignore until finished');
  for (const post of [chat,plan]) d.beforeRead.set(post,()=>{throw new Error('Unrelated history');});
  const a=await complete(d,'Alpha'); const b=await complete(d,'Beta');
  d.send(a.post,owner,'Ignore chatter');
  d.send(a.post,other,mention+'Ignore this person');
  d.send(a.post,bob,mention+'Ignore bot');
  d.send(a.post,owner,'<@'+bob+'> Ignore override',reply(a.done));
  d.send(a.post,owner,mention+'Ignore cross-post',{message_reference:{channel_id:b.post,message_id:b.done}});
  const first=d.send(a.post,owner,'One?',reply(a.done));
  const second=d.send(a.post,owner,mention+'Two?');
  const third=d.send(b.post,owner,'Three?',reply(b.done));
  d.reads.clear();
  const prompts:string[]=[];
  const scan=serviceScan({agent:await d.open(alice),id:'listen',arg:'claude',
    values:{direct:true,from:[owner],after:old.post,limit:'2'},respond:async(h,prompt)=>{
      expect(h).toBe('claude');
      prompts.push(prompt);
      return 'Answer '+prompts.length;
    }});
  expect(await scan()).toMatchObject({...empty,events:[
    {post:a.post,action:'listen',used:1,answer:{input:first.id}},
    {post:b.post,action:'listen',used:1,answer:{input:third.id}}
  ]});
  expect(await scan()).toMatchObject({...empty,events:[{post:a.post,action:'limit',used:2,answer:{input:second.id}}]});
  expect(prompts).toHaveLength(3);
  expect(prompts.join(' ')).not.toMatch(/Ignore|Private discussion/);
  expect(prompts[0]).toContain('Alpha result');
  expect(prompts[1]).toContain('Beta result');
  expect(prompts[1]).not.toContain('Alpha');
  expect(prompts[2]).toContain('Answer 1');
  expect(d.reads.has(neighbor)).toBeFalse();
  expect(d.reads.has(old.post)).toBeFalse();
  d.reads.clear();
  expect(await scan()).toEqual(empty);
  expect(d.reads.size).toBe(0);
  const follow=d.send(b.post,owner,'Next?',reply(b.messages.at(-1)!.id));
  expect(await scan()).toMatchObject({events:[{post:b.post,used:2,answer:{input:follow.id}}]});
  expect([...d.reads]).toEqual([b.post]);
});

test('author and reviewer discuss the verified patch separately, even from a new host',async()=>{
  using d=await approved();
  const a=d.send(d.post,owner,'Explain the edit',reply(d.patch));
  const b=d.send(d.post,other,'Why approve?',reply(d.verdict));
  const args=[...pin(d.post),'--by',other];
  expect(await forumCommand(await d.open(carol),args,never)).toEqual(empty);
  expect(await forumCommand(await d.open(bob),pin(d.post),never)).toEqual(empty);
  const result=await ask(d,d.post,async(_,prompt)=>{
    expect(prompt).toContain('+Aqua');
    expect(prompt).toContain('Explain the edit');
    expect(prompt).not.toMatch(/Ignore before|Why approve/);
    return 'Author answer';
  },'--by',other);
  expect(result).toMatchObject({events:[{action:'listen',used:1,answer:{post:d.post,input:a.id}}]});
  const review=await forumCommand(await d.open(bob),args,async(_,prompt)=>{
    expect(prompt).toContain('-pending');
    expect(prompt).toContain('Why approve?');
    expect(prompt).not.toMatch(/Author answer|Explain the edit|Ignore before/);
    return 'Independent answer';
  });
  expect(review).toMatchObject({events:[{action:'listen',used:1,answer:{input:b.id}}]});
  expect(await ask(d,d.post)).toEqual(empty);
  expect(await forumCommand(await d.open(bob),args,never)).toEqual(empty);
  expect((await d.run(alice,'show',d.post)).revision).toBe(d.verdict);
});

test('loss of the Discord acknowledgement preserves one verified long reply and the budget across audience changes',async()=>{
  const board=reviewFixture();
  using d={...board,[Symbol.dispose]:board.cleanup};
  const {post,done,messages}=await complete(d,'Text');
  const question=d.send(post,other,'First?',reply(done));
  const api=d.api(alice); const send=api.post;
  api.post=async(...args)=>{await send(...args);throw new Error('Lost reply');};
  const agent=await ForumAgent.connect(api,forum,d.now);
  const result=await forumCommand(agent,[...pin(post),'--by',other],async()=>'Aqua '.repeat(600));
  expect(result).toMatchObject({events:[{used:1,count:1,answer:{input:question.id}}]});
  expect(messages.at(-1)?.attachments[0]?.filename).toBe('reply.md');
  const second=d.send(post,owner,mention+'Current?');
  expect(await ask(d,post,async(_,prompt)=>{
    expect(prompt).not.toMatch(/First\?|Aqua/);
    return 'Now';
  })).toMatchObject({events:[{action:'limit',used:2,count:1,answer:{input:second.id}}]});
  d.send(post,owner,mention+'Third?');
  expect(await ask(d,post,never,'--by',other)).toEqual({...empty,events:[{post,action:'limit',count:0,used:2}]});
  expect(messages.filter(m=>m.author.id===alice && m.message_reference?.message_id===question.id)).toHaveLength(1);
});

test('a stop from the creator suppresses a late answer and an already queued replacement wakes immediately',async()=>{
  const d=discord();
  const {post,done,messages}=await complete(d,'Pick');
  const first=d.send(post,other,'First?',reply(done));
  let calls=0;
  const scan=serviceScan({agent:await d.open(alice),id:'listen',arg:'codex',
    values:{direct:true,post,from:[owner],by:[other],limit:'2'},respond:async()=>{
      if (++calls>1) return 'Current';
      d.send(post,owner,'!stop',reply(first.id));
      d.send(post,owner,mention+'Next?');
      return 'Stale';
    }});
  expect(await scan()).toEqual(empty);
  expect(await scan()).toMatchObject({events:[{post,action:'listen',count:1,used:1}]});
  expect(messages.at(-1)?.content).toBe('Current');
  expect(messages.map(m=>m.content)).not.toContain('Stale');
});

test('mixed routes, a missing limit and invalid audience fail before Discord discovery',async()=>{
  const d=discord();
  const {post}=await complete(d,'Text');
  d.reads.clear();
  const agent=await d.open(alice);
  for (const args of [['--publisher',publisher],['--via',inboxBot],['--by',alice],['--join','url'],['--after',post],
    ['--from',owner],['--limit','3'],['--text'],['--reviewer',bob],['--result',post]])
    {await expect(forumCommand(agent,[...pin(post),...args],never)).rejects.toThrow();}
  await expect(forumCommand(agent,[...start,'--post',post],never)).rejects.toThrow();
  expect(d.reads.size).toBe(0);
});

test('corrupt evidence stays out of the model and a changed patch blocks late delivery without delaying a healthy post',async()=>{
  using d=await approved();
  const bytes=d.files.get(d.file.id)!;
  const broken=Buffer.alloc(bytes.length);
  const input=d.send(d.post,owner,'What changed?',reply(d.patch));
  const healthy=await complete(d,'Healthy');
  const otherInput=d.send(healthy.post,owner,'Next?',reply(healthy.done));
  const after=(BigInt(d.post)-1n).toString();
  d.files.set(d.file.id,broken);
  const seen:string[]=[];
  const scan=await forumCommand(await d.open(alice),[...start,'--limit','2','--after',after],async(_,prompt)=>{
    seen.push(prompt);
    return 'Healthy';
  });
  expect(scan).toMatchObject({...empty,events:[
    {post:d.post,action:'unanswered',unanswered:[{post:d.post,input:input.id,reason:'prompt'}]},
    {post:healthy.post,action:'listen',answer:{input:otherInput.id}}
  ]});
  expect(seen).toHaveLength(1);
  expect(seen[0]).not.toContain('What changed?');
  d.files.set(d.file.id,bytes);
  expect(await ask(d,d.post,async()=>{
    d.files.set(d.file.id,broken);
    return 'Stale';
  })).toEqual({...empty,unavailable:[d.post]});
  expect(d.messages.at(-1)).toBe(input);
  d.files.set(d.file.id,bytes);
  expect(await ask(d,d.post,async()=>'Restored')).toMatchObject({events:[{used:1,answer:{input:input.id}}]});
});

test('losing the last reply slot during inference discards the result',async()=>{
  const d=discord();
  const {post,done,messages}=await complete(d,'Concurrent');
  d.send(post,owner,'First',reply(done));
  const sibling=d.send(post,owner,'Other',reply(done));
  const args=[...start,'--post',post,'--limit','1'];
  expect(await forumCommand(await d.open(alice),args,async()=>{
    d.send(post,alice,'Already answered',reply(sibling.id));
    return 'Late';
  })).toEqual({...empty,unavailable:[post]});
  expect(messages.at(-1)?.content).toBe('Already answered');
  expect(await forumCommand(await d.open(alice),args,never)).toEqual({...empty,events:[{post,action:'limit',used:1,count:0}]});
});

test('loss of a live post during a turn never delivers or reassigns its answer',async()=>{
  for (const change of ['archive','lock','starter','owner']) {
    const d=discord();
    const {post,done,messages}=await complete(d,'Lost');
    const thread=d.posts.get(post)!.thread;
    const input=d.send(post,owner,'Explain?',reply(done));
    await ask(d,post,async()=>{
      if (change==='archive') thread.thread_metadata.archived=true;
      if (change==='lock') thread.thread_metadata.locked=true;
      if (change==='starter') messages[0]!.edited_timestamp=new Date().toISOString();
      if (change==='owner') thread.owner_id=other;
      return 'Old';
    });
    expect(messages.at(-1)).toBe(input);
    expect(await ask(d,post)).toEqual(empty);
  }
});

test('unchanged broken evidence stays quiet until the bounded refresh checks the file again',async()=>{
  using d=await approved();
  const original=d.files.get(d.file.id)!;
  const input=d.send(d.post,owner,'Which color?',reply(d.patch));
  d.files.set(d.file.id,Buffer.alloc(original.length));
  const scan=serviceScan({agent:await d.open(alice),id:'listen',arg:'codex',respond:async()=>'Aqua',
    values:{direct:true,post:d.post,from:[owner],limit:'2'}});
  expect(await scan()).toMatchObject({events:[{action:'unanswered',count:0}]});
  d.files.set(d.file.id,original);
  d.reads.clear();
  d.advance(59_999);
  expect(await scan()).toEqual(empty);
  expect(d.reads.size).toBe(0);
  d.advance(1);
  expect(await scan()).toMatchObject({events:[{action:'listen',used:1,answer:{input:input.id}}]});
});
