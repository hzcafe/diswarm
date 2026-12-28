import { expect, setSystemTime, test } from 'bun:test';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { temporaryDirectory } from '../src/temporary-directory.js';
import { ForumAgent } from '../src/forum-agent.js';
import { forumCommand } from '../src/forum-cli.js';
import { postedAt } from '../src/forum-deadline.js';
import { planRequest } from '../src/forum-proposal.js';
import { alice, bob, discord, forum, inboxBot, other, owner, publisher } from './fixtures/forum.js';
import { phone } from './fixtures/forum-phone.js';
import { reviewFixture } from './fixtures/forum-review.js';

const prefix = '!plan <@'+publisher+'>';
const settings = { bot:inboxBot, allowAnswers:true, forumQuestionOwners:{[publisher]:owner}, forumPlanPublishers:[publisher] };
const rows = [{text:'Build',key:'first'},{text:'Report',needs:['first']}];
async function setup(d=discord(), header=' for 5m', tasks:unknown[]=rows, delay=0) {
  const neighbor = d.create('Plan outside',prefix+'\nPrivate',other);
  const post = d.create('Plan test',prefix+header+'\n'+JSON.stringify(tasks));
  const ui = phone(d,{ ...settings, channelId:post });
  const preview = await ui.interact('plan');
  const confirm = preview.press('Confirm publication');
  await ui.interact(confirm);
  d.advance(delay);
  const route = ['--post',post,'--via',inboxBot,'--from',owner];
  const publish = async () => await forumCommand(await d.open(publisher),['publish',...route]) as { plan:string; release:string };
  const { plan,release } = await publish();
  const id = (name:string) => [...d.posts.values()].find(p=>p.thread.name===name)!.thread.id;
  const show = (target:string) => d.run(alice,'show',target);
  const status = () => d.run(bob,'plan',plan);
  const report = () => d.run(publisher,'report',...route);
  const panel = async () => {
    setSystemTime(new Date(d.now()));
    try { return await ui.interact('plan'); }
    finally { setSystemTime(); }
  };
  const stop = () => d.send(plan,owner,'!stop-plan',{message_reference:{message_id:release,channel_id:plan}});
  return { ...d,neighbor,post,ui,preview,route,plan,release,id,show,panel,report,status,stop,publish,
    [Symbol.asyncDispose]:()=>ui[Symbol.asyncDispose]() };
}

test('the release starts the clock once, including when preparation outlasts the chosen limit',async () => {
  await using t=await setup(discord(),' for 5m with guidance',rows,600000);
  expect(t.preview.content).toContain('5 minutes from release');
  const deadline = postedAt(t.release)+300000;
  expect(deadline).toBe(t.now()+300000);
  expect(await t.status()).toMatchObject({ phase:'ready',deadline });
  const first=await t.panel();
  expect(first.content).toContain('Ends <t:'+Math.floor(deadline/1000)+':R>');
  expect(first.press('Guide 1')).toBeTruthy();
  const active=t.id('Build');
  const lease=await t.run(alice,'claim',active,'--lease-seconds','900');
  t.advance(299999);
  expect(await t.show(active)).toMatchObject({ state:'claimed',deadline });
  expect(await t.publish()).toMatchObject({ release:t.release });
  t.advance(1);
  const expired=await t.show(active);
  expect(expired).toMatchObject({ state:'cancelled',timedOut:true,deadline });
  expect(expired.lease).toBeUndefined();
  expect(expired.holder).toBeUndefined();
  expect(expired.stopped).toBeUndefined();
  expect(await t.status()).toMatchObject({ phase:'timedOut',terminal:true,cancelled:2,deadline });
  const panel=await t.panel();
  expect(panel.content).toContain('Time limit reached');
  expect(panel.buttons.map(b=>b.label).join(' ')).not.toMatch(/Stop plan|Guide 1|Stop receipt/);
  const before=JSON.stringify([...t.posts]);
  await expect(t.run(alice,'renew',active,'--claim',lease.lease!.id)).rejects.toThrow();
  await expect(t.run(alice,'done',active,'Late','--claim',lease.lease!.id)).rejects.toThrow();
  await expect(t.run(alice,'claim',active)).rejects.toThrow();
  await expect(t.run(publisher,'stop-plan',t.plan,t.release)).rejects.toThrow();
  expect(JSON.stringify([...t.posts])).toBe(before);
  t.send(active,alice,'!done Late',{message_reference:{message_id:lease.revision}});
  t.stop();
  expect((await t.show(active)).messages.at(-1)?.applied).toBeFalse();
  expect((await t.show(t.plan)).messages.at(-1)?.applied).toBeFalse();
  expect(await t.report()).toMatchObject({ phase:'timedOut',cancelled:2 });
  expect(t.posts.get(t.post)!.messages.at(-1)?.content).toContain('**Plan timed out**');
  const after=JSON.stringify([...t.posts]);
  await t.report();
  await t.publish();
  expect(JSON.stringify([...t.posts])).toBe(after);
  expect(t.reads.has(t.neighbor)).toBeFalse();
});

test.each(['0','1','4','05','241','5.5','-5','999999'])('invalid duration %s cannot create an untimed plan',async value=>{
  const d=discord();
  const post=d.create('Plan',prefix+' for '+value+'m\n'+JSON.stringify(rows));
  await using ui=phone(d,{ ...settings, channelId:post });
  expect((await ui.interact('plan')).content).toContain('5–240 minutes');
  expect(()=>planRequest({thread:d.posts.get(post)!.thread,messages:d.posts.get(post)!.messages},{via:inboxBot,from:owner})).toThrow();
  expect(d.posts.size).toBe(1);
});

test('completed results survive the exact cutoff while dependent and archived tasks close',async()=>{
  await using t=await setup(discord(),' for 240m',[...rows,{text:'Held'}]);
  const built=t.id('Build'); const waiting=t.id('Report'); const held=t.id('Held');
  await t.run(publisher,'hold',held,'Later');
  t.posts.get(held)!.thread.thread_metadata.archived=true;
  t.advance(240*60000-1);
  await t.run(alice,'claim',built);
  const done=await t.run(alice,'done',built,'Keep this');
  const before=await t.show(waiting);
  expect(before.waitingFor).toEqual([]);
  t.advance(1);
  t.send(waiting,bob,'!claim',{message_reference:{message_id:before.revision}});
  expect((await t.show(waiting)).messages.at(-1)?.applied).toBeFalse();
  expect(await t.show(built)).toMatchObject({ state:'done',result:'Keep this',revision:done.revision });
  expect(await t.show(held)).toMatchObject({ state:'cancelled',timedOut:true });
  expect(await t.report()).toMatchObject({ phase:'timedOut',done:1,cancelled:2 });
});

test.each(['stopped','completed'])('a plan already %s keeps its original outcome across the cutoff',async phase=>{
  await using t=await setup(discord(),' for 5m',[{ text:'First' }]);
  const task=t.id('First');
  if (phase==='completed') {
    await t.run(alice,'claim',task);
    await t.run(alice,'done',task,'Done');
  } else t.stop();
  const original=await t.report();
  expect(original).toMatchObject({phase});
  t.advance(300000);
  expect(await t.report()).toEqual(original);
  const after=await t.show(task);
  expect(after.timedOut).toBeUndefined();
  if (phase==='stopped') expect(after.stopped?.by).toBe(owner);
});

test('natural language drafts carry the limit through confirmation, guidance and a later restart',async()=>{
  const d=discord();
  const post=d.create('Plan title',prefix+' for 12m with guidance\nWrite a welcome.');
  await using ui=phone(d,{ ...settings,channelId:post });
  const ask=await ui.interact('plan');
  expect(ask.content).toContain('12 minutes from release');
  await ui.interact(ask.press('Request draft'));
  const args=['publish','--post',post,'--via',inboxBot,'--from',owner,'--planner','codex'];
  await forumCommand(await d.open(publisher),args,async()=>'[{"key":"greet","text":"Write a welcome."}]');
  const proposal=await ui.interact('plan');
  expect(proposal.content).toContain('12 minutes from release');
  await ui.interact(proposal.press('Confirm publication'));
  const confirmation=d.posts.get(post)!.messages.at(-1)!;
  expect(confirmation.content).toContain('12 minutes from release');
  const good=confirmation.content;
  confirmation.content=good.replace('12 minutes','120 minutes');
  expect(await forumCommand(await d.open(publisher),args)).toMatchObject({published:false});
  expect(d.posts.size).toBe(1);
  confirmation.content=good;
  const { plan,release }=await forumCommand(await d.open(publisher),args) as {plan:string;release:string};
  d.send(plan,other,'-# Time limit · 240 minutes from release');
  const opener=await ui.interact('plan');
  const compose=await ui.interact(opener.press('Guide 1'));
  const preview=await ui.interact(compose.modal,owner,true,'Use aqua.');
  const send=preview.press('Post guidance');
  const noteCount=()=>[...d.posts.values()].flatMap(p=>p.messages).filter(m=>m.content.startsWith('!plan-guide')).length;
  d.advance(720000);
  setSystemTime(new Date(d.now()));
  try {
    const stale=await ui.interact(send);
    expect(stale.content).not.toContain('Guidance recorded');
    expect(noteCount()).toBe(0);
  } finally { setSystemTime(); }
  expect(await d.run(alice,'plan',plan)).toMatchObject({ deadline:postedAt(release)+720000,phase:'timedOut' });
});

test('a late response and a service restart leave no answer or new claim, and reporting is idempotent',async()=>{
  await using t=await setup();
  const task=t.id('Build');
  const serve=['serve','work','codex',...t.route,'--publisher',publisher,'--once','--text','--limit','3'];
  const first=await forumCommand(await t.open(alice),serve,async()=>{
    t.advance(300000);
    return 'Too late';
  });
  expect(first).toMatchObject({unavailable:[t.post]});
  const messages=t.posts.get(task)!.messages;
  expect(messages.at(-1)?.content).toStartWith('!claim ');
  const before=JSON.stringify([...t.posts]);
  let calls=0;
  const empty={events:[],unavailable:[],suspended:[]};
  for(const worker of [alice,bob])
    {expect(await forumCommand(await t.open(worker),serve,async()=>{calls++;return 'Late';})).toEqual(empty);}
  expect(calls).toBe(0);
  expect(JSON.stringify([...t.posts])).toBe(before);
  const announce=async()=>forumCommand(await t.open(publisher),['serve','publish',...t.route,'--once']);
  expect(await announce()).toMatchObject({events:[{action:'reported'}]});
  expect(await announce()).toEqual(empty);
  expect(t.posts.get(t.post)!.messages.filter(m=>m.content.startsWith('**Plan timed out**'))).toHaveLength(1);
  expect(t.reads.has(t.neighbor)).toBeFalse();
});

test('a local timer interrupts inference without waiting for a heartbeat',async()=>{
  await using t=await setup();
  t.advance(299900);
  let interrupted=false;
  const work=['work','codex','--text','--ready','--from',publisher,'--request','when','--plan',t.plan];
  await expect(forumCommand(await t.open(alice),work,async(_,__,signal)=>{
    await new Promise<void>(resolve=>signal!.addEventListener('abort',()=>{interrupted=true;resolve();},{once:true}));
    return 'Late';
  })).rejects.toThrow('time limit');
  expect(interrupted).toBeTrue();
  expect(t.posts.get(t.id('Build'))!.messages.at(-1)?.content).toStartWith('!claim ');
});

test('the deadline closes a pending independent review and denies a late approval on replay',async()=>{
  const d=reviewFixture();
  try {
    await using t=await setup(d,' at '+d.base+' for 5m',[{text:'Build'}]);
    const id=t.id('Build');
    await d.run(alice,'claim',id);
    const {cwd}=await d.checkout(alice,id);
    const submission=await d.submit(id,d.patch(cwd,'receipt.txt','aqua\n'));
    const args=['review','claude','--ready','--from',publisher,'--by',alice,'--plan',t.plan,'--repo',d.second,'--base',d.base];
    await expect(forumCommand(await t.open(bob),args,async()=>{
      t.advance(300000);
      return 'APPROVE\nMatches the request.';
    })).rejects.toThrow('time limit');
    const before=t.posts.get(id)!.messages.length;
    await expect(d.accept(id,submission.revision)).rejects.toThrow();
    expect(t.posts.get(id)!.messages).toHaveLength(before);
    const late='!accept '+submission.revision+' '+submission.review!.hash+'\nYes';
    t.send(id,bob,late,{message_reference:{message_id:submission.revision}});
    const view=await t.show(id);
    expect(view.messages.at(-1)?.applied).toBeFalse();
    expect(view.approved).toBeUndefined();
    expect(view.timedOut).toBeTrue();
    expect(await t.report()).toMatchObject({phase:'timedOut',approved:0});
    await expect(d.checkout(bob,id)).rejects.toThrow();
  } finally { d.cleanup(); }
});

test('completed patches remain verifiable but an unfinished plan cannot produce a combined checkout',async()=>{
  const d=reviewFixture();
  try {
    await using t=await setup(d,' at '+d.base+' for 5m with guidance');
    const first=t.id('Build');
    await t.run(alice,'claim',first);
    const original=await d.checkout(alice,first);
    const candidate=await d.submit(first,d.patch(original.cwd,'receipt.txt','aqua\n'));
    t.advance(299999);
    await d.accept(first,candidate.revision);
    t.advance(1);
    const report=['report',...t.route,'--base',d.base,...d.repo];
    const result=await forumCommand(await d.open(publisher),report);
    expect(result).toMatchObject({phase:'timedOut',done:1,approved:1,cancelled:1});
    const body=d.posts.get(t.post)!.messages.at(-1)!.content;
    expect(body).toContain('Verified patch downloads · 1');
    expect(body).not.toContain('Combined commit');
    const restored=await d.checkout(bob,first);
    expect(restored.sha256).toBe(candidate.review!.hash);
    expect(await Bun.file(restored.cwd+'/receipt.txt').text()).toBe('aqua\n');
    const args=['checkout','--plan',t.plan,'--after',t.release,'--from',publisher,'--base',d.base,...d.repo,'--output',d.output];
    await expect(forumCommand(await d.open(bob),args)).rejects.toThrow('completed plan');
    d.files.clear();
    await expect(forumCommand(await d.open(publisher),report)).rejects.toThrow();
  } finally {d.cleanup();}
});

test('a reply that crosses the deadline while Discord accepts it cannot become a result',async()=>{
  const t=discord();
  await using s=await setup(t);
  const task=s.id('Build');
  await s.run(alice,'claim',task);
  const actor=await s.open(alice);
  const count=t.posts.get(task)!.messages.length;
  await expect(actor.change(task,'!done Late',{check:async()=>{s.advance(300000);}})).rejects.toThrow();
  expect(t.posts.get(task)!.messages).toHaveLength(count);
  expect((await s.show(task)).timedOut).toBeTrue();
});

test('silent expiry reaches the claimant and earlier followers once, without reviving muted or past activity',async()=>{
  await using t=await setup();
  await using dir=await temporaryDirectory(join(tmpdir(),'deadline-activity-'));
  const task=t.id('Build');
  const state=(name:string)=>['--state',join(dir.path,name+'.sqlite')];
  const read=(actor:string,name=actor)=>t.run(actor,'activity',...state(name));
  const claim=await t.run(alice,'claim',task,'--lease-seconds','900');
  await t.run(bob,'watch',task,'follow',...state(bob));
  await t.run(bob,'watch',task,'mute',...state('mute'));
  expect((await read(alice)).items).toEqual([]);
  expect((await read(bob)).items).toEqual([]);
  t.advance(300000);
  const page=await read(alice);
  expect(page.items).toMatchObject([{post:task,reason:'task',id:claim.revision,task:{timedOut:true,state:'cancelled'}}]);
  expect(await read(alice)).toEqual(page);
  await t.run(alice,'ack',page.receipt!,...state(alice));
  expect((await read(alice)).items).toEqual([]);
  expect((await read(bob)).items).toMatchObject([{post:task,task:{timedOut:true}}]);
  expect((await read(bob,'mute')).items).toEqual([]);
  await t.run(bob,'watch',task,'follow',...state('new'));
  expect((await read(bob,'new')).items).toEqual([]);
  t.send(task,publisher,'After the deadline');
  expect((await read(bob,'new')).items).toMatchObject([{post:task,reason:'following'}]);
});

test('a waiting worker exits a timed plan even when Discord sends no new message',async()=>{
  await using t=await setup();
  await t.run(publisher,'hold',t.id('Build'),'Waiting');
  const start=performance.now();
  const clock=()=>t.now()+299800+Math.floor(performance.now()-start);
  const worker=await ForumAgent.connect(t.api(alice),forum,clock);
  const args=['work','claude','--text','--ready','--plan',t.plan,'--from',publisher,'--limit','2',
    '--request','wait','--wait-seconds','20'];
  const result=await forumCommand(worker,args,async()=>{throw new Error('Unexpected inference');},AbortSignal.timeout(3000));
  expect(result).toEqual({receipts:[],reason:'closed',used:0});
});
