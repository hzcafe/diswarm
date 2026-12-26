import { expect, test } from 'bun:test';
import { Routes } from 'discord.js';
import { alice, bob, discord, guild, other, owner, publisher } from './fixtures/forum.js';
import { idleScan, proposal } from './fixtures/forum-idle.js';
import { reviewFixture } from './fixtures/forum-review.js';

const empty = { events:[], unavailable:[], suspended:[] };
const waiting = [{text:'Choose a color',for:bob}];

async function quiet() {
  const d = discord();
  const after = d.create('Anchor','Old');
  const plan = await proposal(d,waiting);
  return {...d,...plan,after};
}

test('one active directory read covers waiting plans and only an updated task wakes its plan',async ()=>{
  const d = await quiet();
  const neighbor = d.create('Plan private','!plan <@'+publisher+'>\nHidden',other);
  d.send(neighbor,other,'Secret');
  const second = await proposal(d,waiting);
  const worker = await idleScan(d,{after:d.after},async()=>'Teal');
  expect(await worker.tick()).toEqual(empty);
  expect(d.reads.has(d.task)).toBeTrue();
  worker.reset();
  d.send(neighbor,other,'!stop');
  d.send(d.after,owner,'Older');
  expect(await worker.tick()).toEqual(empty);
  expect(worker.cost()).toEqual({directory:1,posts:0});
  expect(d.reads.size).toBe(0);
  await d.run(publisher,'assign',second.task,alice);
  worker.reset();
  expect(await worker.tick()).toMatchObject({events:[{post:second.post,action:'work',count:1}]});
  expect(d.reads).toEqual(new Set([second.post,second.plan,second.task]));
  expect(d.posts.get(second.task)!.messages.at(-1)?.content).toMatch(/^!done Teal\n-# Inputs SHA-256 `[a-f0-9]{64}`$/);
  const added = await proposal(d,[{text:'Another'}]);
  expect(await worker.tick()).toMatchObject({events:[{post:added.post,count:1}]});
});

test('the publisher wakes for completion, reports once and a fresh service rechecks Discord',async ()=>{
  const d = await quiet();
  const args = {after:d.after};
  const service = await idleScan(d,args,undefined,'publish');
  expect(await service.tick()).toEqual(empty);
  service.reset();
  expect(await service.tick()).toEqual(empty);
  expect(service.cost()).toEqual({directory:1,posts:0});
  await d.run(bob,'claim',d.task);
  await d.run(bob,'done',d.task,'Aqua');
  expect(await service.tick()).toMatchObject({events:[{action:'reported',post:d.post}]});
  const saved = JSON.stringify([...d.posts]);
  service.reset();
  expect(await service.tick()).toEqual(empty);
  expect(service.cost()).toEqual({directory:1,posts:0});
  const restarted = await idleScan(d,args,undefined,'publish');
  expect(await restarted.tick()).toEqual(empty);
  expect(restarted.cost().posts).toBeGreaterThan(0);
  expect(JSON.stringify([...d.posts])).toBe(saved);
});

test('a quiet plan wakes for the earliest live lease and honors a renewal before reclaiming',async ()=>{
  const d = discord();
  const after = d.create('Anchor','Old');
  const {task,post} = await proposal(d,[{text:'Waiting'}]);
  const claim = await d.run(bob,'claim',task,'--lease-seconds','30');
  const worker = await idleScan(d,{after},async()=>'Reclaimed');
  expect(await worker.tick()).toEqual(empty);
  d.advance(10000);
  await d.run(bob,'renew',task,'--claim',claim.lease!.id);
  expect(await worker.tick()).toEqual(empty);
  worker.reset();
  d.advance(29999);
  expect(await worker.tick()).toEqual(empty);
  expect(worker.cost().posts).toBe(0);
  d.advance(1);
  expect(await worker.tick()).toMatchObject({events:[{post,action:'work',count:1}]});
  expect(d.posts.get(task)!.messages.at(-1)?.content).toMatch(/^!done Reclaimed\n-# Inputs SHA-256 `[a-f0-9]{64}`$/);
});

test('a confirmed deadline wakes the publisher without waiting for a new message',async ()=>{
  const d = discord();
  const after = d.create('Anchor','Old');
  const {post} = await proposal(d,waiting,' for 5m');
  d.advance(290000);
  const service = await idleScan(d,{after},undefined,'publish');
  expect(await service.tick()).toEqual(empty);
  service.reset();
  d.advance(9999);
  expect(await service.tick()).toEqual(empty);
  expect(service.cost().posts).toBe(0);
  d.advance(1);
  expect(await service.tick()).toMatchObject({events:[{action:'reported',post}]});
  expect(d.posts.get(post)!.messages.at(-1)!.content).toContain('Plan timed out');
});

test('archival, unarchival, retagging, access loss and a missing head force fresh reads',async ()=>{
  const d = await quiet();
  const service = await idleScan(d,{after:d.after});
  expect(await service.tick()).toEqual(empty);
  const thread = d.posts.get(d.task)!.thread;
  async function check(read:boolean) {
    service.reset();
    expect(await service.tick()).toEqual(empty);
    expect(d.reads.has(d.task)).toBe(read);
  }
  thread.thread_metadata.archived = true;
  await check(true);
  await check(false);
  thread.thread_metadata.archived = false;
  await check(true);
  thread.applied_tags=[alice];
  expect((await service.tick()).unavailable).toEqual([d.post]);
  thread.applied_tags=[];
  await check(true);
  thread.last_message_id = null;
  await check(true);
  await check(true);
  thread.last_message_id = d.posts.get(d.task)!.messages.at(-1)!.id;
  await check(true);
  await check(false);
  const deny = d.posts.get(d.task)!;
  d.posts.delete(d.task);
  expect((await service.tick()).unavailable).toEqual([d.post]);
  d.posts.set(d.task,deny);
  await check(true);
});

test('a stale last_message_id cannot keep an older edited or deleted control hidden indefinitely',async ()=>{
  const d = discord();
  const after = d.create('Anchor','Old');
  const {task,post} = await proposal(d,[{text:'Waiting'}]);
  const hold = await d.run(publisher,'hold',task,'Pause');
  d.send(task,owner,'Later note');
  const service = await idleScan(d,{after},async()=>'Seen');
  expect(await service.tick()).toEqual(empty);
  const messages = d.posts.get(task)!.messages;
  messages.splice(messages.findIndex(m=>m.id===hold.revision),1);
  service.reset();
  d.advance(59999);
  expect(await service.tick()).toEqual(empty);
  expect(service.cost().posts).toBe(0);
  d.advance(1);
  expect(await service.tick()).toMatchObject({events:[{post,count:1}]});
});

test('a disagreement between Discord history and the directory stays eligible for immediate retry',async ()=>{
  const d = await quiet();
  const entry = d.posts.get(d.task)!;
  entry.thread.last_message_id = entry.messages[0]!.id;
  const worker = await idleScan(d,{after:d.after});
  expect(await worker.tick()).toEqual(empty);
  worker.reset();
  expect(await worker.tick()).toEqual(empty);
  expect(d.reads.has(d.task)).toBeTrue();
});

test.each(['claim','result'])('a revoked publication cannot authorize an automatic %s after the worker wakes',async stage=>{
  const d = await quiet();
  const receipt = d.posts.get(d.post)!.messages.find(m=>m.id===d.receipt)!;
  const revoke = ()=>{receipt.edited_timestamp='edited';};
  const worker = await idleScan(d,{after:d.after},async()=>{
    d.beforeRead.set(d.task,revoke);
    return 'Too late';
  });
  expect(await worker.tick()).toEqual(empty);
  await d.run(publisher,'assign',d.task,alice);
  if (stage==='claim') d.beforeRead.set(d.task,revoke);
  expect((await worker.tick()).unavailable).toEqual([d.post]);
  const messages = d.posts.get(d.task)!.messages;
  expect(messages.filter(m=>m.content.startsWith('!claim'))).toHaveLength(stage==='claim'?0:1);
  expect(messages.some(m=>m.content.startsWith('!done'))).toBeFalse();
});

test('a submission wakes the independent reviewer, which verifies the submitted bytes before accepting',async ()=>{
  const d = reviewFixture();
  try {
    const after = d.create('Anchor','Old');
    const {post,task} = await proposal(d,[{text:'Build'}],' at '+d.base);
    const worker = await idleScan(d,{after,repo:d.second,base:d.base},async(_,prompt)=>{
      expect(prompt).toContain('Aqua');
      return 'APPROVE\nVerified the new value.';
    },'review');
    expect(await worker.tick()).toEqual(empty);
    worker.reset();
    expect(await worker.tick()).toEqual(empty);
    expect(worker.cost()).toEqual({directory:1,posts:0});
    await d.run(alice,'claim',task);
    const sent = await d.submit(task,d.patch((await d.checkout(alice,task)).cwd,'receipt.txt','Aqua\n'));
    expect(await worker.tick()).toMatchObject({events:[{post,action:'review',count:1}]});
    expect((await d.run(alice,'show',task)).approved?.hash).toBe(sent.review?.hash);
  } finally {d.cleanup();}
});

test('pinned and joined readers never request an active thread listing',async ()=>{
  const d = await quiet();
  const url = 'https://discord.com/channels/'+guild+'/'+d.post+'/'+d.receipt;
  for (const options of [{post:d.post},{join:url}]) {
    const worker = await idleScan(d,options);
    const get = worker.api.get;
    worker.api.get = async(path,query)=>{
      if (path===Routes.guildActiveThreads(guild)) throw new Error('Unexpected directory');
      return get(path,query);
    };
    for (let i=0;i<2;i++) {
      worker.reset();
      expect((await worker.tick()).events).toEqual([]);
      expect(d.reads).toEqual(new Set([d.post,d.plan,d.task]));
    }
  }
});

test('the proposal and plan each wake a waiting publisher even when all task heads are unchanged',async()=>{
  const d = await quiet();
  const service = await idleScan(d,{after:d.after},undefined,'publish');
  expect(await service.tick()).toEqual(empty);
  service.reset();
  d.send(d.post,owner,'Question about progress');
  expect(await service.tick()).toEqual(empty);
  expect(d.reads.has(d.task)).toBeTrue();
  service.reset();
  expect(await service.tick()).toEqual(empty);
  expect(service.cost().posts).toBe(0);
  d.send(d.plan,owner,'!stop-plan',{message_reference:{message_id:d.release}});
  expect(await service.tick()).toMatchObject({events:[{post:d.post,action:'reported'}]});
  expect((await d.run(bob,'show',d.task)).state).toBe('cancelled');
});

test('a proposal hidden for a poll and an unavailable plan both lose their idle hints',async()=>{
  const d = await quiet();
  const service = await idleScan(d,{after:d.after});
  expect(await service.tick()).toEqual(empty);
  const source = d.posts.get(d.post)!;
  source.thread.thread_metadata.archived=true;
  service.reset();
  expect(await service.tick()).toEqual(empty);
  expect(service.cost().posts).toBe(0);
  source.thread.thread_metadata.archived=false;
  expect(await service.tick()).toEqual(empty);
  expect(d.reads.has(d.task)).toBeTrue();
  const gate = d.posts.get(d.plan)!;
  d.posts.delete(d.plan);
  for (let i=1;i<=3;i++) {
    const result = await service.tick();
    expect(result.unavailable).toEqual([d.post]);
    expect(result.suspended).toEqual(i===3?[d.post]:[]);
  }
  d.posts.set(d.plan,gate);
  const restarted = await idleScan(d,{after:d.after});
  restarted.reset();
  expect(await restarted.tick()).toEqual(empty);
  expect(d.reads.has(d.task)).toBeTrue();
});
