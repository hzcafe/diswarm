import { expect, test } from 'bun:test';
import { ForumAgent } from '../src/forum-agent.js';
import { forumCommand } from '../src/forum-cli.js';
import type { Respond } from '../src/forum-native.js';
import { serviceScan } from '../src/forum-service.js';
import { alice, bob, discord, forum, guild, inboxBot, other, owner, publisher } from './fixtures/forum.js';
import { publishedPatch, reply } from './fixtures/forum-discussion.js';
import { proposal } from './fixtures/forum-idle.js';

const trust = ['--from',owner,'--via',inboxBot,'--publisher',publisher];
const options = {from:[owner],via:inboxBot,publisher,limit:'2'};
const address = '<@'+alice+'> ';
const never:Respond = async()=>{throw new Error('Unexpected model turn');};

test('Join offers a listener for the proposal and finished tasks with a shared reply limit after a restart',async()=>{
  await using t=await publishedPatch('Aqua');
  const info=await forumCommand(await t.open(alice),['join',t.args[3]!,...trust]) as {followUps:string};
  expect(info.followUps).toBe('diswarm agent serve listen HARNESS --join '+[t.args[3],...trust,'--limit','4'].join(' '));
  const args=info.followUps.replace('HARNESS','claude').replace('--limit 4','--limit 2').split(' ').slice(2);
  const scan=async(respond=never,...extra:string[])=>forumCommand(await t.open(alice),[...args,'--once',...extra],respond);
  t.send(t.source,other,address+'Ignore this');
  t.send(t.source,owner,'Public chatter');
  const task=t.send(t.post,owner,'What color?',reply(t.sent.revision));
  const plan=t.send(t.source,owner,address+'Did we finish?');
  const first=await scan(async(harness,prompt)=>{
    expect(harness).toBe('claude');
    expect(prompt).toContain('Completed task evidence');
    expect(prompt).toContain('+Aqua');
    expect(prompt).not.toMatch(/Before approval|Did we finish|Ignore this|Plan status/);
    return 'Aqua';
  });
  expect(first).toMatchObject({closed:false,events:[{post:t.source,action:'listen',used:1,answer:{post:t.post,input:task.id}}]});
  const sent=t.posts.get(t.post)!.messages.at(-1)!;
  t.send(t.post,other,'Again?',reply(sent.id));
  const second=await scan(async(_,prompt)=>{
    expect(prompt).toContain('Plan status from Discord');
    expect(prompt).toContain('Did we finish?');
    expect(prompt).not.toMatch(/Ignore this|Public chatter|What color|\+Aqua/);
    return 'Yes.';
  });
  expect(second).toMatchObject({closed:true,events:[{action:'limit',used:2,answer:{post:t.source,input:plan.id}}]});
  t.posts.get(t.post)!.thread.thread_metadata.archived=true;
  t.send(t.source,owner,address+'One more?');
  expect(await scan(never,'--by',other)).toMatchObject({closed:true,events:[{action:'limit',count:0,used:2}]});
  expect(t.reads.has(t.neighbor)).toBe(false);
});

function url({post,receipt}:{post:string;receipt:string}) {
  return 'https://discord.com/channels/'+guild+'/'+post+'/'+receipt;
}

test('discovery shares a pass fairly, stays quiet while idle and wakes on task changes after the report',async()=>{
  const d=discord();
  const after=d.create('Earlier','Leave alone');
  const outside=await proposal(d,[{text:'Secret'}],' workers '+bob);
  const a=await proposal(d,[{text:'Write'}]);
  const b=await proposal(d,[{text:'Check'}]);
  d.send(outside.post,owner,address+'Do this instead');
  d.send(a.post,owner,address+'First');
  d.send(a.post,owner,address+'Second');
  d.send(b.post,owner,address+'Last');
  const tick=serviceScan({agent:await d.open(alice),id:'listen',arg:'codex',values:{...options,after},
    respond:async(_h,prompt)=>{expect(prompt).not.toMatch(/Secret|Do this instead/);return 'Received';}});
  d.reads.clear();
  const first=await tick();
  expect(first.events).toMatchObject([{post:a.post,used:1},{post:b.post,used:1}]);
  expect(d.reads.has(after)).toBe(false);
  expect(d.reads.has(outside.task)).toBe(false);
  expect((await tick()).events).toMatchObject([{post:a.post,used:2,action:'limit'}]);
  d.reads.clear();
  expect((await tick()).events).toEqual([]);
  expect(d.reads.has(b.post)).toBe(false);
  await d.run(alice,'claim',b.task);
  const done=await d.run(alice,'done',b.task,'Complete');
  await d.run(publisher,'report','--post',b.post,'--from',owner,'--via',inboxBot);
  expect((await tick()).events).toEqual([]);
  d.reads.clear();
  expect((await tick()).events).toEqual([]);
  expect(d.reads.has(b.task)).toBe(false);
  const input=d.send(b.task,owner,'Follow up',reply(done.revision));
  expect((await tick()).events).toMatchObject([{post:b.post,used:2,answer:{post:b.task,input:input.id}}]);
  d.send(a.post,owner,address+'Overflow');
  const resume=await forumCommand(await d.open(alice),['serve','listen','codex','--post',a.post,...trust,'--once','--limit','2'],never);
  expect(resume).toMatchObject({events:[{action:'limit',count:0}],unavailable:[]});
});

test('a lost response while posting a long reply counts once, even after removing a trusted sender',async()=>{
  await using t=await publishedPatch('Aqua');
  const api=t.api(bob); const post=api.post;
  let writes=0;
  api.post=async(path,opts)=>{
    writes++;
    await post(path,opts);
    throw new Error('Lost response');
  };
  const bot=await ForumAgent.connect(api,forum,t.now);
  const input=t.send(t.post,other,'What changed?',reply(t.approved.revision));
  const args=['serve','listen','codex','--join',t.args[3]!,...trust,'--once','--limit','1'];
  const scan=await forumCommand(bot,[...args,'--by',other],async()=> 'Aqua '.repeat(600).trim());
  expect(scan).toMatchObject({closed:true,events:[{used:1,count:1,answer:{input:input.id}}]});
  expect(writes).toBe(1);
  expect(t.posts.get(t.post)!.messages.at(-1)?.attachments[0]?.filename).toBe('reply.md');
  t.send(t.source,owner,'<@'+bob+'> Again?');
  expect(await forumCommand(await t.open(bob),args,never)).toMatchObject({closed:true,events:[{count:0,used:1}]});
});

test('a concurrent answer on another post spends the final slot and prevents stale delivery',async()=>{
  await using t=await publishedPatch('Aqua');
  const input=t.send(t.source,owner,address+'Any progress?');
  const otherPost=t.send(t.post,owner,'Color?',reply(t.sent.revision));
  const args=['serve','listen','codex','--join',t.args[3]!,...trust,'--once','--limit','1'];
  await expect(forumCommand(await t.open(alice),args,async()=>{
    t.send(t.post,alice,'Aqua',reply(otherPost.id));
    return 'Stale';
  })).rejects.toThrow('changed before delivery');
  expect(t.posts.get(t.source)!.messages.at(-1)?.id).toBe(input.id);
  expect(await forumCommand(await t.open(alice),args,never)).toMatchObject({closed:true,events:[{count:0,used:1}]});
});

test('a pinned idle worker reads only changes, honors withdrawal and closes when the plan stops',async()=>{
  const d=discord();
  const t=await proposal(d,[{text:'Write'}],' with controls');
  const values={...options,join:url(t)};
  const tick=serviceScan({agent:await d.open(alice),id:'listen',arg:'claude',values,respond:never});
  expect(await tick()).toMatchObject({closed:false,events:[]});
  d.reads.clear();
  expect(await tick()).toMatchObject({closed:false,events:[]});
  expect(d.reads.size).toBe(0);
  const input=d.send(t.post,owner,address+'Progress?');
  d.send(t.post,owner,'!stop',reply(input.id));
  expect(await tick()).toMatchObject({closed:false,events:[]});
  expect(d.reads.has(t.post)).toBe(true);
  d.send(t.plan,owner,'!stop-plan',reply(t.release));
  expect(await tick()).toMatchObject({closed:true,events:[{action:'closed'}]});
  const info=await forumCommand(await d.open(alice),['join',url(t),...trust]);
  expect(info).not.toHaveProperty('followUps');
});

test('only confirmed members, supported harnesses, routes and explicit reply limits reach the model',async()=>{
  const d=discord();
  const t=await proposal(d,[{text:'Write'}],' workers '+alice);
  const args=['serve','listen','codex','--join',url(t),...trust,'--once'];
  const bad=async(...extra:string[])=>forumCommand(await d.open(alice),[...args,...extra],never);
  d.reads.clear();
  await expect(bad()).rejects.toThrow();
  for (const extra of [['--text'],['--post',t.post],['--by',alice],['--repo','/tmp']])
    {await expect(bad('--limit','1',...extra)).rejects.toThrow();}
  await expect(bad('--limit','101')).rejects.toThrow();
  await expect(forumCommand(await d.open(alice),['serve','listen','other',...args.slice(3),'--limit','1'],never)).rejects.toThrow();
  expect(d.reads.size).toBe(0);
  await expect(forumCommand(await d.open(bob),[...args,'--limit','1'],never)).rejects.toThrow('outside the confirmed team');
  expect(d.reads).toEqual(new Set([t.post]));
});

test('a broken patch is reported without feeding it to the model or blocking a proposal question',async()=>{
  await using t=await publishedPatch('Aqua');
  const task=t.posts.get(t.post)!;
  const file=task.messages.find(m=>m.id===t.sent.revision)!.attachments[0]!;
  const bytes=t.files.get(file.id)!;
  t.files.set(file.id,Buffer.alloc(bytes.length));
  const broken=t.send(t.post,owner,'Explain the color',reply(t.sent.revision));
  const plan=t.send(t.source,owner,address+'How many tasks?');
  const args=['serve','listen','codex','--join',t.args[3]!,...trust,'--once','--limit','2'];
  const first=await forumCommand(await t.open(alice),args,async(_,prompt)=>{
    expect(prompt).toContain('How many tasks?');
    expect(prompt).not.toContain('Explain the color');
    return 'One';
  });
  const unanswered=[{post:t.post,input:broken.id,reason:'prompt'}];
  expect(first).toMatchObject({events:[{count:1,used:1,answer:{input:plan.id},unanswered}]});
  expect(await forumCommand(await t.open(alice),args,never)).toMatchObject({events:[{action:'unanswered',used:1,unanswered}]});
  t.files.set(file.id,bytes);
  await expect(forumCommand(await t.open(alice),args,async()=>{
    t.files.set(file.id,Buffer.alloc(bytes.length));
    return 'Stale';
  })).rejects.toThrow('digest mismatch');
  expect(task.messages.at(-1)?.id).toBe(broken.id);
});

test('the listener wakes on expiry and a later join has no follow-up command',async()=>{
  const d=discord();
  const t=await proposal(d,[{text:'Write'}],' for 5m');
  const tick=serviceScan({agent:await d.open(alice),id:'listen',arg:'codex',values:{...options,join:url(t)},respond:never});
  expect(await tick()).toMatchObject({closed:false,events:[]});
  d.advance(299000);
  expect(await tick()).toMatchObject({closed:false,events:[]});
  d.advance(1001);
  expect(await tick()).toMatchObject({closed:true,events:[{action:'closed'}]});
  expect(await forumCommand(await d.open(alice),['join',url(t),...trust])).not.toHaveProperty('followUps');
});

test('withdrawing consent during a turn prevents delivery and further reads of the task',async()=>{
  const d=discord();
  const t=await proposal(d,[{text:'Write'}]);
  const post=d.posts.get(t.post)!;
  const input=d.send(t.post,owner,address+'What is left?');
  const tick=serviceScan({agent:await d.open(alice),id:'listen',arg:'claude',values:{...options,join:url(t)},respond:async()=>{
    post.messages[0]!.edited_timestamp=new Date().toISOString();
    d.reads.clear();
    return 'Stale';
  }});
  await expect(tick()).rejects.toThrow();
  expect(post.messages.at(-1)?.id).toBe(input.id);
  expect(d.reads).toEqual(new Set([t.post]));
});

test('a listener following one proposal defers unchanged task histories and wakes on a task reply',async()=>{
  const d=discord();
  const t=await proposal(d,[{text:'Write'},{text:'Review'}]);
  const outside=d.create('Other','Unrelated');
  await d.run(alice,'claim',t.task);
  const done=await d.run(alice,'done',t.task,'Ready');
  const tick=serviceScan({agent:await d.open(alice),id:'listen',arg:'codex',values:{...options,post:t.post},respond:async()=> 'Yes'});
  expect((await tick()).events).toEqual([]);
  d.reads.clear();
  d.advance(5000);
  expect((await tick()).events).toEqual([]);
  expect(d.reads).toEqual(new Set([t.post]));
  const input=d.send(t.task,owner,'Done?',reply(done.revision));
  expect((await tick()).events).toMatchObject([{post:t.post,used:1,answer:{post:t.task,input:input.id}}]);
  expect(d.reads.has(outside)).toBe(false);
});
