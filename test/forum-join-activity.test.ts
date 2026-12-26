import { expect, test } from 'bun:test';
import { Routes } from 'discord.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ForumAgent } from '../src/forum-agent.js';
import { forumCommand } from '../src/forum-cli.js';
import type { inspectJoin } from '../src/forum-join.js';
import { temporaryDirectory } from '../src/temporary-directory.js';
import { alice, bob, discord, forum, guild, inboxBot, other, owner, publisher, type Result } from './fixtures/forum.js';
import { proposal } from './fixtures/forum-idle.js';

const mention = '<@'+alice+'>';
function route({ post,receipt }:{ post:string; receipt:string }) {
  return ['--join','https://discord.com/channels/'+guild+'/'+post+'/'+receipt,'--from',owner,'--via',inboxBot,'--publisher',publisher];
}

async function fixture(suffix='',rows:unknown[]=[{text:'Test activity'}]) {
  const d = discord();
  const plan = await proposal(d,rows,suffix);
  const scope = route(plan);
  const temp = await temporaryDirectory(join(tmpdir(),'activity-plan-'));
  const path = join(temp.path,'feed.sqlite');
  const state = ['--state',path];
  const read = (...args:string[])=>d.run(alice,'activity',...state,...scope,...args);
  const watch = (post:string,mode:string)=>d.run(alice,'watch',post,mode,...state,...scope);
  const ack = (key:string|null)=>d.run(alice,'ack',key!,...state);
  d.reads.clear();
  return { ...d,...plan,scope,path,state,read,ack,watch,[Symbol.asyncDispose]:()=>temp[Symbol.asyncDispose]() };
}

test('the join hint follows only the verified proposal, release and tasks, even with all history and archives',async()=>{
  await using f = await fixture('',[{text:'First'},{text:'Later'}]);
  const outside = await proposal(f,[{text:'Separate'}]);
  f.send(outside.task,owner,'Private '+mention);
  f.create('Private session','Ignore '+mention,other,{archived:true});
  const members=[f.post,f.plan,...f.tasks];
  for(const post of members) f.send(post,owner,'Visible '+mention);
  const rest=f.api(alice); const get=rest.get;
  const directories:string[]=[];
  rest.get=async(path,opts)=>{
    if(path===Routes.guildActiveThreads(guild) || path.includes('/archived')) directories.push(path);
    return get(path,opts);
  };
  rest.post=async()=>{throw new Error('Unexpected write');};
  f.reads.clear();
  const before=JSON.stringify([...f.posts]);
  const agent=await ForumAgent.connect(rest,forum,f.now);
  const info=await forumCommand(agent,['join',...f.scope.slice(1)]) as Awaited<ReturnType<typeof inspectJoin>>;
  const args=info.activity.split(' ').slice(2).map(s=>s==='PATH'?f.path:s);
  const page=await forumCommand(agent,[...args,'--all','--archived']) as Result<'activity'>;
  expect(new Set(page.items.map(i=>i.post))).toEqual(new Set(members));
  expect(page.items.filter(i=>i.reason==='mention')).toHaveLength(members.length);
  expect(JSON.stringify(page)).not.toContain('Private');
  expect(f.reads).toEqual(new Set(members));
  expect(directories).toEqual([]);
  expect(JSON.stringify([...f.posts])).toBe(before);
});

test('a joined checkpoint retries a page after restart, then catches an edit and a deletion',async()=>{
  await using f=await fixture();
  const first=f.send(f.task,owner,'Read me '+mention);
  const next=f.send(f.post,owner,'Second '+mention);
  const page=await f.read('--limit','1');
  expect(page).toMatchObject({more:true,items:[{post:f.task,id:first.id,reason:'mention'}]});
  expect(await f.read()).toEqual(page);
  first.content='Updated '+mention;
  const revised=await f.read('--limit','1');
  expect(revised.receipt).not.toBe(page.receipt);
  await expect(f.ack(page.receipt)).rejects.toThrow('stale');
  await f.ack(revised.receipt);
  await f.ack(revised.receipt);
  const pending=await f.read();
  expect(pending.items.map(i=>i.id)).toEqual([next.id]);
  await f.ack(pending.receipt);
  f.posts.get(f.task)!.messages.pop();
  const removed=await f.read();
  expect(removed.items).toMatchObject([{reason:'deleted',id:first.id,post:f.task}]);
  await f.ack(removed.receipt);
  expect((await f.read()).items).toEqual([]);
  expect(await Bun.file(f.path).text()).not.toContain('Updated');
});

test('watch uses the joined boundary and refuses to inspect a foreign target',async()=>{
  await using f=await fixture();
  const neighbor=f.create('Private','Unrelated');
  await expect(f.watch(neighbor,'follow')).rejects.toThrow('in this plan');
  expect(f.reads.has(neighbor)).toBeFalse();
  const start=await f.watch(f.post,'follow');
  const follow=f.send(f.post,owner,'Check this');
  expect(await f.watch(f.post,'follow')).toEqual(start);
  const page=await f.read();
  expect(page.items).toMatchObject([{reason:'following',id:follow.id}]);
  await f.ack(page.receipt);
  await f.watch(f.post,'mute');
  f.send(f.post,owner,'Just a note');
  const direct=f.send(f.post,owner,mention);
  expect((await f.read()).items.map(i=>i.id)).toEqual([direct.id]);
});

test('a pending page cannot move between plans, bots or an unscoped feed',async()=>{
  await using f=await fixture();
  const second=await proposal(f,[{text:'Different'}]);
  f.send(f.plan,owner,mention);
  const page=await f.read();
  f.reads.clear();
  await expect(f.run(alice,'activity',...f.state)).rejects.toThrow('different plan');
  await expect(f.run(alice,'activity',...f.state,...route(second))).rejects.toThrow('different plan');
  await expect(f.run(alice,'watch',second.task,'follow',...f.state)).rejects.toThrow('different plan');
  await expect(f.run(bob,'ack',page.receipt!,...f.state)).rejects.toThrow('another bot');
  await expect(f.read('--all')).rejects.toThrow('filter');
  expect(f.reads.size).toBe(0);
  expect(await f.read()).toEqual(page);
  const legacy=['--state',f.path+'.all'];
  await f.run(alice,'activity',...legacy);
  await expect(f.run(alice,'activity',...legacy,...f.scope)).rejects.toThrow('different plan');
});

test('an invalid route cannot silently become a forum-wide poll',async()=>{
  await using f=await fixture();
  for(const args of [f.scope.slice(2),f.scope.slice(0,6),[...f.scope,'--via',inboxBot],['--join','',...f.scope.slice(2)]])
    {await expect(f.run(alice,'activity',...f.state,...args)).rejects.toThrow();}
  expect(f.reads.size).toBe(0);
  expect(await Bun.file(f.path).exists()).toBeFalse();
});

test('a nonmember cannot read even a direct mention from a restricted plan',async()=>{
  await using f=await fixture(' workers '+bob);
  f.send(f.task,owner,mention);
  await expect(f.read('--all')).rejects.toThrow('outside the confirmed team');
  expect(f.reads).toEqual(new Set([f.post]));
});

test.each(['changed receipt','lost task','archived proposal'])('a pending page is unavailable during verification after a change to the plan (%s)',async fault=>{
  await using f=await fixture();
  f.send(f.task,owner,'Sensitive '+mention);
  expect((await f.read()).items).toHaveLength(1);
  const source=f.posts.get(f.post)!;
  if(fault==='lost task') f.posts.delete(f.task);
  else {f.beforeRead.set(f.task,()=>{
    if(fault==='archived proposal') source.thread.thread_metadata.archived=true;
    else source.messages.find(m=>m.id===f.receipt)!.edited_timestamp=new Date().toISOString();
  });}
  await expect(f.read()).rejects.toThrow();
  await expect(f.watch(f.task,'follow')).rejects.toThrow();
});

test('only an archived feed returns activity on a released task that Discord archived',async()=>{
  await using f=await fixture();
  f.posts.get(f.task)!.thread.thread_metadata.archived=true;
  const message=f.send(f.task,owner,'Backlog '+mention);
  expect((await f.read()).items).toEqual([]);
  const history=await f.run(alice,'activity',...f.scope,'--state',f.path+'.older','--archived');
  expect(history.items.map(i=>i.id)).toEqual([message.id]);
});

test('a joined assignee sees another worker clear a dependency once',async()=>{
  await using f=await fixture('',[{key:'first',text:'Build',for:bob},{text:'Ship',for:alice,needs:['first']}]);
  const child=f.tasks[1]!;
  const before=await f.read();
  expect(before.items).toContainEqual(expect.objectContaining({post:child,reason:'task',
    task:expect.objectContaining({state:'waiting',waitingFor:[f.task]})}));
  await f.ack(before.receipt);
  await f.run(bob,'claim',f.task);
  await f.run(bob,'done',f.task,'Build passed');
  const after=await f.read();
  expect(after.items).toMatchObject([{post:child,reason:'task',task:{state:'ready',waitingFor:[]}}]);
  await f.ack(after.receipt);
  expect((await f.read()).receipt).toBeNull();
});

test.each(['arrived','withdrawn'])('a waiting joined reader rechecks the proposal before delivering a notice (%s)',async fault=>{
  await using f=await fixture();
  let reads=0;
  f.beforeRead.set(f.task,()=>{
    if(++reads!==2) return;
    f.send(f.task,owner,'Wake up '+mention);
    if(fault==='withdrawn') f.posts.get(f.post)!.messages.pop();
  });
  const page=f.read('--wait-seconds','1');
  if(fault==='withdrawn') await expect(page).rejects.toThrow();
  else expect((await page).items).toMatchObject([{post:f.task,reason:'mention'}]);
  expect(reads).toBe(2);
});
