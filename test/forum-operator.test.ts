import {expect,test} from 'bun:test';
import {join} from 'node:path';
import {forumCommand} from '../src/forum-cli.js';
import {managementReceipt} from '../src/forum-management.js';
import {alice,bob,carol,discord,inboxBot,other,owner,publisher} from './fixtures/forum.js';
import {reply} from './fixtures/forum-discussion.js';
import {phone} from './fixtures/forum-phone.js';
import {reviewFixture} from './fixtures/forum-review.js';

const tag = '700000000000000001';
const grant = ['--inbox',owner,'--via',inboxBot,'--operator',owner];
const settings = {bot:inboxBot,allowAnswers:true,forumQuestionOwners:{[publisher]:owner}};
type Phone = ReturnType<typeof phone>;
type Board = ReturnType<typeof discord>;
const create = (d:Board,name='Report',...args:string[])=>d.run(publisher,'create',name,'Choose a frame.',...grant,...args);
const show = (d:Board,post:string)=>d.run(bob,'show',post);

async function menu(ui:Phone,number=1) {
  return ui.interact((await ui.interact('tasks')).press('Manage '+number));
}

async function preview(ui:Phone,label:string,value?:string,number=1) {
  const page = await ui.interact((await menu(ui,number)).press(label));
  if (!page.modal) return page;
  return ui.interact(page.modal,owner,true,value);
}

async function control(ui:Phone,label:string,value?:string,number=1) {
  const page = await preview(ui,label,value,number);
  expect(page.content).toContain('Public reply');
  const key = page.press('Confirm change');
  expect((await ui.interact(key)).content).toContain('View receipt');
  return key;
}

test('the named operator can pause, delegate, resume, release, reopen and cancel a lead task from a phone',async()=>{
  const d = discord();
  const {id} = await create(d,'Task','--request','report','--for',alice);
  await using ui = phone(d,settings);
  const messages = d.posts.get(id)!.messages;
  const start = messages.at(-1)!;
  expect(start.content).toContain('with controls');
  await control(ui,'Hold','Check requirements');
  expect(messages.at(-1)?.message_reference?.message_id).toBe(start.id);
  expect(messages.at(-1)?.content).toStartWith('!task-control <@'+owner+'> · !hold Check requirements');
  await control(ui,'Assign',bob);
  expect(await show(d,id)).toMatchObject({state:'blocked',assignee:bob,hold:{reason:'Check requirements'}});
  await control(ui,'Resume');
  await d.run(bob,'claim',id);
  await control(ui,'Release claim');
  await expect(d.run(bob,'done',id,'Late')).rejects.toThrow();
  await control(ui,'Return to pool');
  await d.run(alice,'claim',id);
  await d.run(alice,'fail',id,'Unavailable');
  await control(ui,'Reopen');
  await d.run(carol,'claim',id);
  const confirm = await control(ui,'Cancel task','Superseded');
  await expect(d.run(carol,'done',id,'Late')).rejects.toThrow();
  expect(await show(d,id)).toMatchObject({state:'cancelled',result:'Superseded'});
  expect((await ui.interact(confirm)).content).toContain('View receipt');
  expect(messages.filter(m=>m.content.includes('!cancel Superseded'))).toHaveLength(1);
  const closed = await ui.interact((await ui.interact('tasks')).press('History'));
  expect(closed.content).toContain('Cancelled');
  expect(closed.buttons.some(b=>b.label.startsWith('Manage'))).toBeFalse();
});

test('grant and bridge identity are explicit, independent from permission to answer questions',async()=>{
  const d = discord();
  for (const args of [[...grant,'--operator',owner],[...grant,'--inbox',owner],['--operator',owner],['--inbox',owner,'--via',inboxBot,'--operator',other],
    ...[owner,inboxBot,publisher].map(actor=>[...grant,'--for',actor])])
    {await expect(d.run(publisher,'create','Denied','Brief',...args)).rejects.toThrow();}
  expect(d.posts.size).toBe(0);
  await d.run(publisher,'create','Questions only','Brief',...grant.slice(0,-2),'--request','existing');
  await expect(create(d,'Questions only','--request','existing')).rejects.toThrow();
  await d.run(bob,'create','Other lead','Brief',...grant);
  await d.run(publisher,'create','Other bridge','Brief',...grant.map(v=>v===inboxBot?bob:v));
  await d.run(publisher,'create','Other operator','Brief',...grant.map(v=>v===owner?other:v));
  const {id} = await create(d,'Mine');
  await using ui = phone(d,settings);
  const page = await ui.interact('tasks');
  expect(page.content).toContain('Mine');
  expect(page.content).not.toMatch(/Other|Questions only/);
  expect((await ui.interact('tasks',other)).content).not.toContain('Mine');
  await using noGrant = phone(d,{bot:inboxBot});
  expect((await noGrant.interact('tasks')).content).not.toContain('Mine');
  const link = page.press('Manage 1');
  expect((await ui.interact(link,owner,false)).content).not.toContain('Mine');
  expect((await ui.interact(link,other)).content).not.toContain('Mine');
  expect(d.posts.get(id)!.messages).toHaveLength(1);
});

test('confirmation survives a restart and lost response but respects a revoked mapping, write access and changed revision',async()=>{
  const d = reviewFixture();
  using fixture = {...d,[Symbol.dispose]:d.cleanup};
  const {id} = await create(fixture,'Pending','--request','key');
  const options = {...settings,path:join(d.dir,'phone.sqlite')};
  let confirm:string;
  {
    await using first = phone(d,options);
    confirm = (await preview(first,'Hold','Ask first')).press('Confirm change');
  }
  const row = d.posts.get(id)!;
  {
    await using denied = phone(d,{...options,forumQuestionOwners:{[publisher]:other}});
    expect((await denied.interact(confirm)).content).not.toContain('View receipt');
  }
  await using ui = phone(d,options);
  ui.access.muted=owner;
  expect((await ui.interact(confirm)).content).not.toContain('View receipt');
  ui.access.muted='';
  row.thread.name='Changed';
  expect((await ui.interact(confirm)).content).not.toContain('View receipt');
  row.thread.name='Pending';
  row.thread.thread_metadata.locked=true;
  expect((await ui.interact(confirm)).content).not.toContain('View receipt');
  row.thread.thread_metadata.locked=false;
  expect(row.messages).toHaveLength(2);
  const send = ui.rest.post;
  ui.rest.post=async (...args)=>{await send(...args);throw new Error('Lost Discord receipt');};
  for (let i=0;i<2;i++) expect((await ui.interact(confirm)).content).toContain('View receipt');
  expect(row.messages).toHaveLength(3);
  const cancel = (await preview(ui,'Cancel task','Old reason')).press('Confirm change');
  await d.run(publisher,'assign',id,alice);
  expect((await ui.interact(cancel)).content).not.toContain('View receipt');
  expect(row.messages).toHaveLength(4);
  expect(await show(d,id)).toMatchObject({state:'blocked',assignee:alice});
});

test('only a current receipt by the designated bot applies and reopening a keyed request preserves it',async()=>{
  const d = discord();
  const args = ['--for',alice,'--request','receipt'];
  const {id} = await create(d,'Anchor',...args);
  const view = await (await d.open(alice)).snapshot()(id);
  const revision = view.task.revision;
  const command = managementReceipt(view.task,view.thread,'!hold Wait')!;
  const second = await create(d,'Second');
  d.send(second.id,inboxBot,command,reply(second.id));
  d.send(id,inboxBot,command,reply(id));
  d.send(id,bob,command,reply(revision));
  d.send(id,inboxBot,command.replace('Wait','No'),reply(revision));
  d.send(id,inboxBot,command,{...reply(revision),webhook_id:inboxBot});
  d.send(id,inboxBot,command,{...reply(revision),author:{id:inboxBot,bot:false}});
  d.send(id,inboxBot,command,{...reply(revision),edited_timestamp:new Date().toISOString()});
  d.send(id,owner,'!cancel Stale');
  expect((await show(d,second.id)).state).toBe('ready');
  expect((await show(d,id)).revision).toBe(revision);
  const hold = d.send(id,inboxBot,command,reply(revision));
  expect(await create(d,'Anchor',...args)).toMatchObject({state:'blocked',revision:hold.id});
  await expect(d.run(publisher,'create','Anchor','Choose a frame.',...args,...grant.slice(0,4))).rejects.toThrow();
});

test('a prerequisite change is scoped to older tasks with the same operator, publisher and bridge',async()=>{
  const d = discord();
  const parent = await create(d,'Build');
  const foreign = await d.run(carol,'create','Elsewhere','Leave alone',...grant);
  const untrusted = await d.run(publisher,'create','Permission','No control',...grant.slice(0,4));
  const {id} = await create(d,'Publish');
  await using ui = phone(d,settings);
  for (const invalid of [untrusted.id,id,foreign.id,parent.id+','+parent.id]) {
    const fail = await preview(ui,'Edit prerequisites',invalid);
    expect(fail.buttons.some(b=>b.label==='Confirm change')).toBeFalse();
  }
  expect(d.posts.get(id)!.messages).toHaveLength(1);
  await control(ui,'Edit prerequisites',parent.id);
  expect(await show(d,id)).toMatchObject({needs:[parent.id],state:'waiting'});
  await expect(d.run(alice,'claim',id)).rejects.toThrow();
  await control(ui,'Edit prerequisites','none');
  expect(await show(d,id)).toMatchObject({needs:[],state:'ready'});
  const view = await (await d.open(alice)).snapshot()(id);
  const forged = managementReceipt(view.task,view.thread,'!needs <#'+foreign.id+'>')!;
  d.send(id,inboxBot,forged,reply(view.task.revision));
  expect((await show(d,id)).revision).toBe(view.task.revision);
});

test('changing a pending reviewer keeps the original patch and a fresh delegated worker finishes its review',async()=>{
  const fixture = reviewFixture();
  using d = {...fixture,[Symbol.dispose]:fixture.cleanup};
  d.tags.push({id:tag,name:'Work'});
  const {id} = await create(d,'Fix','--tag',tag,'--base',d.base,'--request','review','--for',alice);
  await d.run(alice,'claim',id);
  const {cwd} = await d.checkout(alice,id);
  const patch = (await d.submit(id,d.patch(cwd,'receipt.txt','first\n'))).review!;
  await using ui = phone(d,settings);
  for (const actor of [alice,bob,publisher,owner,inboxBot])
    {expect((await preview(ui,'Change reviewer',actor)).buttons.some(b=>b.label==='Confirm change')).toBeFalse();}
  const revision = await preview(ui,'Change reviewer',carol);
  expect(revision.content).toContain(patch.hash);
  expect((await ui.interact(revision.press('Confirm change'))).content).toContain('View receipt');
  const view = await show(d,id);
  expect(view.review).toEqual({...patch,reviewer:carol,originalReviewer:bob});
  d.send(id,bob,'!accept '+view.revision+' '+patch.hash,reply(view.revision));
  expect((await show(d,id)).state).toBe('review');
  const role = ['serve','review','claude','--direct','--from-bot',publisher,...grant.slice(0,4),'--post',id,
    '--repo',d.second,'--base',d.base,'--by',alice,'--tag',tag,'--limit','2','--once'];
  const result = await forumCommand(await d.open(carol),role,async (_,prompt)=>{
    expect(prompt).toContain(patch.hash);
    return 'APPROVE\nMatches.';
  });
  expect(result).toMatchObject({events:[{post:id,action:'review'}]});
  expect((await show(d,id)).approved).toEqual({...patch,reviewer:carol});
});

test('a running worker cannot deliver after a phone reassignment and the new worker recovers the same task',async()=>{
  const d = discord();
  d.tags.push({id:tag,name:'Work'});
  const {id} = await create(d,'Preview','--for',alice,'--request','preview','--tag',tag);
  const route = ['serve','work','codex','--text','--direct','--from-bot',publisher,...grant.slice(0,4),
    '--tag',tag,'--post',id,'--once','--limit','2'];
  await using ui = phone(d,settings);
  const lost = await forumCommand(await d.open(alice),route,async ()=>{
    await control(ui,'Assign',bob);
    return 'Late output';
  });
  expect(lost).toMatchObject({events:[],unavailable:[id]});
  expect(await show(d,id)).toMatchObject({state:'ready',assignee:bob});
  expect(d.posts.get(id)!.messages.some(m=>m.content.includes('Late output'))).toBeFalse();
  const fresh = await forumCommand(await d.open(bob),route,async ()=>'First frame.');
  expect(fresh).toMatchObject({events:[{post:id,action:'work'}]});
  expect(await show(d,id)).toMatchObject({state:'done',holder:bob,result:'First frame.'});
});

test('the operator never confirms a changed reviewer patch or a newly inaccessible prerequisite',async()=>{
  const fixture = reviewFixture();
  using d = {...fixture,[Symbol.dispose]:fixture.cleanup};
  const {id} = await create(d,'Patch','--base',d.base);
  await d.run(alice,'claim',id);
  const {cwd} = await d.checkout(alice,id);
  const review = (await d.submit(id,d.patch(cwd,'receipt.txt','first\n'))).review!;
  await using ui = phone(d,settings);
  const button = (await preview(ui,'Change reviewer',carol)).press('Confirm change');
  const file = d.posts.get(id)!.messages.at(-1)!.attachments[0]!;
  d.files.set(file.id,Buffer.alloc(file.size));
  expect((await ui.interact(button)).content).not.toContain('View receipt');
  expect((await show(d,id)).revision).toBe(review.message);
  const parent = await create(d,'Parent');
  const child = await create(d,'Child');
  const connect = (await preview(ui,'Edit prerequisites',parent.id)).press('Confirm change');
  await d.run(publisher,'cancel',parent.id,'Unavailable');
  expect((await ui.interact(connect)).content).not.toContain('View receipt');
  expect((await show(d,child.id)).needs).toEqual([]);
  expect(d.posts.get(child.id)!.messages).toHaveLength(1);
});

test('competing phone confirmations on page three affect one task once and return to that page',async()=>{
  const d = discord();
  const unrelated = d.create('Unrelated','!task',other);
  const posts:string[] = [];
  for (let i=0;i<8;i++) {
    const result = await create(d,'Work '+i,'--for',alice,'--request','case'+i);
    posts.push(result.id);
  }
  d.reads.clear();
  await using ui = phone(d,settings);
  const first = await ui.interact('tasks');
  const second = await ui.interact(first.press('Next'));
  const third = await ui.interact(second.press('Next'));
  expect(third.content).toContain('Work 0');
  const page = await ui.interact(third.press('Manage 2'));
  async function confirm(action:string,value:string) {
    const form = await ui.interact(page.press(action));
    if (!form.modal) throw new Error('Expected a task control dialog.');
    return (await ui.interact(form.modal,owner,true,value)).press('Confirm change');
  }
  const hold = await confirm('Hold','Investigate');
  const replace = await confirm('Assign',bob);
  const results = await Promise.all(Array.from({length:40},(_,i)=>ui.interact(i%2 ? replace : hold)));
  expect(results.filter(r=>r.content.includes('View receipt'))).toHaveLength(20);
  expect(results.filter(r=>r.content.includes('refresh Forum tasks'))).toHaveLength(20);
  expect(d.posts.get(posts[0]!)!.messages.filter(m=>m.content.startsWith('!task-control'))).toHaveLength(1);
  expect(d.reads.has(unrelated)).toBeFalse();
  for (const id of posts.slice(1)) expect(d.posts.get(id)!.messages).toHaveLength(2);
  const back = await ui.interact(results[0]!.press('Forum tasks'));
  expect(back.content).toContain('Page 3');
});
