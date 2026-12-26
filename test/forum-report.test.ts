import { expect, setSystemTime, test } from 'bun:test';
import { Routes } from 'discord.js';
import { ForumAgent } from '../src/forum-agent.js';
import { forumCommand } from '../src/forum-cli.js';
import { alice, bob, discord, forum, guild, inboxBot, other, owner, publisher } from './fixtures/forum.js';
import { phone } from './fixtures/forum-phone.js';
import { reviewFixture } from './fixtures/forum-review.js';

const settings = { bot:inboxBot, allowAnswers:true, forumQuestionOwners:{ [publisher]:owner }, forumPlanPublishers:[publisher] };
const route = ['--from',owner,'--via',inboxBot];
const steps = [{ key:'first',text:'Make' },{ text:'Check',needs:['first'] }];

async function released(d = discord(), base?: string) {
  const header = '!plan <@' + publisher + '>' + (base ? ' at ' + base : '');
  const source = d.create('Plan work',header + '\n' + JSON.stringify(base ? steps.slice(0,1) : steps));
  const ui = phone(d,{ ...settings, channelId:source });
  const messages = d.posts.get(source)!.messages;
  const button = (await ui.interact('plan')).press('Confirm publication');
  await ui.interact(button);
  const release = await forumCommand(await d.open(publisher),['publish','--post',source,...route]) as { plan:string; release:string };
  const { plan } = release;
  const status = async () => forumCommand(await d.open(alice),['plan',plan]);
  const { tasks } = await status() as { tasks:Array<{id:string}> };
  const report = async (agent?: ForumAgent) => forumCommand(agent ?? await d.open(publisher),['report','--post',source,...route]);
  const scan = async () => forumCommand(await d.open(publisher),['report','--ready',...route]);
  const stop = () => d.send(plan,owner,'!stop-plan',{ message_reference:{ message_id:release.release } });
  const finish = async (id:string) => {
    await d.run(alice,'claim',id);
    return d.run(alice,'done',id,'Result should stay in the task');
  };
  return { d, source, messages, status, report, scan, stop, ui, finish, ...release, first:tasks[0]!.id, second:tasks[1]?.id,
    [Symbol.asyncDispose]:() => ui[Symbol.asyncDispose]() };
}

test('the proposal itself follows pickup, reviewable failures, holds and recovery without premature success',async () => {
  await using t = await released();
  const { d, first, second, ui } = t;
  const check = async (phase:string, label:string) => {
    expect(await t.status()).toMatchObject({ phase,terminal:false });
    expect(await t.report()).toMatchObject({ phase,terminal:false });
    const panel = await ui.interact('plan');
    expect(panel.content).toContain(label);
    expect(panel.buttons.find(b => b.label === 'Open plan')?.url).toEndWith('/'+t.release);
    expect(t.messages).toHaveLength(3);
  };
  await check('ready','Ready for pickup');
  await d.run(alice,'claim',first,'--lease-seconds','30');
  await check('running','Work claimed');
  d.advance(31000);
  setSystemTime(new Date(d.now()));
  try { await check('ready','Lease expired'); }
  finally { setSystemTime(); }
  await d.run(alice,'claim',first);
  await d.run(alice,'fail',first,'No checkout');
  await check('failed','Failed');
  await d.run(publisher,'reopen',first);
  const hold = await d.run(publisher,'hold',first,'Pause');
  await check('blocked','Paused');
  await d.run(publisher,'resume',first,hold.revision);
  d.posts.get(first)!.thread.thread_metadata.archived = true;
  await check('blocked','Archived');
  d.posts.get(first)!.thread.thread_metadata.archived = false;
  await t.finish(first);
  await check('ready','1/2 done');
  await t.finish(second!);
  const result = await t.scan();
  expect(result).toMatchObject({ phase:'completed',done:2,total:2,terminal:true,report:t.messages[3]?.id });
  expect(t.messages).toHaveLength(4);
  expect(t.messages[3]?.content).toContain('2/2 done');
  expect(t.messages[3]?.content).not.toContain('Result should stay');
  expect(t.messages[3]?.message_reference?.message_id).toBe(t.source);
  expect((await ui.interact('plan')).content).toContain('Completed');
  expect(await t.report()).toEqual(result);
  expect(await t.scan()).toEqual({ terminal:false,unavailable:[] });
  expect(t.messages).toHaveLength(4);
});

test('the publisher recovers a lost stop report on the exact post without reading a sibling plan',async () => {
  await using t = await released();
  await t.finish(t.first);
  t.stop();
  const { d } = t;
  await using neighbor = await released(d);
  const rest = d.api(publisher);
  const post = rest.post; const get = rest.get;
  let writes = 0;
  rest.get = async (path,opts) => {
    if (path === Routes.guildActiveThreads(guild)) throw new Error('Directory scan');
    return get(path,opts);
  };
  rest.post = async (...input) => {
    writes++;
    await post(...input);
    throw new Error('Lost acknowledgement');
  };
  d.reads.clear();
  const report = await t.report(await ForumAgent.connect(rest,forum,d.now));
  expect(report).toMatchObject({ phase:'stopped',done:1,cancelled:1,terminal:true });
  expect(t.messages[3]?.content).toContain('Plan stopped');
  expect(await t.report()).toEqual(report);
  expect(await t.report()).toEqual(report);
  expect(writes).toBe(1);
  expect(t.messages).toHaveLength(4);
  expect(d.reads.has(neighbor.plan)).toBeFalse();
  expect(d.reads.has(neighbor.source)).toBeFalse();
});

test('a cancelled prerequisite leaves waiting work open until the publisher settles it',async () => {
  await using t = await released();
  await t.d.run(publisher,'cancel',t.first);
  expect(await t.report()).toMatchObject({ terminal:false,phase:'waiting' });
  expect(t.messages).toHaveLength(3);
  const page = await t.ui.interact('plan');
  const focus = await t.ui.interact(page.press('Needs attention'));
  expect(focus.content).toContain('Prerequisite cancelled');
  expect(focus.content).toContain('2 · Waiting');
  expect(focus.buttons.some(b => b.label === 'Open 2')).toBeTrue();
  await t.d.run(publisher,'cancel',t.second!);
  expect(await t.report()).toMatchObject({ terminal:true,phase:'cancelled',done:0,cancelled:2 });
  expect(t.messages[3]?.content).toContain('Plan cancelled');
});

test('report is read-only for drafts, a different bot, member, bridge or expired confirmation',async () => {
  await using t = await released();
  t.stop();
  for (const [bot,member,via] of [[bob,owner,inboxBot],[publisher,other,inboxBot],[publisher,owner,alice]] as const)
    {expect(await t.d.run(bot,'report','--post',t.source,'--from',member,'--via',via)).toMatchObject({terminal:false});}
  for (const invalid of [route,['--ready'],['--post',t.source,'--ready',...route],['--ready',...route,'--from',other]])
    {await expect(t.d.run(publisher,'report',...invalid)).rejects.toThrow();}
  for (const count of [2,1]) {
    t.messages.splice(count);
    expect(await t.report()).toMatchObject({ terminal:false });
    expect(t.messages).toHaveLength(count);
  }
  expect(t.d.posts.size).toBe(4);
});

test('an older unavailable submission cannot starve later outcomes or cause cross-plan disclosure',async () => {
  await using first = await released();
  await using second = await released(first.d);
  first.stop();
  second.stop();
  const { d } = first;
  first.messages[2]!.content = second.messages[2]!.content;
  d.reads.clear();
  await expect(first.report()).rejects.toThrow();
  const panel = await first.ui.interact('plan');
  expect(panel.buttons).toHaveLength(0);
  expect(d.reads.has(second.first)).toBeFalse();
  expect(await second.scan()).toMatchObject({ source:second.source,phase:'stopped',unavailable:[first.source] });
  expect(first.messages).toHaveLength(3);
  expect(second.messages).toHaveLength(4);
});

test.each(['deleted','edited','external','wrong release','moved','revoked'])('fail closed on %s evidence',async mutation => {
  await using t = await released();
  const { d, first, messages, source } = t;
  const neighbor = d.create('Secret','!task',other);
  const post = d.posts.get(first)!;
  if (mutation === 'external') await d.run(publisher,'needs',first,'--needs',neighbor);
  t.stop();
  if (mutation === 'deleted') d.posts.delete(first);
  if (mutation === 'edited') post.messages[0]!.edited_timestamp = 'changed';
  if (mutation === 'wrong release') messages[2]!.content = messages[2]!.content.replace(t.release,neighbor);
  if (mutation === 'moved') post.thread.parent_id = other;
  if (mutation === 'revoked') d.beforeRead.set(first,() => { messages[1]!.content = 'retracted'; });
  d.reads.clear();
  await expect(t.report()).rejects.toThrow();
  expect((await t.ui.interact('plan')).buttons).toHaveLength(0);
  expect(d.reads.has(neighbor)).toBeFalse();
  expect(d.posts.get(source)?.messages).toHaveLength(3);
});

test('review is pending until an independent approval and a verified patch read-back',async () => {
  const d = reviewFixture();
  try {
    await using t = await released(d,d.base);
    const { first, messages } = t;
    await d.run(alice,'claim',first);
    const { cwd } = await d.checkout(alice,first);
    const submitted = await d.submit(first,d.patch(cwd,'receipt.txt','reviewable\n'));
    expect(await t.report()).toMatchObject({ phase:'review',terminal:false });
    expect((await t.ui.interact('plan')).content).toContain('Awaiting review');
    expect(messages).toHaveLength(3);
    await d.accept(first,submitted.revision);
    const [file,bytes] = [...d.files][0]!;
    d.files.set(file,Buffer.alloc(bytes.length,42));
    await expect(t.report()).rejects.toThrow('digest mismatch');
    expect(await t.scan()).toEqual({ terminal:false,unavailable:[t.source] });
    expect(messages).toHaveLength(3);
    d.files.set(file,bytes);
    const report = await t.report();
    expect(report).toMatchObject({ phase:'completed',done:1,approved:1 });
    expect(messages[3]?.content).toContain('Verified patch downloads · 1');
    expect(messages[3]?.content).toContain('/'+first+'/'+submitted.revision+')');
    expect(messages[3]?.content).not.toContain('reviewable');
    expect(await t.report()).toEqual(report);
    messages[3]!.edited_timestamp = 'changed';
    await expect(t.report()).rejects.toThrow();
    expect(messages).toHaveLength(4);
  } finally { d.cleanup(); }
});

test('a task outcome changing on the second read prevents a terminal reply',async () => {
  await using t = await released();
  const outcome = await t.finish(t.first);
  await t.finish(t.second!);
  let reads = 0;
  t.d.beforeRead.set(t.first,() => {
    if (++reads === 2) t.d.posts.get(t.first)!.messages.find(m => m.id === outcome.revision)!.edited_timestamp = 'changed';
  });
  await expect(t.report()).rejects.toThrow();
  expect(t.messages).toHaveLength(3);
});

test('the proposal panel rechecks links after a binding changes and refuses unrelated sessions',async () => {
  await using t = await released();
  t.d.beforeRead.set(t.first,() => t.ui.store.saveBinding({ threadId:'personal', parentThreadId:null,channelId:t.second!,
    label:'private',cwd:'/private',initialTurnId:null,checkpoint:null }));
  const denied = await t.ui.interact('plan');
  expect(denied.content).not.toContain('Make');
  expect(denied.buttons).toHaveLength(0);
});

test('a report interrupted after its write leaves later requests for a separate invocation',async () => {
  await using t = await released();
  await using next = await released(t.d);
  t.stop();
  next.stop();
  const rest = t.d.api(publisher);
  const post = rest.post; const get = rest.get;
  let disconnected = false;
  rest.post = async (...args) => {
    await post(...args);
    disconnected = true;
    throw new Error('Interrupted after posting');
  };
  rest.get = async (path,opts) => {
    if (disconnected && path.includes(t.source)) throw new Error('Offline');
    return get(path,opts);
  };
  const actor = await ForumAgent.connect(rest,forum,t.d.now);
  await expect(forumCommand(actor,['report','--ready',...route])).rejects.toThrow('Offline');
  expect(t.messages).toHaveLength(4);
  expect(next.messages).toHaveLength(3);
  expect(await t.scan()).toMatchObject({source:next.source,terminal:true});
  expect(await t.report()).toMatchObject({source:t.source,report:t.messages[3]?.id});
  expect(t.messages).toHaveLength(4);
});

test('a late stop leaves a completed report stable and the original proposal distinguishes that stop',async () => {
  await using t = await released();
  await t.finish(t.first);
  await t.finish(t.second!);
  const result = await t.report();
  t.stop();
  expect(await t.report()).toEqual(result);
  expect(t.messages).toHaveLength(4);
  const page = await t.ui.interact('plan');
  expect(page.content).toContain('Completed');
  expect(page.content).toContain('Late stop request');
});

test('a bounded report wait follows a stop in Discord and never claims a task',async () => {
  await using t = await released();
  const worker = await t.d.open(publisher);
  let seen = false;
  t.d.beforeRead.set(t.first,() => {
    if (!seen) setTimeout(() => t.stop(),5);
    seen = true;
  });
  expect(await forumCommand(worker,['report','--post',t.source,...route,'--wait-seconds','1']))
    .toMatchObject({source:t.source,terminal:true,phase:'stopped'});
  const messages = t.d.posts.get(t.first)!.messages;
  expect(messages.some(m => m.content.startsWith('!claim'))).toBeFalse();
});
