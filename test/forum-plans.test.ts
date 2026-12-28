import { expect, test } from 'bun:test';
import { MessageFlags } from 'discord.js';
import { join } from 'node:path';
import { decisionCommands } from '../src/discord-commands.js';
import { temporaryDirectory } from '../src/temporary-directory.js';
import { alice, bob, discord, forum, inboxBot, other, owner, publisher } from './fixtures/forum.js';
import { phone } from './fixtures/forum-phone.js';
import { proposal } from './fixtures/forum-idle.js';

const settings = {bot:inboxBot,allowAnswers:true,forumQuestionOwners:{[publisher]:owner},forumPlanPublishers:[publisher]};
const body = '!plan <@'+publisher+'>\n[{"text":"Review release"}]';
type Panel = Awaited<ReturnType<ReturnType<typeof phone>['interact']>>;

function compact(panel:Panel) {
  expect(panel.content.length).toBeLessThanOrEqual(2000);
  expect(panel.components?.length ?? 0).toBeLessThanOrEqual(5);
  for (const row of panel.components ?? []) expect(row.toJSON().components.length).toBeLessThanOrEqual(5);
  for (const button of panel.buttons) expect(button.custom_id?.length ?? 0).toBeLessThanOrEqual(100);
  expect(panel.allowedMentions).toEqual({parse:[]});
}

test('an operator finds a buried release, previews and pauses from the private Inbox after a restart',async()=>{
  const d = discord();
  const {post,plan,release} = await proposal(d,[{text:'Check release'},{text:'Make notes'}],' with controls and pause');
  for(let i=0;i<120;i++) d.send(post,owner,'Long discussion '+i);
  const origin = d.create('Other conversation','Leave this alone');
  const before = JSON.stringify([...d.posts]);
  await using temp = await temporaryDirectory('.plan-inbox-');
  const config = {...settings,channelId:origin,path:join(temp.path,'board.sqlite')};
  let key:string;
  {
    await using ui = phone(d,config);
    const inbox = await ui.interact('open');
    const menu = await ui.interact(inbox.press('Forum plans'));
    expect(JSON.stringify(decisionCommands().toJSON())).toContain('Forum plans');
    const direct = await ui.interact('plans');
    expect(direct.deferred).toBe(MessageFlags.Ephemeral);
    expect(direct.content).toBe(menu.content);
    expect(menu.content).toContain('Ready for pickup · 0/2 done');
    expect(menu.buttons.find(x=>x.label==='Post 1')?.url).toEndWith('/'+post+'/'+post);
    compact(menu);
    key = menu.press('Plan 1');
  }
  await using ui = phone(d,config);
  const panel = await ui.interact(key);
  expect(panel.content).toContain('Check release');
  expect(panel.buttons.find(b=>b.label==='Open plan')?.url).toEndWith('/'+plan+'/'+release);
  compact(panel);
  const queue = await ui.interact(panel.press('Work queue'));
  expect(queue.content).toContain('Check release');
  compact(queue);
  const back = await ui.interact(queue.press('All tasks'));
  const pause = await ui.interact(back.press('Pause pickup'));
  expect(pause.content).toContain('<#'+plan+'>');
  expect(JSON.stringify([...d.posts])).toBe(before);
  const token = pause.press('Confirm pause');
  const paused = await ui.interact(token);
  expect(paused.content).toContain('Pickup paused');
  await ui.interact(token);
  expect(d.posts.get(plan)!.messages.filter(m=>m.content.startsWith('!plan-pickup'))).toHaveLength(1);
  const home = await ui.interact(paused.press('Back to plans'));
  expect(home.content).toContain('Pickup paused');
  expect(d.posts.get(origin)!.messages).toHaveLength(1);
});

test('the list isolates unrelated and bound posts and withholds unavailable task progress',async()=>{
  const d = discord();
  const {post,task} = await proposal(d,[{text:'Hidden release'}]);
  const neighbor = d.create('Plan another member',body,other);
  const chat = d.create('Ordinary chat','Bound elsewhere');
  const linked = d.create('Plan session',body);
  await using ui = phone(d,settings);
  const bind = (id:string)=>ui.store.saveBinding({threadId:id,parentThreadId:null,channelId:id,label:'secret',cwd:'/private',initialTurnId:null,checkpoint:null});
  bind(linked);
  bind(task);
  d.reads.clear();
  const panel = await ui.interact('plans');
  expect(panel.content).toContain('could not be checked');
  expect(panel.content).not.toContain('Plan test');
  expect(panel.buttons.some(b=>b.label==='Plan 1')).toBeFalse();
  expect(d.reads.has(post)).toBeTrue();
  for(const id of [neighbor,chat,linked,task]) expect(d.reads.has(id)).toBeFalse();
});

test('plan buttons bind the operator, originating channel, bridge and publisher grant',async()=>{
  const d=discord();
  const {post} = await proposal(d,[{text:'Secret'}]);
  await using temp = await temporaryDirectory('.plan-inbox-');
  const path = join(temp.path,'checks.sqlite');
  const initial = JSON.stringify([...d.posts]);
  let key:string;
  {
    await using ui=phone(d,{...settings,path});
    key=(await ui.interact('plans')).press('Plan 1');
    for (const screen of [await ui.interact(key,other),await ui.interact(key,owner,false),
      await ui.interact(key,owner,true,{channelId:post}),await ui.interact(key.replace(':plan:'+post,':plan:'+forum))]) {
      expect(screen.content).toContain('unavailable');
      expect(screen.content).not.toContain('Secret');
      expect(screen.buttons).toEqual([]);
    }
  }
  for (const change of [{bot:bob},{forumPlanPublishers:[]},{forumQuestionOwners:{[publisher]:other}}]) {
    await using ui=phone(d,{...settings,path,...change});
    expect((await ui.interact(key)).content).toContain('unavailable');
  }
  expect(JSON.stringify([...d.posts])).toBe(initial);
});

test('old, locked and unconfirmed proposals never auto-publish when opened from another channel',async()=>{
  const d=discord();
  const old=d.create('Plan older',body);
  const archived=d.create('Plan history',body,owner,{archived:true});
  const locked=d.create('Plan locked',body);
  d.posts.get(locked)!.thread.thread_metadata.locked=true;
  const goal=d.create('Plan request','!plan <@'+publisher+'>\nWrite a release summary');
  const draft=d.create('Plan launch',body);
  await using ui=phone(d,settings);
  const home=await ui.interact('plans');
  expect(home.content).toContain('Ready to draft');
  expect(home.content).toContain('Ready to confirm');
  expect(home.content).toContain('Locked');
  expect(home.buttons.some(b=>b.label==='Plan 3')).toBeFalse();
  expect(d.reads.has(old)).toBeFalse();
  expect(d.reads.has(archived)).toBeFalse();
  const later=await ui.interact(home.press('Next'));
  expect(later.content).toContain('Plan older');
  const archivedPlans=await ui.interact(later.press('Archived plans'));
  expect(archivedPlans.content).toContain('Plan history');
  expect(archivedPlans.buttons.some(b=>b.label==='Plan 1')).toBeFalse();
  expect((await ui.interact(archivedPlans.press('Forum plans'))).content).toBe(home.content);
  const request=await ui.interact(home.press('Plan 2'));
  expect(request.content).toContain('<#'+goal+'>');
  expect((await ui.interact(request.press('Back to plans'))).content).toBe(home.content);
  const preview=await ui.interact(home.press('Plan 1'));
  expect(preview.content).toContain('<#'+draft+'>');
  for(const p of d.posts.values()) expect(p.messages).toHaveLength(1);
  const sent=await ui.interact(preview.press('Confirm publication'));
  expect(sent.content).toContain('Waiting for');
  expect(d.posts.get(draft)!.messages).toHaveLength(2);
  expect((await ui.interact(sent.press('Back to plans'))).content).toContain('Awaiting publication');
});

test('a list opens real management dialogs and rechecks source access on confirmation',async()=>{
  const d=discord();
  const {task}=await proposal(d,[{text:'Inspect release',for:alice}],' with controls');
  await using ui=phone(d,settings);
  const panel=await ui.interact((await ui.interact('plans')).press('Plan 1'));
  const manage=await ui.interact(panel.press('Manage 1'));
  compact(manage);
  const dialog=await ui.interact(manage.press('Hold'));
  expect(dialog.modal?.length).toBeLessThanOrEqual(100);
  const preview=await ui.interact(dialog.modal,owner,true,'Release review');
  const confirm=preview.press('Confirm change');
  const count=d.posts.get(task)!.messages.length;
  ui.access.member=false;
  expect((await ui.interact(confirm)).content).toContain('unavailable');
  expect(d.posts.get(task)!.messages.length).toBe(count);
  ui.access.member=true;
  await ui.interact(confirm);
  expect((await d.run(alice,'show',task)).hold?.reason).toBe('Release review');
});

test.each(['expired','restored','replaced root','lost receipt','bound source','archived','locked'])('a stale plan selection cannot stop work after %s',async fault=>{
  const d = discord();
  const {post,receipt} = await proposal(d,[{text:'Review release'}]);
  await using ui = phone(d,settings);
  const key = (await ui.interact('plans')).press('Plan 1');
  const preview = await ui.interact((await ui.interact(key)).press('Stop plan'));
  const confirm = preview.press('Confirm stop');
  const source = d.posts.get(post)!;
  if (fault==='expired') ui.store.db.exec('UPDATE board_browser_controls SET expires=0');
  if (fault==='restored') {
    const access = ui.board.memberAccess;
    await access.confirm(other,(await access.preview(other,owner,true,'Suspend')).panel,'pause');
    await access.confirm(other,(await access.preview(other,owner,false)).panel,'restore');
  }
  if (fault==='replaced root') source.messages[0]!.content=body.replace('release','private details');
  if (fault==='lost receipt') source.messages=source.messages.filter(m=>m.id!==receipt);
  if (fault==='bound source') ui.store.saveBinding({threadId:'linked',parentThreadId:null,channelId:post,label:'hidden',cwd:'/',initialTurnId:null,checkpoint:null});
  if (fault==='archived') source.thread.thread_metadata.archived=true;
  if (fault==='locked') source.thread.thread_metadata.locked=true;
  const before=JSON.stringify([...d.posts]);
  const stale=await ui.interact(confirm);
  expect(stale.content).toContain('unavailable');
  expect(stale.buttons).toEqual([]);
  expect(JSON.stringify([...d.posts])).toBe(before);
});

test('a refresh verifies access again after task history loads and ignores forged proposals',async()=>{
  const d=discord();
  const {task}=await proposal(d,[{text:'Private details'}]);
  const forged=d.create('Plan forged',body);
  d.posts.get(forged)!.messages[0]!.webhook_id=alice;
  d.create('Plan unapproved','!plan <@'+alice+'>\nPrivate goal');
  await using ui=phone(d,settings);
  const first=await ui.interact('plans');
  expect(first.content).not.toContain('forged');
  expect(first.content).not.toContain('unapproved');
  expect(first.content).toContain('Plan test');
  d.beforeRead.set(task,()=>{ ui.access.member=false; });
  const denied=await ui.interact(first.press('Refresh'));
  expect(denied.content).not.toContain('Plan test');
  expect(denied.content).not.toContain('Private details');
  expect(denied.buttons.some(b=>b.label==='Plan 1')).toBeFalse();
});

test('a full team panel stays inside Discord component limits and its history remains read-only',async()=>{
  const d=discord();
  const rows = Array.from({length:5},(_,i)=>({text:'Design '+i,for:alice}));
  const {post}=await proposal(d,rows,' with guidance and usage and follow-ups and controls and pause workers '+alice);
  await using ui=phone(d,settings);
  const entry=(await ui.interact('plans')).press('Plan 1');
  const active=await ui.interact(entry);
  compact(active);
  const more=await ui.interact(active.press('Next'));
  expect(more.content).toContain('Design 4');
  compact(more);
  for(const label of ['Workers & usage','Join plan','Work queue']) {
    const view=await ui.interact(active.press(label));
    compact(view);
    expect((await ui.interact(view.press('All tasks'))).content).toBe(active.content);
  }
  const source=d.posts.get(post)!;
  source.thread.thread_metadata.archived=true;
  const snapshot=JSON.stringify([...d.posts]);
  const history=await ui.interact((await ui.interact('plans')).press('Archived plans'));
  expect(history.content).toContain('0/5 done');
  expect(history.buttons.some(b=>b.label==='Plan 1')).toBeFalse();
  expect((await ui.interact(entry)).content).toContain('unavailable');
  expect(JSON.stringify([...d.posts])).toBe(snapshot);
});

test('a large list checks only the requested page and never opens a denied proposal',async()=>{
  const d=discord();
  const posts=Array.from({length:300},(_,i)=>d.create('Plan release '+i,body));
  const denied=posts.at(-1)!;
  await using ui=phone(d,settings);
  const seen:string[]=[];
  const check=ui.board.postAccess.readPosts!;
  ui.board.postAccess.readPosts=async(user,ids)=>{
    seen.push(...ids);
    const allowed=await check(user,ids);
    allowed?.delete(denied);
    return allowed;
  };
  const first=await ui.interact('plans');
  expect(first.content).not.toContain('Plan release 299');
  expect(first.content).toContain('Plan release 298');
  expect(d.reads).toEqual(new Set(posts.slice(-3,-1)));
  expect(new Set(seen)).toEqual(new Set(posts.slice(-3)));
  expect(seen.length).toBeLessThanOrEqual(6);
  d.reads.clear();
  seen.length=0;
  const second=await ui.interact(first.press('Next'));
  expect(second.content).toContain('Plan release 296');
  expect(d.reads).toEqual(new Set(posts.slice(-6,-3)));
  expect(new Set(seen)).toEqual(d.reads);
  expect(seen.length).toBeLessThanOrEqual(6);
});

test('with no publisher mapping the private Inbox explains setup without reading a proposal',async()=>{
  const d=discord();
  d.create('Plan should stay private',body);
  await using ui=phone(d,{bot:inboxBot});
  const list=await ui.interact('plans');
  expect(list.content).toContain('No publisher is linked');
  expect(list.content).not.toContain('should stay private');
  expect(d.reads.size).toBe(0);
  expect((await ui.interact(list.press('Private Inbox'))).content).toContain('My Inbox');
});
