import { expect, test } from 'bun:test';
import { forumCommand } from '../src/forum-cli.js';
import { inboxStop } from '../src/forum-delegation.js';
import { alice, bob, discord, inboxBot, other, owner, publisher } from './fixtures/forum.js';
import { phone } from './fixtures/forum-phone.js';

const settings = { bot:inboxBot, allowAnswers:true, forumQuestionOwners:{ [publisher]:owner }, forumPlanPublishers:[publisher] };
const rows = [{ text:'First', key:'one' },{ text:'Second', needs:['one'] },{ text:'Third' }];

async function setup() {
  const d = discord();
  const source = d.create('Plan', '!plan <@' + publisher + '>\n' + JSON.stringify(rows));
  const options = { ...settings, channelId:source };
  const ui = phone(d,options);
  const dialog = await ui.interact('plan');
  expect(dialog.content).toContain('through <@' + inboxBot + '>');
  await ui.interact(dialog.press('Confirm publication'));
  const route = ['--post',source,'--from',owner,'--via',inboxBot];
  const { plan, release } = await forumCommand(await d.open(publisher),['publish',...route]) as { plan:string; release:string };
  const gate = d.posts.get(plan)!;
  const id = (title:string) => [...d.posts.values()].find(p => p.thread.name === title)!.thread.id;
  const first = id('First'); const second = id('Second'); const third = id('Third');
  const snapshot = () => JSON.stringify([...d.posts.values()]);
  const show = (channelId = source, control = 'plan') => ui.interact(control,owner,true,{channelId});
  const preview = async (channel = source) => show(channel,(await show(channel)).press('Stop plan'));
  const confirm = async (channel = source) => (await preview(channel)).press('Confirm stop');
  return { ...d, source, plan, release, gate, route, options, first, second, third, snapshot, ui, show, preview, confirm,
    [Symbol.asyncDispose]:() => ui[Symbol.asyncDispose]() };
}

test('the operator can preview, back out and stop from the proposal, release and each member without leaving the conversation', async () => {
  await using t = await setup();
  const unrelated = t.create('Neighbor','!task',other);
  await t.run(alice,'claim',t.first);
  await t.run(bob,'claim',t.third);
  await t.run(bob,'done',t.third,'Keep this');
  t.reads.clear();
  const before = t.snapshot();
  for (const post of [t.source,t.plan,t.first,t.second,t.third]) {
    const page = await t.preview(post);
    expect(page.content).toContain('Cancel **2** unfinished · 1 claimed');
    expect(page.content).toContain('Keep 1 completed');
    expect(page.content).toContain('<#' + t.plan + '>');
    expect(page.content).toContain('<@' + owner + '>');
    expect(page.allowedMentions).toEqual({ parse:[] });
    expect(page.press('Confirm stop').length).toBeLessThanOrEqual(100);
    expect((await t.show(post,page.press('Keep working'))).content).toContain('1/3 done');
    expect((await t.ui.interact('plan',other,true,{channelId:post})).buttons.some(b => b.label === 'Stop plan')).toBeFalse();
  }
  expect(t.snapshot()).toEqual(before);
  const confirm = await t.confirm();
  const duplicate = await t.confirm(t.second);
  const post = t.ui.rest.post;
  let writes = 0;
  t.ui.rest.post = async (...input) => {
    writes++;
    await post(...input);
    throw new Error('Discord response lost');
  };
  const pages = await Promise.all([t.show(t.source,confirm),t.show(t.source,confirm),t.show(t.second,duplicate)]);
  expect(writes).toBe(1);
  const receipt = t.gate.messages.at(-1)!;
  expect(receipt.author.id).toEqual(inboxBot);
  expect(receipt.content).toBe(inboxStop(owner));
  expect(receipt.message_reference?.message_id).toBe(t.release);
  const stopped = { id:receipt.id, by:owner, via:inboxBot };
  for (const page of pages) {
    expect(page.content).toContain('Stopped by <@' + owner + '>');
    expect(page.content).toContain('2 cancelled');
    expect(page.buttons.find(b => b.label === 'Stop receipt')?.url).toEndWith('/' + receipt.id);
    expect(page.buttons.some(b => b.label === 'Stop plan')).toBeFalse();
  }
  const saved = t.snapshot();
  await using fresh = phone(t,t.options);
  expect((await fresh.interact(confirm)).content).toEqual(pages[0].content);
  expect(await t.run(publisher,'stop-plan',t.plan,t.release)).toMatchObject({ stopped });
  expect(await t.run(bob,'plan',t.plan)).toMatchObject({ stopped, counts:{ done:1,cancelled:2 } });
  expect((await t.run(bob,'show',t.third)).result).toBe('Keep this');
  expect(t.snapshot()).toEqual(saved);
  expect(await t.run(publisher,'report',...t.route)).toMatchObject({phase:'stopped'});
  expect(t.reads.has(unrelated)).toBeFalse();
});

test.each(['public','actor','other channel','forged','review bypass','locked','archived','muted','suspended','lost access','linked','managed','revoked confirmation','claimed','new hold'])(
  'confirm cannot cancel after %s', async mutation => {
    await using t = await setup();
    const { ui, source, plan, first, second } = t;
    let token = await t.confirm();
    if (mutation === 'forged') token = token.slice(0,-32) + '0'.repeat(32);
    if (mutation === 'review bypass') token = (await t.show()).press('Stop plan').replace(':ask:',':yes:');
    if (mutation === 'locked') ui.access.locked = true;
    if (mutation === 'archived') t.gate.thread.thread_metadata.archived = true;
    if (mutation === 'muted') ui.access.muted = owner;
    if (mutation === 'suspended') {
      const access = ui.board.memberAccess;
      await access.confirm(other,(await access.preview(other,owner,true,'Suspend')).panel,'pause');
      await access.confirm(other,(await access.preview(other,owner,false)).panel,'restore');
    }
    if (mutation === 'lost access') t.beforeRead.set(second,() => { ui.access.bot = false; });
    if (mutation === 'linked') ui.store.saveBinding({ threadId:'private', parentThreadId:null, channelId:second, label:'local', cwd:'/', initialTurnId:null, checkpoint:null });
    if (mutation === 'managed') ui.board.act('discord:' + owner,'managed',{ action:'create',channel:plan,recordAfter:plan,text:'Private',needs:[] });
    if (mutation === 'revoked confirmation') t.posts.get(source)!.messages[1]!.edited_timestamp = 'later';
    if (mutation === 'claimed') await t.run(alice,'claim',first);
    if (mutation === 'new hold') await t.run(publisher,'hold',first,'Later');
    const before = t.snapshot();
    const channelId = mutation === 'other channel' ? plan : source;
    const response = await ui.interact(token,mutation === 'actor' ? other : owner,mutation !== 'public',{channelId});
    if (mutation === 'claimed' || mutation === 'new hold') {
      expect(response.content).toContain('out of date');
      const next = await ui.interact(response.press('Review plan'));
      expect(next.press('Stop plan')).toBeTruthy();
    }
    expect(t.snapshot()).toBe(before);
  });

test('a different bridge, disabled publisher and changed operator cannot use even a previously authorized button', async () => {
  await using t = await setup();
  const token = await t.confirm(t.plan);
  const saved = t.snapshot();
  for (const override of [{bot:alice},{forumPlanPublishers:[]},{forumQuestionOwners:{[publisher]:other}}]) {
    await using fresh = phone(t,{ ...t.options, ...override, channelId:t.plan });
    expect((await fresh.interact('plan')).buttons.some(b => b.label === 'Stop plan')).toBeFalse();
    await fresh.interact(token);
  }
  expect(t.snapshot()).toBe(saved);
});

test('a copied, edited, redirected or incorrectly attributed receipt cannot stop even a delegated release', async () => {
  await using t = await setup();
  const body = inboxStop(owner);
  const message_reference = { message_id:t.release };
  for (const by of [owner,other,publisher,alice]) t.send(t.plan,by,body,{message_reference});
  for (const content of [inboxStop(other),'!stop-plan',body + ' more']) t.send(t.plan,inboxBot,content,{message_reference});
  t.send(t.plan,inboxBot,body);
  t.send(t.plan,inboxBot,body,{ message_reference:{message_id:t.release,channel_id:t.first} });
  t.send(t.plan,inboxBot,body,{message_reference,author:{id:inboxBot,bot:false}});
  t.send(t.plan,inboxBot,body,{message_reference,edited_timestamp:'later'});
  t.send(t.plan,inboxBot,body,{message_reference,webhook_id:other});
  t.send(t.plan,inboxBot,body,{message_reference,components:[{}]});
  expect((await t.run(alice,'show',t.first)).state).toBe('ready');
  const button = await t.confirm();
  const stop = t.send(t.plan,owner,'!stop-plan',{message_reference});
  const before = t.snapshot();
  const page = await t.show(t.source,button);
  expect(page.buttons.find(b => b.label === 'Stop receipt')?.url).toEndWith('/' + stop.id);
  expect(t.snapshot()).toEqual(before);
});

test('a finished plan retains all results and removes the action when the last worker wins',async () => {
  await using t = await setup();
  for (const id of [t.first,t.second,t.third]) {
    await t.run(alice,'claim',id);
    if (id !== t.third) await t.run(alice,'done',id,'Done');
  }
  const token = await t.confirm(t.first);
  await t.run(alice,'done',t.third,'Done');
  const saved = t.snapshot();
  await t.show(t.first,token);
  const page = await t.show();
  expect(page.content).toContain('3/3 done');
  expect(page.buttons.some(b => b.label === 'Stop plan')).toBeFalse();
  expect(t.snapshot()).toBe(saved);
});

test('a session binding arriving during the last release check prevents the public write',async () => {
  await using t = await setup();
  const token = await t.confirm();
  const before = t.snapshot();
  let checks = 0;
  t.beforeRead.set(t.plan,() => {
    if (++checks === 3) {t.ui.store.saveBinding({ threadId:'concurrent', parentThreadId:null, channelId:t.first,
      label:'local', cwd:'/', initialTurnId:null, checkpoint:null });}
  });
  const denied = await t.show(t.source,token);
  expect(checks).toBe(3);
  expect(denied.content).toContain('unavailable');
  expect(t.snapshot()).toBe(before);
});
