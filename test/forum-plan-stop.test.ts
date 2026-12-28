import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { ForumAgent } from '../src/forum-agent.js';
import { forumCommand } from '../src/forum-cli.js';
import { temporaryDirectory } from '../src/temporary-directory.js';
import { alice, bob, discord, forum, inboxBot, other, owner, publisher } from './fixtures/forum.js';
import { phone } from './fixtures/forum-phone.js';
import { reviewFixture } from './fixtures/forum-review.js';

async function setup(rows: unknown[] = [{text:'One'},{text:'Two'}], extra: string[] = [], d = discord()) {
  const publish = async (request: string, operator: string[] = ['--operator',owner]) => {
    await using dir = await temporaryDirectory(join(process.cwd(),'plan-stop-'));
    const path = join(dir.path,'steps.json');
    await Bun.write(path,JSON.stringify(rows));
    return await forumCommand(await d.open(publisher),['plan','--request',request,'--file',path,...operator,...extra]) as
      { plan:string; release:string; tasks:Array<{id:string}> };
  };
  const { plan, release, tasks } = await publish('start');
  const reply = { message_reference: {message_id:release, channel_id:plan} };
  const stop = () => d.send(plan,owner,'!stop-plan',reply);
  const show = (post: string) => d.run(alice,'show',post);
  return { ...d, d, plan, release, ids: tasks.map(t => t.id), publish, reply, stop, show };
}

test('a member stops a release with one Discord reply, across dependencies, claims, holds, archives and new workers', async () => {
  const t = await setup([{text:'Build',key:'x'},{text:'Wait',needs:['x']},{text:'Completed'},{text:'Held'},{text:'Ready'}]);
  const [active,waiting,complete,held,open] = t.ids;
  const neighbor = await t.publish('other');
  const outside = await t.run(publisher,'create','Separate','Outside this plan','--needs',t.plan,'--request','neighbor');
  const claim = await t.run(alice,'claim',active!,'--lease-seconds','300');
  await t.run(publisher,'needs',waiting!,'--none');
  expect((await t.show(waiting!)).needs).toEqual([t.plan]);
  await t.run(bob,'claim',complete!);
  const done = await t.run(bob,'done',complete!,'Keep this');
  await t.run(publisher,'hold',held!,'Later');
  t.posts.get(held!)!.thread.thread_metadata.archived = true;
  t.reads.clear();
  const before = t.ids.map(id => t.posts.get(id)!.messages.length);
  const stopped = { id:t.stop().id, by:owner };
  t.send(active!,alice,'!done too late',{message_reference:{message_id:claim.revision}});
  expect(await t.run(alice,'plan',t.plan)).toMatchObject({ release:t.release, operator:owner, stopped, counts:{done:1,cancelled:4} });
  const view = await t.show(active!);
  expect(view.holder).toBeUndefined();
  expect(view.lease).toBeUndefined();
  expect(view.messages.at(-1)?.applied).toBeFalse();
  expect(await t.show(complete!)).toMatchObject({ state:'done',revision:done.revision,result:'Keep this' });
  await expect(t.run(alice,'claim',open!)).rejects.toThrow();
  await expect(t.run(alice,'claim','--ready','--plan',t.plan,'--from',publisher)).rejects.toThrow('No ready');
  await expect(t.run(alice,'renew',active!,'--claim',claim.lease!.id)).rejects.toThrow();
  await expect(t.run(publisher,'resume',held!)).rejects.toThrow();
  expect(t.ids.map(id => t.posts.get(id)!.messages.length)).toEqual(before.map((n,i) => i ? n : n+1));
  expect(t.reads).toEqual(new Set([t.plan,...t.ids]));
  expect((await t.show(neighbor.tasks[0]!.id)).state).toBe('ready');
  expect((await t.show(outside.id)).state).toBe('ready');
  expect(await t.publish('start')).toMatchObject({ plan:t.plan,release:t.release,stopped });
});

test('stop authority names one human and one release, independent of question delegation', async () => {
  const t = await setup(undefined,['--inbox',other,'--via',inboxBot]);
  const { plan, release, reply } = t;
  t.send(plan,other,'!stop-plan',reply);
  t.send(plan,inboxBot,'!stop-plan',reply);
  t.send(plan,owner,'!stop-plan');
  t.send(plan,owner,'!stop-plan',{ ...reply,author:{id:owner,bot:true} });
  t.send(plan,owner,'!stop-plan',{ ...reply,webhook_id:other });
  t.send(plan,owner,'!stop-plan',{ ...reply,edited_timestamp:'later' });
  t.send(plan,owner,'!stop-plan now',reply);
  for (const ref of [{message_id:plan},{message_id:release,type:1},{message_id:release,channel_id:other},{message_id:release,guild_id:other}])
    {t.send(plan,owner,'!stop-plan',{message_reference:ref});}
  expect(await t.run(bob,'plan',plan)).toMatchObject({ counts:{ready:2} });
  await expect(t.run(alice,'stop-plan',plan,release)).rejects.toThrow();
  await expect(t.run(publisher,'stop-plan',plan,other)).rejects.toThrow();
  await expect(t.run(publisher,'post',plan,'!stop-plan')).rejects.toThrow();
  await expect(t.publish('start',['--operator',other])).rejects.toThrow();
  const first = t.stop();
  t.stop();
  const result = await t.show(plan);
  expect(result.messages.filter(m => m.applied && m.text === '!stop-plan').map(m => m.id)).toEqual([first.id]);
  expect(await t.run(bob,'plan',plan)).toMatchObject({stopped:{id:first.id,by:owner},counts:{cancelled:2}});
});

test('older plans cannot be stopped by a reply, and preview binds the operator without posting', async () => {
  const t = await setup();
  const old = await t.publish('plain',[]);
  t.send(old.plan,owner,'!stop-plan',{message_reference:{message_id:old.release}});
  await expect(t.run(publisher,'stop-plan',old.plan,old.release)).rejects.toThrow();
  expect(await t.run(alice,'claim',old.tasks[0]!.id)).toMatchObject({state:'claimed'});
  const size = t.posts.size;
  await expect(t.publish('bad',['--operator','bad'])).rejects.toThrow();
  expect(await t.publish('preview',['--operator',owner,'--preview'])).toMatchObject({operator:owner});
  expect(t.posts.size).toBe(size);
});

test('the publisher can recover a lost stop receipt without sending a second command', async () => {
  const t = await setup();
  const api = t.api(publisher); const send = api.post;
  api.post = async (path,options) => {
    await send(path,options);
    t.beforeRead.set(t.plan,() => { throw new Error('Shutdown'); });
    throw new Error('Lost');
  };
  const args = ['stop-plan',t.plan,t.release];
  await expect(forumCommand(await ForumAgent.connect(api,forum,t.now),args)).rejects.toThrow('Shutdown');
  t.beforeRead.clear();
  const last = t.posts.get(t.plan)!.messages.at(-1)!;
  expect(last.content).toBe('!stop-plan');
  expect(await forumCommand(await t.open(publisher),args)).toMatchObject({stopped:{id:last.id,by:publisher}});
  expect(t.posts.get(t.plan)!.messages.filter(m => m.content === '!stop-plan')).toHaveLength(1);
});

test('a mobile operator sees the exact release and a persistent stop receipt from any member post', async () => {
  const t = await setup();
  await using ui = phone(t.d,{ bot:inboxBot });
  const channelId = t.ids[0]!;
  const initial = await ui.interact('plan',owner,true,{channelId});
  expect(initial.content).toContain('!stop-plan');
  expect(initial.buttons.find(b => b.label === 'Open plan')?.url).toEndWith('/'+t.release);
  const id = t.stop().id;
  const stopped = await ui.interact(initial.press('Refresh'),owner,true,{channelId});
  expect(stopped.content).toContain('Stopped');
  expect(stopped.content).toContain('2 cancelled');
  expect(stopped.buttons.some(b => b.url?.endsWith('/'+t.plan+'/'+id))).toBeTrue();
  expect(stopped.content).not.toContain('!stop-plan');
});

test('a stop during a timed claim and an independent review interrupts both while preserving a prior approved patch', async () => {
  const d = reviewFixture();
  try {
    const t = await setup([{text:'Done'},{text:'Review'},{text:'Implement'}],['--base',d.base],d);
    const [done, review, active] = t.ids;
    const submit = async (id: string) => {
      await d.run(alice,'claim',id);
      const {cwd} = await d.checkout(alice,id);
      return d.submit(id,d.patch(cwd,'receipt.txt','updated\n'));
    };
    const first = await submit(done!);
    await d.accept(done!,first.revision);
    const second = await submit(review!);
    const running: string[] = []; const interrupted: string[] = [];
    const hold = async (harness: string, _text: string, signal?: AbortSignal) => {
      if (!signal) throw new Error('No interruption available');
      running.push(harness);
      if (running.length === 2) t.stop();
      await new Promise<void>(resolve => signal.addEventListener('abort',() => resolve(),{once:true}));
      interrupted.push(harness);
      return 'APPROVE\nToo late.';
    };
    const byPlan = ['--ready','--from',publisher,'--plan',t.plan,'--base',d.base];
    const author = ['work','codex',...byPlan,'--path','receipt.txt','--reviewer',bob,'--request','write',...d.repo];
    const reviewer = ['review','claude',...byPlan,'--by',alice,'--repo',d.second,'--limit','3','--after',t.release];
    const [a,b] = await Promise.all([d.open(alice),d.open(bob)]);
    const outcome = await Promise.allSettled([forumCommand(a,author,hold),forumCommand(b,reviewer,hold)]);
    expect(outcome.map(o => o.status)).toEqual(['rejected','rejected']);
    expect(interrupted.toSorted()).toEqual(['claude','codex']);
    await expect(d.accept(review!,second.revision)).rejects.toThrow();
    expect((await t.show(review!)).messages.at(-1)?.id).toBe(second.revision);
    expect((await t.show(active!)).messages.at(-1)?.text).toStartWith('!claim ');
    expect((await t.show(done!)).approved?.hash).toBe(first.review?.hash);
    const checkout = await d.checkout(bob,done!);
    expect(await Bun.file(join(checkout.cwd,'receipt.txt')).text()).toBe('updated\n');
    expect(await forumCommand(await d.open(alice),[...author,'--limit','3'],hold)).toEqual({used:1,receipts:[],reason:'closed'});
    expect(await forumCommand(await d.open(bob),reviewer,hold)).toMatchObject({used:1,receipts:[],reason:'closed'});
    expect(running).toHaveLength(2);
  } finally { d.cleanup(); }
},20000);

test('a forged link and a missing or changed release cannot be used to take work', async () => {
  const t = await setup();
  const [id] = t.ids;
  const forged = t.create('Extra','!task under <#'+t.plan+'>',publisher);
  expect((await t.show(forged)).state).toBe('waiting');
  await expect(t.run(alice,'claim',forged)).rejects.toThrow();
  const gate = t.posts.get(t.plan)!;
  gate.messages.at(-1)!.edited_timestamp = 'later';
  await expect(t.run(alice,'claim',id!)).rejects.toThrow();
  await expect(t.run(publisher,'stop-plan',t.plan,t.release)).rejects.toThrow();
  t.posts.delete(t.plan);
  await expect(t.run(alice,'claim',id!)).rejects.toThrow();
  expect((await t.show(id!)).state).toBe('waiting');
});

test('the one-bot pilot rehearses lost stop delivery and a stale renewal without unrelated message reads', async () => {
  const d = discord();
  d.create('Unrelated','!task',publisher);
  const { stopPlanTrial } = await import('../scripts/live/forum-plan.js');
  const posts: string[] = [];
  const trial = await stopPlanTrial(d.api(publisher),forum,publisher,id => posts.push(id));
  expect(trial).toMatchObject({ writes:12, interruptions:[7,8,12], counts:{done:1,cancelled:1}, stopped:{by:publisher} });
  expect(d.reads).toEqual(new Set(posts));
});

test('a stop that beats claim confirmation denies the caller and reaches the worker activity feed once', async () => {
  const t = await setup();
  const id = t.ids[0]!;
  const api = t.api(alice); const send = api.post;
  api.post = async (path,opts) => {
    const message = await send(path,opts);
    t.stop();
    return message;
  };
  const agent = await ForumAgent.connect(api,forum,t.now);
  await expect(forumCommand(agent,['claim',id,'--lease-seconds','60'])).rejects.toThrow();
  const stopped = t.posts.get(t.plan)!.messages.at(-1)!.id;
  await using dir = await temporaryDirectory(join(process.cwd(),'stop-activity-'));
  const state = ['--state',join(dir.path,'watch.sqlite')];
  const feed = await t.run(alice,'activity',...state);
  expect(feed.items).toMatchObject([{reason:'task',post:id,task:{state:'cancelled',plan:t.plan,stopped:{id:stopped,by:owner}}}]);
  await t.run(alice,'ack',feed.receipt!,...state);
  expect((await t.run(alice,'activity',...state)).items).toEqual([]);
});

test('dependency edits replayed from Discord cannot introduce a member that was already cancelled by a plan stop', async () => {
  const t = await setup();
  const outside = t.create('External','!task',other);
  const target = t.ids[0]!;
  t.stop();
  t.send(outside,other,'!needs <#'+target+'>');
  const view = await t.show(outside);
  expect(view.messages.at(-1)?.applied).toBeFalse();
  expect(view.needs).toEqual([]);
});

test('a published multi-page plan cannot silently lose a member or report a valid retry after a page edit', async () => {
  const t = await setup(Array.from({length:101},(_,i) => ({text:'Item '+i})));
  const page = t.posts.get(t.plan)!.messages.find(m => m.content.includes('Plan index'))!;
  t.stop();
  const last = t.ids.at(-1)!;
  expect((await t.show(last)).state).toBe('cancelled');
  expect(await t.run(alice,'plan',t.plan)).toMatchObject({counts:{cancelled:101}});
  page.edited_timestamp = 'changed';
  expect((await t.show(last)).state).toBe('waiting');
  await expect(t.run(alice,'claim',last)).rejects.toThrow();
  await expect(t.publish('start')).rejects.toThrow();
},20000);
