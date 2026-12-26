import { join } from 'node:path';
import { managementReceipt } from '../src/forum-management.js';
import { reviewFixture } from './fixtures/forum-review.js';
import { expect, setSystemTime, test } from 'bun:test';
import { forumCommand } from '../src/forum-cli.js';
import { alice, bob, discord, inboxBot, other, owner, publisher } from './fixtures/forum.js';
import { phone } from './fixtures/forum-phone.js';

const settings = { bot:inboxBot, allowAnswers:true, forumQuestionOwners:{ [publisher]:owner }, forumPlanPublishers:[publisher] };
const standard = ' with controls';
const rows = '[{"text":"Choose a colour"},{"text":"Write a summary"}]';

async function setup(suffix=standard,d=discord()) {
  const neighbor = d.create('Private chat','Private text',other);
  const source = d.create('Plan delivery','!plan <@'+publisher+'>'+suffix+'\n'+rows);
  const ui = phone(d,{...settings,channelId:source});
  const proposal = await ui.interact('plan');
  await ui.interact(proposal.press('Confirm publication'));
  const route = ['--from',owner,'--via',inboxBot,'--post',source];
  const { plan,release } = await forumCommand(await d.open(publisher),['publish',...route]) as {plan:string;release:string};
  const {tasks} = await d.run(alice,'plan',plan);
  const first = tasks[0]!.id; const second = tasks[1]!.id;
  const panel = () => ui.interact('plan');
  const menu = async (n=1)=>ui.interact((await panel()).press('Manage '+n));
  const preview = async (action:string,value?:string,n=1)=>{
    const screen = await ui.interact((await menu(n)).press(action));
    if (value===undefined) return screen;
    expect(screen.modal).toBeDefined();
    return ui.interact(screen.modal,owner,true,value);
  };
  const confirm = async (action:string,value?:string,n=1)=>{
    const token = (await preview(action,value,n)).press('Confirm change');
    expect((await ui.interact(token)).content).toContain('View receipt');
    return token;
  };
  const show = (id=first)=>d.run(bob,'show',id);
  const snapshot = ()=>JSON.stringify([...d.posts]);
  d.reads.clear();
  return {...d,source,ui,proposal,plan,release,first,second,route,neighbor,panel,menu,preview,confirm,show,snapshot,
    [Symbol.asyncDispose]:()=>ui[Symbol.asyncDispose]() };
}

test('a phone preview is private, then one public receipt hands a claim to another worker',async()=>{
  await using t = await setup(' for 30m with guidance and usage and follow-ups and controls');
  expect(t.proposal.content).toContain('reassign');
  await t.run(alice,'claim',t.first);
  const before = t.snapshot();
  const preview = await t.preview('Assign',bob);
  expect(preview.content).toContain('Ends the current claim');
  expect(preview.content).toContain('<@'+bob+'>');
  expect(t.snapshot()).toBe(before);
  const token = preview.press('Confirm change');
  const results = await Promise.all([t.ui.interact(token),t.ui.interact(token)]);
  expect(results[0].content).toContain('View receipt');
  expect(results[1].content).toEqual(results[0].content);
  expect(await t.show()).toMatchObject({state:'ready',assignee:bob});
  await expect(t.run(alice,'done',t.first,'Late answer')).rejects.toThrow();
  await expect(t.run(alice,'claim',t.first)).rejects.toThrow();
  await t.run(bob,'claim',t.first);
  await t.run(bob,'done',t.first,'Turquoise');
  expect((await t.ui.interact(token)).content).toEqual(results[0].content);
  const receipts = t.posts.get(t.first)!.messages.filter(m=>m.content.startsWith('!plan-control'));
  expect(receipts).toHaveLength(1);
  expect(receipts[0]?.content).toContain('<@'+owner+'>');
  expect(receipts[0]?.author.id).toBe(inboxBot);
  expect(t.reads.has(t.neighbor)).toBe(false);
});

test('control delegation is opt-in and limited to the original confirmed proposal',async()=>{
  await using original = await setup(' with guidance and follow-ups');
  expect((await original.panel()).buttons.map(b=>b.label)).not.toContain('Manage 1');
  const view = await (await original.open(alice)).snapshot()(original.first);
  expect(managementReceipt(view.task,view.thread,'!cancel reason')).toBeUndefined();
  await using t = await setup();
  for (const channelId of [t.first,t.plan]) {
    const panel = await t.ui.interact('plan',owner,true,{channelId});
    expect(panel.buttons.map(b=>b.label)).not.toContain('Manage 1');
  }
  await using removed = phone(t,{...settings,channelId:t.source,forumPlanPublishers:[]});
  expect((await removed.interact('plan')).buttons.map(b=>b.label)).not.toContain('Manage 1');
});

test('hold and resume keep assignment and a failed task can be retried without rerunning its sibling',async()=>{
  await using t = await setup();
  await t.confirm('Hold','Waiting for design');
  expect((await t.show()).state).toBe('blocked');
  await t.confirm('Assign',alice);
  expect((await t.menu()).content).toContain('Waiting for design');
  await expect(t.run(alice,'claim',t.first)).rejects.toThrow();
  await t.confirm('Resume');
  await t.run(alice,'claim',t.first);
  await t.run(alice,'fail',t.first,'Tests failed');
  expect((await t.menu()).content).toContain('Tests failed');
  await t.confirm('Reopen');
  await t.confirm('Return to pool');
  await t.run(bob,'claim',t.first);
  await t.confirm('Release claim');
  expect((await t.show()).state).toBe('ready');
  await t.run(alice,'claim',t.first);
  await t.run(alice,'done',t.first,'Green');
  expect((await t.show(t.second)).state).toBe('ready');
  expect((await t.panel()).buttons.map(b=>b.label)).not.toContain('Manage 1');
});

test('a cancelled prerequisite strands its dependent until the operator explicitly removes the edge',async()=>{
  await using t = await setup();
  await t.confirm('Edit prerequisites','1',2);
  expect(await t.show(t.second)).toMatchObject({needs:[t.plan,t.first],state:'waiting'});
  const before = t.snapshot();
  for (const invalid of ['1','2','3','0','2,2',t.neighbor,'1, 2','2x']) {
    const card = await t.preview('Edit prerequisites',invalid);
    expect(card.buttons.map(b=>b.label)).not.toContain('Confirm change');
  }
  expect(t.snapshot()).toBe(before);
  await t.confirm('Cancel task','Change of plan');
  expect((await t.panel()).content).toContain('Prerequisite cancelled');
  await expect(t.run(bob,'claim',t.second)).rejects.toThrow();
  expect((await t.preview('Edit prerequisites','1',2)).content).toContain('Skip cancelled');
  await t.confirm('Edit prerequisites','none',2);
  expect(await t.show(t.second)).toMatchObject({needs:[t.plan],state:'ready'});
  await t.run(bob,'claim',t.second);
  await t.run(bob,'done',t.second,'Complete');
  expect((await t.show()).state).toBe('cancelled');
});

test('pending questions survive changes to the worker and prerequisites and require an Inbox answer',async()=>{
  await using t = await setup();
  await t.run(alice,'claim',t.first,'--lease-seconds','30');
  const {task} = await (await t.open(alice)).snapshot()(t.first);
  await t.run(alice,'block',t.first,'Which colour?','--claim',task.lease!.id);
  const id = (await t.show()).revision;
  await t.confirm('Assign',bob);
  await t.confirm('Edit prerequisites','2');
  const menu = await t.menu();
  expect(menu.content).toContain('Forum questions');
  expect(menu.buttons.map(b=>b.label)).not.toContain('Resume');
  const view = await (await t.open(bob)).snapshot()(t.first);
  expect(view.task).toMatchObject({state:'blocked',questionId:id,assignee:bob});
  expect(managementReceipt(view.task,view.thread,'!resume')).toBeUndefined();
  await expect(t.run(bob,'claim',t.first)).rejects.toThrow();
});

test('reassigning rework preserves the candidate and leaves acceptance to the independent reviewer',async()=>{
  const d = reviewFixture();
  try {
    await using t = await setup(' at '+d.base+standard,d);
    await d.run(alice,'claim',t.first);
    const {cwd} = await d.checkout(alice,t.first);
    const sent = await d.submit(t.first,d.patch(cwd,'receipt.txt','Aqua\n'));
    expect((await t.menu()).buttons.map(b=>b.label)).not.toContain('Release claim');
    await t.confirm('Assign',alice);
    const view = await (await t.open(bob)).snapshot()(t.first);
    expect(view.task.review).toMatchObject({reviewer:bob,message:sent.revision,requeue:true});
    expect(managementReceipt(view.task,view.thread,'!accept '+view.task.revision+' '+view.task.review!.hash)).toBeUndefined();
    await expect(d.accept(t.first,sent.revision)).rejects.toThrow();
    await d.accept(t.first,view.task.revision);
    expect((await t.show()).state).toBe('done');
  } finally { d.cleanup(); }
});

test('a lost response and a restarted bridge recover the same confirmed public reply',async()=>{
  const d = reviewFixture();
  try {
    await using t = await setup(standard,d);
    const options = {...settings,path:join(d.dir,'controls.db'),channelId:t.source};
    let token:string;
    {
      await using ui = phone(d,options);
      const menu = await ui.interact((await ui.interact('plan')).press('Manage 1'));
      const modal = await ui.interact(menu.press('Hold'));
      token = (await ui.interact(modal.modal,owner,true,'Pending')).press('Confirm change');
      const send = ui.rest.post;
      ui.rest.post = async (...args)=>{ await send(...args); throw new Error('Lost response'); };
      expect((await ui.interact(token)).content).toContain('View receipt');
    }
    const before = t.snapshot();
    await using restarted = phone(d,options);
    expect((await restarted.interact(token)).content).toContain('View receipt');
    expect(t.snapshot()).toBe(before);
  } finally { d.cleanup(); }
});

test.each(['public','member','channel','skip preview','suspended','revoked','locked','archived','stopped','claimed','linked','lost access','expired'])(
  'stale or unauthorized confirmation stays private after %s',async mutation=>{
    await using t = await setup(' for 5m with controls');
    const {ui,source,first} = t;
    let token = (await t.preview('Cancel task','Unavailable')).press('Confirm change');
    if (mutation==='skip preview') token = (await t.menu()).press('Cancel task').replace(':write:',':send:');
    if (mutation==='suspended') {
      const m = ui.board.memberAccess;
      await m.confirm(other,(await m.preview(other,owner,true,'Suspend')).panel,'suspend');
      await m.confirm(other,(await m.preview(other,owner,false)).panel,'restore');
    }
    if (mutation==='revoked') t.posts.get(source)!.messages[1]!.edited_timestamp = new Date().toISOString();
    if (mutation==='locked') ui.access.locked = true;
    if (mutation==='archived') t.posts.get(first)!.thread.thread_metadata.archived = true;
    if (mutation==='stopped') await t.run(publisher,'stop-plan',t.plan,t.release);
    if (mutation==='claimed') await t.run(alice,'claim',first);
    if (mutation==='linked') ui.store.saveBinding({threadId:'private',parentThreadId:null,channelId:first,label:'local',cwd:'/',initialTurnId:null,checkpoint:null});
    if (mutation==='lost access') t.beforeRead.set(first,()=>{ ui.access.member=false; });
    if (mutation==='expired') t.advance(300001);
    const before = t.snapshot();
    setSystemTime(new Date(t.now()));
    try {
      const result = await ui.interact(token,mutation==='member'?other:owner,mutation!=='public',{channelId:mutation==='channel'?first:source});
      expect(result.content).not.toContain('View receipt');
      expect(t.snapshot()).toBe(before);
    } finally { setSystemTime(); }
  });

test('only a matching bridge receipt on this version is replayed, without fetching an outside task',async()=>{
  await using t = await setup();
  const {first,second,neighbor} = t;
  const view = await (await t.open(alice)).snapshot()(first);
  const {thread,task} = view;
  const body = managementReceipt(task,thread,'!assign <@'+bob+'>')!;
  expect(body).toBeTruthy();
  const message_reference = {message_id:task.revision};
  t.send(first,alice,body,{message_reference});
  t.send(first,owner,body,{message_reference});
  t.send(first,inboxBot,body,{message_reference,webhook_id:alice});
  t.send(first,inboxBot,body,{message_reference,edited_timestamp:new Date().toISOString()});
  t.send(first,inboxBot,body,{message_reference:{message_id:second}});
  t.send(first,inboxBot,body.replace(bob,alice),{message_reference});
  t.send(first,inboxBot,body.replace(t.release,t.plan),{message_reference});
  t.send(first,inboxBot,body.replace('!assign <@'+bob+'>','!done pass'),{message_reference});
  t.send(first,inboxBot,managementReceipt(task,thread,'!needs <#'+neighbor+'>')!,{message_reference});
  const sibling = await t.show(second);
  t.send(second,inboxBot,body,{message_reference:{message_id:sibling.revision}});
  expect((await t.show()).revision).toBe(task.revision);
  expect((await t.show(second)).revision).toBe(sibling.revision);
  expect(t.reads.has(neighbor)).toBe(false);
  t.send(first,inboxBot,body,{message_reference});
  expect((await t.show()).assignee).toBe(bob);
  for (const command of ['!claim','!done pass','!accept yes','!resume','!stop-plan','!hold via <@'+inboxBot+'>\nreason']) {
    expect(managementReceipt(task,thread,command)).toBeUndefined();
  }
});

test('opposing previews in two posts cannot introduce a dependency cycle',async()=>{
  await using t = await setup();
  const a = (await t.preview('Edit prerequisites','2')).press('Confirm change');
  const b = (await t.preview('Edit prerequisites','1',2)).press('Confirm change');
  const results = await Promise.all([t.ui.interact(a),t.ui.interact(b)]);
  expect(results.filter(c=>c.content.includes('View receipt'))).toHaveLength(1);
  const states = await Promise.all([t.show(),t.show(t.second)]);
  expect(states.map(x=>x.state).toSorted()).toEqual(['ready','waiting']);
});

test('after lease expiry a stale receipt cannot revoke a new claim by the same worker',async()=>{
  await using t = await setup();
  await t.run(alice,'claim',t.first,'--lease-seconds','30');
  const token = (await t.preview('Release claim')).press('Confirm change');
  t.advance(31000);
  const next = await t.run(alice,'claim',t.first,'--lease-seconds','30');
  const before = t.snapshot();
  expect((await t.ui.interact(token)).content).not.toContain('View receipt');
  expect(t.snapshot()).toBe(before);
  expect((await t.show()).revision).toBe(next.revision);
});

test('a control posted across the deadline never changes the task or receives a success receipt',async()=>{
  await using t = await setup(' for 5m with controls');
  const token = (await t.preview('Hold','Wait')).press('Confirm change');
  const send = t.ui.rest.post;
  t.ui.rest.post = async (...args)=>{ t.advance(300000); return send(...args); };
  const before = (await t.show()).revision;
  expect((await t.ui.interact(token)).content).not.toContain('View receipt');
  expect(await t.show()).toMatchObject({revision:before,state:'cancelled',timedOut:true});
  expect(t.posts.get(t.first)!.messages.at(-1)?.content).toContain('!plan-control');
});

test('a prerequisite cancelled after preview is rejected before any public write',async()=>{
  await using t = await setup();
  const token = (await t.preview('Edit prerequisites','1',2)).press('Confirm change');
  await t.confirm('Cancel task','No longer needed');
  const before = t.snapshot();
  expect((await t.ui.interact(token)).content).not.toContain('View receipt');
  expect(t.snapshot()).toBe(before);
});

test('the phone can control a newly admitted follow-up on the original release',async()=>{
  await using t = await setup(' with follow-ups and controls');
  const modal = await t.ui.interact((await t.panel()).press('Add task'));
  const preview = await t.ui.interact(modal.modal,owner,true,{fields:{brief:'New work',kind:'text',needs:'1'}});
  await t.ui.interact(preview.press('Confirm task'));
  await forumCommand(await t.open(publisher),['serve','publish',...t.route,'--once']);
  const {tasks} = await t.run(alice,'plan',t.plan);
  await t.confirm('Hold','Discuss first',3);
  expect(await t.show(tasks[2]!.id)).toMatchObject({state:'blocked',needs:[t.plan,t.first]});
  await t.confirm('Resume',undefined,3);
  expect((await t.show(tasks[2]!.id)).state).toBe('waiting');
});
