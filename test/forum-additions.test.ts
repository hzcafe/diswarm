import { expect, test } from 'bun:test';
import { ForumAgent } from '../src/forum-agent.js';
import { forumCommand } from '../src/forum-cli.js';
import { alice, bob, discord, forum, inboxBot, other, owner, publisher } from './fixtures/forum.js';
import { phone } from './fixtures/forum-phone.js';

const settings = { bot:inboxBot, allowAnswers:true, forumQuestionOwners:{ [publisher]:owner }, forumPlanPublishers:[publisher] };
const follow = ' with follow-ups';
const initial = '[{"text":"Pick a colour"}]';
type Event = { action:string; task?:string; count?:number };
type Outcome = { events:Event[]; unavailable:string[] };
type Phone = ReturnType<typeof phone>;

async function setup(suffix=follow, body=initial, d=discord()) {
  const neighbor = d.create('Private chat','Private text',other);
  const post = d.create('Plan delivery','!plan <@'+publisher+'>'+suffix+'\n'+body);
  const ui = phone(d,{...settings,channelId:post});
  const proposal = await ui.interact('plan');
  await ui.interact(proposal.press('Confirm publication'));
  const route = ['--from',owner,'--via',inboxBot,'--post',post];
  const { plan,release } = await forumCommand(await d.open(publisher),['publish',...route]) as {plan:string;release:string};
  const status = () => d.run(alice,'plan',plan);
  const first = (await status()).tasks[0]!.id;
  const serve = async (agent?:ForumAgent)=>await forumCommand(agent ?? await d.open(publisher),['serve','publish',...route,'--once']) as Outcome;
  const snapshot = () => JSON.stringify([...d.posts]);
  const panel = () => ui.interact('plan');
  const messages = d.posts.get(plan)!.messages;
  return {...d,neighbor,post,ui,preview:proposal,route,plan,release,first,status,serve,snapshot,panel,messages,
    [Symbol.asyncDispose]:()=>ui[Symbol.asyncDispose]() };
}
type Board = Awaited<ReturnType<typeof setup>>;

async function preview(ui:Phone, fields:Record<string,string>={}) {
  const modal = await ui.interact((await ui.interact('plan')).press('Add task'));
  expect(modal.modal).toBeDefined();
  return ui.interact(modal.modal,owner,true,{fields:{brief:'Write a summary',kind:'text',...fields}});
}

async function request(t:Board, fields:Record<string,string>={}) {
  const card = await preview(t.ui,fields);
  const token = card.press('Confirm task');
  expect((await t.ui.interact(token)).content).toContain('Task requested');
  return token;
}

async function publish(t:Board) {
  const result = await t.serve();
  expect(result.unavailable).toEqual([]);
  expect(result.events[0]?.action).toBe('added');
  return result.events[0]!.task!;
}

test('the operator extends the same live release with a dependent task and one final report',async()=>{
  await using t = await setup(' for 30m with guidance and usage and follow-ups');
  expect(t.preview.content).toContain('add public tasks');
  const { ui,plan,first,release } = t;
  await t.run(alice,'claim',first);
  const original = t.snapshot();
  const card = await preview(ui,{needs:'1',assignee:bob});
  expect(card.content).toContain('<#'+first+'>');
  expect(card.content).toContain('<@'+bob+'>');
  expect(card.content).toContain('public');
  expect(t.snapshot()).toBe(original);
  const token = card.press('Confirm task');
  expect((await ui.interact(token)).content).toContain('Task requested');
  expect((await t.panel()).content).toContain('Waiting for the publisher');
  const second = await publish(t);
  expect(await t.status()).toMatchObject({release,total:2,phase:'running'});
  const child = await t.run(bob,'show',second);
  expect(child).toMatchObject({plan,needs:[plan,first],assignee:bob,state:'waiting',usage:true,operatorGuidance:[]});
  expect(child.deadline).toBe((await t.run(alice,'show',first)).deadline);
  await expect(t.run(bob,'claim',second)).rejects.toThrow();
  const before = t.snapshot();
  await ui.interact(token);
  expect((await t.serve()).events).toEqual([]);
  expect(t.snapshot()).toBe(before);
  await t.run(alice,'done',first,'Use turquoise');
  const result = await forumCommand(await t.open(bob),['serve','work','claude','--publisher',publisher,...t.route,'--text','--limit','1','--once'],async (_,prompt)=>{
    expect(prompt).toContain('Use turquoise');
    expect(prompt).toContain('Write a summary');
    return 'Turquoise it is';
  }) as Outcome;
  expect(result.unavailable).toEqual([]);
  expect(result.events[0]?.count).toBe(1);
  expect((await t.serve()).events[0]?.action).toBe('reported');
  const completed = await t.panel();
  expect(completed.content).toContain('2/2 done');
  expect(()=>completed.press('Add task')).toThrow();
  expect(t.reads.has(t.neighbor)).toBeFalse();
});

test('an accepted request survives the last original answer and gates report until activated',async()=>{
  await using t = await setup();
  await request(t);
  await t.run(alice,'claim',t.first);
  await t.run(alice,'done',t.first,'Done');
  expect(await t.status()).toMatchObject({terminal:false,pendingTask:t.messages.at(-1)?.id});
  const report = await forumCommand(await t.open(publisher),['report',...t.route]);
  expect(report).toMatchObject({terminal:false});
  await publish(t);
  expect(await t.status()).toMatchObject({terminal:false,total:2,done:1,phase:'ready'});
});

test('original plans and task or release views have no authority to append',async()=>{
  await using plain = await setup('');
  await using t = await setup();
  for (const panel of [await plain.panel(),...await Promise.all([t.plan,t.first].map(channelId=>t.ui.interact('plan',owner,true,{channelId})))])
    {expect(()=>panel.press('Add task')).toThrow();}
});

test.each(['third party','public','linked','muted','access','stopped','locked','archived','finished','changed'])('no public write from an invalid preview after %s',async change=>{
  await using t = await setup();
  const token = (await preview(t.ui)).press('Confirm task');
  if (change==='linked') t.ui.store.saveBinding({threadId:'private',parentThreadId:null,channelId:t.first,label:'local',cwd:'/',initialTurnId:null,checkpoint:null});
  if (change==='muted') t.ui.access.muted=owner;
  if (change==='access') t.ui.access.member=false;
  if (change==='stopped') await t.run(publisher,'stop-plan',t.plan,t.release);
  if (change==='locked') t.posts.get(t.plan)!.thread.thread_metadata.locked=true;
  if (change==='archived') t.posts.get(t.plan)!.thread.thread_metadata.archived=true;
  if (change==='finished') {
    await t.run(alice,'claim',t.first);
    await t.run(alice,'done',t.first,'Complete');
  }
  if (change==='changed') t.posts.get(t.post)!.messages[0]!.edited_timestamp='changed';
  const before = t.snapshot();
  await t.ui.interact(token,change==='third party' ? other : owner,change!=='public');
  expect(t.snapshot()).toBe(before);
});

test('the preview rejects other sources, cancelled or external dependencies and mismatched roles',async()=>{
  await using t = await setup(follow,'[{"text":"one"},{"text":"two"}]');
  await t.run(publisher,'cancel',t.first);
  const original = t.snapshot();
  const attempts:Array<Record<string,string>> = [{needs:'1'},{needs:'3'},{needs:t.neighbor},{needs:'2,2'},{assignee:publisher},{assignee:'invalid'},{kind:'code'},{brief:'  '}];
  for (const fields of attempts) {
    const card = await preview(t.ui,fields);
    expect(card.content).toContain('Check the brief');
    expect(()=>card.press('Confirm task')).toThrow();
  }
  expect(t.snapshot()).toBe(original);
});

test('duplicate clicks, a lost phone acknowledgement and stale forms preserve the ordered requests',async()=>{
  await using t = await setup();
  const {ui} = t;
  const initialCard = await preview(ui);
  const edit = await ui.interact(initialCard.press('Edit'));
  expect(edit.value).toBe('Write a summary');
  const edited = await ui.interact(edit.modal,owner,true,{fields:{brief:'First',kind:'text'}});
  const token = edited.press('Confirm task');
  const send = ui.rest.post;
  ui.rest.post = async (...args)=>{ await send(...args); throw new Error('Lost response'); };
  const replies = await Promise.all([token,token,initialCard.press('Confirm task')].map(id=>ui.interact(id)));
  expect(replies.filter(r=>r.content.includes('Task requested'))).toHaveLength(2);
  expect(t.messages.filter(m=>m.content.startsWith('!plan-add'))).toHaveLength(1);
  const first = await publish(t);
  await request(t,{brief:'Second',needs:'1, 2'});
  const second = await publish(t);
  expect((await t.run(alice,'show',second)).needs).toEqual([t.plan,t.first,first]);
  const saved = t.snapshot();
  expect((await ui.interact(token)).content).toContain('Task requested');
  expect((await t.serve()).events).toEqual([]);
  expect(t.snapshot()).toBe(saved);
  expect((await t.status()).tasks.map(v=>v.title)).toEqual(['Pick a colour','First','Second']);
});

async function interrupt(t:Board, at:number, after?:()=>Promise<void>) {
  const rest = t.api(publisher);
  const send = rest.post;
  let writes = 0;
  rest.post = async (...args)=>{
    if (writes===at) throw new Error('Disconnected');
    const saved = await send(...args);
    if (++writes===at) {
      await after?.();
      throw new Error('Lost response');
    }
    return saved;
  };
  await t.serve(await ForumAgent.connect(rest,forum,t.now));
  expect(writes).toBe(at);
}

test.each([1,2,3])('publication recovers on another host after write %i, with no premature claims',async at=>{
  await using t = await setup();
  await request(t);
  await interrupt(t,at);
  const post = [...t.posts.keys()].at(-1)!;
  if (at<3) {
    await expect(t.run(alice,'claim',post)).rejects.toThrow();
    expect((await t.status()).total).toBe(1);
  }
  const before = t.posts.size;
  await t.serve();
  expect(t.posts.size).toBe(before);
  expect((await t.status()).total).toBe(2);
  expect((await t.run(bob,'claim',post)).holder).toBe(bob);
  expect(t.messages.filter(m=>m.content.startsWith('**Task added**'))).toHaveLength(1);
});

test.each(['stop','deadline','withdraw'])('an interrupted activation cannot escape a %s',async reason=>{
  await using t = await setup(' for 5m'+follow);
  await request(t);
  await interrupt(t,2,async()=>{
    if (reason==='stop') await t.run(publisher,'stop-plan',t.plan,t.release);
    if (reason==='deadline') t.advance(300001);
    if (reason==='withdraw') t.messages.at(-1)!.edited_timestamp = 'changed';
  });
  const task = [...t.posts.keys()].at(-1)!;
  await t.serve();
  expect(t.messages.filter(m=>m.content.startsWith('**Task added**'))).toHaveLength(0);
  await expect(t.run(alice,'claim',task)).rejects.toThrow();
  expect((await t.status()).total).toBe(1);
});

test.each(['edited request','deleted request','edited link','wrong channel','changed task'])('fail closed on %s after publication',async reason=>{
  await using t = await setup();
  await request(t);
  const task = await publish(t);
  const receipt = t.messages.at(-1)!;
  if (reason==='edited request') t.messages.at(-2)!.edited_timestamp='changed';
  if (reason==='deleted request') t.messages.splice(-2,1);
  if (reason==='edited link') receipt.edited_timestamp='changed';
  if (reason==='wrong channel') receipt.message_reference!.channel_id=t.neighbor;
  if (reason==='changed task') t.posts.get(task)!.messages[0]!.content+='r';
  const before = t.snapshot();
  await expect(t.status()).rejects.toThrow();
  await expect(t.run(alice,'claim',task)).rejects.toThrow();
  expect(t.snapshot()).toBe(before);
});

test('a cancelled prerequisite resolves the pending request and leaves the operator free to choose the next task',async()=>{
  await using t = await setup(follow,'[{"text":"One"},{"text":"Two"}]');
  await request(t,{needs:'1'});
  await t.run(publisher,'cancel',t.first);
  const count = t.posts.size;
  expect((await t.serve()).events[0]?.action).toBe('declined');
  expect(t.posts.size).toBe(count);
  expect((await t.panel()).content).toContain('prerequisite was cancelled');
  await request(t,{needs:'2'});
  await publish(t);
  expect((await t.status()).total).toBe(3);
});

test('deleting an acceptance after a worker answers never makes the same request runnable twice',async()=>{
  await using t = await setup();
  await request(t);
  const task = await publish(t);
  await t.run(alice,'claim',task);
  await t.run(alice,'done',task,'Already finished');
  t.messages.pop();
  const before = t.snapshot();
  const replay = await t.serve();
  expect(replay.unavailable).toEqual([t.post]);
  expect(t.snapshot()).toBe(before);
  await expect(t.run(bob,'claim',task)).rejects.toThrow();
});

test('a premature claim arriving just before the release receipt stays invalid after activation',async()=>{
  await using t = await setup();
  const sibling = t.create('Other work','Unrelated',publisher);
  await request(t);
  const rest = t.api(publisher);
  const send = rest.post;
  let writes = 0;
  rest.post = async (...args)=>{
    if (++writes===3) {
      const post = [...t.posts.values()].at(-1)!;
      const ref = post.messages.at(-1)!.id;
      t.send(post.thread.id,alice,'!claim',{message_reference:{message_id:ref}});
    }
    return send(...args);
  };
  const event = await t.serve(await ForumAgent.connect(rest,forum,t.now));
  expect(event.events[0]?.action).toBe('added');
  expect(t.reads.has(sibling)).toBeFalse();
  const id = event.events[0]!.task!;
  const view = await t.run(bob,'show',id);
  expect(view.state).toBe('ready');
  expect(view.messages.at(-1)?.applied).toBeFalse();
  expect((await t.run(bob,'claim',id)).holder).toBe(bob);
  const gate = await t.run(alice,'show',t.plan);
  expect(gate.messages.find(m=>m.text.startsWith('!plan-add'))?.applied).toBeTrue();
});
