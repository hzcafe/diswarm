import { expect, setSystemTime, test } from 'bun:test';
import { join } from 'node:path';
import { temporaryDirectory } from '../src/temporary-directory.js';
import { ForumAgent } from '../src/forum-agent.js';
import { forumCommand } from '../src/forum-cli.js';
import { pickupCommand } from '../src/forum-delegation.js';
import { alice, bob, discord, forum, inboxBot, other, owner, publisher } from './fixtures/forum.js';
import { idleScan, proposal } from './fixtures/forum-idle.js';
import { phone } from './fixtures/forum-phone.js';
import { reviewFixture } from './fixtures/forum-review.js';

const settings = { bot:inboxBot, allowAnswers:true, forumQuestionOwners:{ [publisher]:owner }, forumPlanPublishers:[publisher] };
const rows = [{text:'First'},{text:'Second'},{text:'Third'}];

function panel(d:ReturnType<typeof discord>, channelId:string) {
  const ui = phone(d,{...settings,channelId});
  const preview = async (action='Pause') => ui.interact((await ui.interact('plan')).press(action+' pickup'));
  const confirm = async (action='Pause') => (await preview(action)).press('Confirm '+action.toLowerCase());
  const click = async (action='Pause') => ui.interact(await confirm(action));
  return { ...ui, preview,confirm,click, [Symbol.asyncDispose]:()=>ui[Symbol.asyncDispose]() };
}

test('one operator receipt survives concurrent confirmation, lost delivery and a fresh phone',async()=>{
  const d = discord();
  const {post,plan,release,task} = await proposal(d,rows,' with pause');
  await using ui = panel(d,post);
  const gate = d.posts.get(plan)!;
  const before = JSON.stringify([...d.posts]);
  const preview = await ui.preview();
  expect(preview.content).toContain('Active work, reviews');
  expect(preview.content).toContain('<@'+owner+'>');
  expect((await ui.interact(preview.press('Back to plan'))).content).toContain('Ready for pickup');
  expect(JSON.stringify([...d.posts])).toBe(before);
  const token = preview.press('Confirm pause');
  let writes = 0;
  const send = ui.rest.post;
  ui.rest.post = async (...args)=>{ writes++; await send(...args); throw new Error('Response lost'); };
  await Promise.all([ui.interact(token),ui.interact(token)]);
  expect(writes).toBe(1);
  const m = gate.messages.at(-1)!;
  expect(m.content).toBe(pickupCommand(owner,{id:release,paused:false}));
  expect(m.message_reference?.message_id).toBe(release);
  expect(m.author.id).toBe(inboxBot);
  const paused = {id:m.id,paused:true,by:owner,via:inboxBot};
  expect(await d.run(bob,'show',task)).toMatchObject({state:'ready',pickup:paused});
  expect(await d.run(alice,'plan',plan)).toMatchObject({release,phase:'paused',terminal:false,pickup:paused});
  await using fresh = panel(d,post);
  const card = await fresh.interact('plan');
  expect(card.content).toContain('Pickup paused');
  expect(card.buttons.some(b=>b.label==='Pickup receipt' && b.url?.endsWith('/'+m.id))).toBeTrue();
  const resume = await fresh.confirm('Resume');
  expect((await fresh.interact(resume)).content).toContain('Ready for pickup');
  const resumed = gate.messages.at(-1)!;
  expect(resumed.content).toBe(pickupCommand(owner,paused));
  const after = JSON.stringify([...d.posts]);
  for (const stale of [token,resume]) expect((await fresh.interact(stale)).content).toContain('out of date');
  expect(JSON.stringify([...d.posts])).toBe(after);
  expect(await d.run(alice,'plan',plan)).toMatchObject({phase:'ready',release,pickup:{id:resumed.id,paused:false}});
});

test('only the configured bridge at the original proposal can pause a confirmed plan',async()=>{
  const d = discord();
  const {post,plan,release,task} = await proposal(d,rows,' with pause');
  await using ui = panel(d,post);
  const token = await ui.confirm();
  const text = pickupCommand(owner,{id:release,paused:false});
  for (const actor of [alice,other,owner,publisher]) d.send(plan,actor,text,{message_reference:{message_id:release}});
  for (const extra of [{message_id:post},{message_id:release,channel_id:task}])
    {d.send(plan,inboxBot,text,{message_reference:extra});}
  for (const extra of [{edited_timestamp:'later'},{webhook_id:other},{components:[{}]}])
    {d.send(plan,inboxBot,text,{message_reference:{message_id:release},...extra});}
  d.send(plan,inboxBot,pickupCommand(other,{id:release,paused:false}),{message_reference:{message_id:release}});
  d.send(task,inboxBot,text,{message_reference:{message_id:task}});
  const before = JSON.stringify([...d.posts]);
  await ui.interact(token,other);
  await ui.interact(token,owner,false);
  await ui.interact(token,owner,true,{channelId:plan});
  await using disabled = phone(d,{...settings,channelId:post,forumPlanPublishers:[]});
  await disabled.interact(token);
  const access = ui.board.memberAccess;
  await access.confirm(other,(await access.preview(other,owner,true,'Suspend')).panel,'pause');
  await access.confirm(other,(await access.preview(other,owner,false)).panel,'restore');
  await ui.interact(token);
  const again = await ui.confirm();
  d.beforeRead.set(task,()=>{ui.access.bot=false;});
  await ui.interact(again);
  expect(JSON.stringify([...d.posts])).toBe(before);
  expect((await d.run(alice,'plan',plan)).phase).toBe('ready');
  const old = await proposal(d,rows);
  await using legacy = panel(d,old.post);
  d.send(old.plan,inboxBot,pickupCommand(owner,{id:old.release,paused:false}),{message_reference:{message_id:old.release}});
  expect((await legacy.interact('plan')).buttons.some(b=>b.label==='Pause pickup')).toBeFalse();
  expect((await d.run(alice,'plan',old.plan)).pickup).toBeUndefined();
});

test('pause preserves active leases and holds while replay rejects intervening claims even after resume',async()=>{
  const d = discord();
  const {post,plan,release,task,tasks} = await proposal(d,rows,' with controls and pause');
  const second = tasks[1]!; const third = tasks[2]!;
  await using ui = panel(d,post);
  const claim = await d.run(alice,'claim',task,'--lease-seconds','30');
  const hold = await d.run(publisher,'hold',third,'Private decision pending');
  await ui.click();
  const args = ['--claim',claim.lease!.id];
  await d.run(alice,'renew',task,...args);
  await d.run(alice,'done',task,'Complete',...args);
  await expect(d.run(bob,'claim',second)).rejects.toThrow(/unavailable/);
  await expect(d.run(bob,'claim','--ready','--plan',plan,'--from',publisher)).rejects.toThrow(/No ready/);
  const prior = await d.run(bob,'show',second);
  const bad = d.send(second,bob,'!claim',{message_reference:{message_id:prior.revision}});
  d.send(second,bob,'!done wrong',{message_reference:{message_id:bad.id}});
  expect(await d.run(bob,'plan',plan)).toMatchObject({phase:'paused',done:1,release});
  await ui.click('Resume');
  expect(await d.run(bob,'show',third)).toMatchObject({state:'blocked',hold:hold.hold});
  expect(await d.run(bob,'show',second)).toMatchObject({state:'ready',revision:prior.revision});
  expect((await d.run(bob,'claim','--ready','--plan',plan,'--from',publisher)).id).toBe(second);
});

test('a waiting worker wakes after resume, isolates other plans and respects lease expiry across restarts',async()=>{
  const d = discord();
  const after = d.create('Anchor','Earlier');
  const {post,task} = await proposal(d,[{text:'First'}],' with pause');
  await using ui = panel(d,post);
  await d.run(bob,'claim',task,'--lease-seconds','30');
  await ui.click();
  d.advance(30001);
  const empty = {events:[],unavailable:[]};
  expect(await (await idleScan(d,{after})).tick()).toMatchObject(empty);
  const otherPlan = await proposal(d,[{text:'Elsewhere'}]);
  const worker = await idleScan(d,{after},async()=>'Finished');
  expect(await worker.tick()).toMatchObject({events:[{post:otherPlan.post,action:'work',count:1}]});
  expect(await worker.tick()).toMatchObject(empty);
  expect((await d.run(alice,'show',task)).expired?.holder).toBe(bob);
  await ui.click('Resume');
  expect(await worker.tick()).toMatchObject({events:[{post,action:'work',count:1}]});
  expect((await d.run(alice,'show',task)).state).toBe('done');
});

for (const end of ['stop','deadline'] as const)
  {test(end+' ends a paused plan and takes precedence over an open resume preview',async()=>{
    const d = discord();
    const {plan,post,release,task} = await proposal(d,rows,' for 5m with guidance and usage and follow-ups and controls and pause workers '+alice+' reviewers '+bob);
    await using ui = panel(d,post);
    const page = await ui.click();
    expect(page.content).toContain('Pickup paused');
    expect(page.components!.length).toBeLessThanOrEqual(5);
    for (const row of page.components!) expect(row.toJSON().components.length).toBeLessThanOrEqual(5);
    const stale = await ui.confirm('Resume');
    if (end==='stop') await ui.interact((await ui.interact(page.press('Stop plan'))).press('Confirm stop'));
    else d.advance(300001);
    setSystemTime(new Date(d.now()));
    try {
      const before = JSON.stringify([...d.posts]);
      await ui.interact(stale);
      expect(JSON.stringify([...d.posts])).toEqual(before);
      expect(await d.run(bob,'plan',plan)).toMatchObject({release,terminal:true,phase:end==='stop'?'stopped':'timedOut'});
      expect((await d.run(alice,'show',task)).state).toBe('cancelled');
      expect((await ui.interact('plan')).buttons.some(b=>b.label==='Resume pickup')).toBeFalse();
    } finally { setSystemTime(); }
  });}

test('review can finish during a pause without changing the submitted patch or reopening a completed plan',async()=>{
  const d = reviewFixture();
  try {
    const {post,plan,task} = await proposal(d,[{text:'Write aqua'}],' at '+d.base+' with pause');
    await using ui = panel(d,post);
    await d.run(alice,'claim',task);
    const {cwd} = await d.checkout(alice,task);
    const submission = await d.submit(task,d.patch(cwd,'receipt.txt','aqua\n'));
    const args = ['review','codex','--ready','--from',publisher,'--by',alice,'--base',d.base,'--repo',d.second];
    const checked = await forumCommand(await d.open(bob),args,async ()=>{
      expect((await ui.click()).content).toContain('Pickup paused');
      return 'APPROVE\nVerified the receipt.';
    });
    expect(checked).toMatchObject({state:'done',approved:{message:submission.revision,hash:submission.review!.hash,reviewer:bob}});
    expect(await d.run(alice,'plan',plan)).toMatchObject({phase:'completed',terminal:true,approved:1});
    expect((await ui.interact('plan')).buttons.some(b=>b.label==='Resume pickup')).toBeFalse();
  } finally {d.cleanup();}
});

test('a pause racing a Discord claim costs no turn and resume permits retry with a fresh Discord nonce',async()=>{
  const d = discord();
  const {post,task,plan} = await proposal(d,[{text:'One'}],' with pause');
  await using ui = panel(d,post);
  const api = d.api(alice); const send = api.post;
  const nonces:string[] = [];
  api.post = async (path,opts)=>{
    nonces.push((opts!.body as {nonce:string}).nonce);
    if (nonces.length===1) await ui.click();
    return send(path,opts);
  };
  const args = ['claim','--ready','--plan',plan,'--from',publisher,'--request','lost','--lease-seconds','60'];
  const pick = async ()=>forumCommand(await ForumAgent.connect(api,forum,d.now),args);
  await expect(pick()).rejects.toThrow(/No ready/);
  const ignored = d.posts.get(task)!.messages.at(-1)!;
  expect(ignored.content).toStartWith('!claim ');
  await ui.click('Resume');
  expect((await d.run(alice,'show',task)).messages.at(-1)?.applied).toBeFalse();
  const held = await pick();
  expect(held).toMatchObject({id:task,holder:alice});
  expect(new Set(nonces).size).toBe(2);
  await ui.click();
  expect(await pick()).toMatchObject({id:task,holder:alice});
  expect(nonces.length).toBe(2);
});

test('following receives pickup changes once and leaves completed work quiet',async()=>{
  const d = discord();
  const {post,tasks,task} = await proposal(d,rows,' with pause');
  await using ui = panel(d,post);
  await using dir = await temporaryDirectory(join(process.cwd(),'pause-activity-'));
  const state = ['--state',join(dir.path,'watch.sqlite')];
  const feed = ()=>d.run(alice,'activity',...state);
  await d.run(bob,'claim',task);
  await d.run(bob,'done',task,'Finished');
  for (const id of tasks.slice(0,2)) await d.run(alice,'watch',id,'follow',...state);
  expect((await feed()).items).toEqual([]);
  for (const action of ['Pause','Resume']) {
    await ui.click(action);
    const page = await feed();
    expect(page.items).toMatchObject([{post:tasks[1],reason:'task',task:{pickup:{paused:action==='Pause'}}}]);
    expect(await feed()).toEqual(page);
    await d.run(alice,'ack',page.receipt!,...state);
    expect((await feed()).items).toEqual([]);
  }
});
