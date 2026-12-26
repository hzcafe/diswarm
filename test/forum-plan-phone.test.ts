import { expect, setSystemTime, test } from 'bun:test';
import { MessageFlags, Routes } from 'discord.js';
import { join } from 'node:path';
import { decisionCommands } from '../src/discord-commands.js';
import { temporaryDirectory } from '../src/temporary-directory.js';
import { alice, bob, discord, guild, inboxBot, other, owner, publisher } from './fixtures/forum.js';
import { phone } from './fixtures/forum-phone.js';

const normal = [
  { text:'Check', needs:['write'], for:bob }, { text:'Publish files', key:'write', for:alice },
  { text:'Waiting on artwork' }, { text:'Finish' }
];

async function setup(rows: unknown[] = normal, d = discord()) {
  await using dir = await temporaryDirectory(join(process.cwd(),'phone-plan-'));
  const file = join(dir.path,'plan.json');
  await Bun.write(file, JSON.stringify(rows));
  const agent = await d.open(publisher);
  const result = await agent.plan(file,{ request:'test' });
  if (!('plan' in result)) throw new Error('No plan release.');
  const posts = result.tasks.map(t => t.id);
  const ui = phone(d, { bot:inboxBot });
  d.reads.clear();
  const open = (channelId = result.plan, control = 'plan', member = owner, privateView = true) =>
    ui.interact(control, member, privateView, { channelId });
  return { ...d, remote:d, all:d.posts, ui, open, agent, plan:result.plan, release:result.release, posts, [Symbol.asyncDispose]: () => ui[Symbol.asyncDispose]() };
}

test('a private plan opens in publication order from the gate or a task and follows live blockers with no directory scan', async () => {
  expect(JSON.stringify(decisionCommands().toJSON())).toContain('Forum plan');
  await using d = await setup();
  const [child,first,paused,last] = d.posts;
  const neighbor = d.create('Other', '!task',publisher);
  const hold = await d.agent.change(paused!, '!hold Waiting');
  const rest = d.ui.rest; const get = rest.get;
  rest.get = async (path,opts) => {
    if (path === Routes.guildActiveThreads(guild) || path.includes('/threads/archived')) throw new Error('Unrelated directory scan');
    return get(path,opts);
  };
  d.reads.clear();
  const start = await d.open();
  expect(start.deferred).toBe(MessageFlags.Ephemeral);
  expect(start.allowedMentions).toEqual({ parse:[] });
  expect(start.content).toContain('0/4 done');
  expect(start.content).toContain('1 · Waiting');
  expect(start.content).toContain('Waiting for #2');
  expect(start.content).toContain('2 · Ready');
  expect(start.content).toContain('3 · Paused');
  expect(start.content).toContain('<@' + alice + '>');
  expect(start.buttons.find(b => b.label === 'Open 3')?.url).toEndWith('/'+hold.revision);
  expect(start.buttons.find(b => b.label === 'Open plan')?.url).toEndWith('/'+d.release);
  expect((await d.open(child)).content).toBe(start.content);
  const next = await d.open(d.plan,start.press('Next'));
  expect(next.updates).toBe(1);
  expect(next.content).toContain('4 · Ready');
  expect(next.content).toContain('Finish');
  expect((await d.open(d.plan,next.press('Previous'))).content).toBe(start.content);
  const acting = await d.open(d.plan,start.press('Needs attention'));
  expect(acting.content).toContain('3 · Paused');
  expect(acting.content).not.toContain('Publish files');
  const worker = await d.remote.open(alice);
  await worker.change(first!, '!claim');
  await worker.change(first!, '!done fine');
  await d.agent.change(paused!, '!resume',{ expected:hold.revision });
  const empty = await d.open(d.plan,acting.press('Refresh'));
  expect(empty.content).toContain('Nothing needs attention');
  const refreshed = await d.open(d.plan,empty.press('All tasks'));
  expect(refreshed.content).toContain('1/4 done');
  expect(refreshed.content).toContain('1 · Ready');
  expect(d.reads).toEqual(new Set([d.plan,...d.posts]));
  expect(d.reads.has(neighbor)).toBeFalse();
  expect(d.all.get(last!)!.messages).toHaveLength(2);
});

test('the original release survives dependency edits but another adopted task cannot join by linking it', async () => {
  await using d = await setup();
  const post = d.posts[0]!;
  await d.agent.changeNeeds(post,[]);
  const otherTask = await d.agent.create('Extra','Unrelated',{ needs:[d.plan],request:'unrelated' });
  expect((await d.open(post)).content).toContain('Publish files');
  d.reads.clear();
  expect((await d.open(otherTask.id)).content).not.toContain('Publish files');
  expect(d.reads.has(post)).toBeFalse();
});

test('buttons are bound to a private panel, user and origin, and work again after a bridge restart', async () => {
  await using d = await setup();
  const page = await d.open();
  const more = page.press('Next');
  expect(more.length).toBeLessThanOrEqual(100);
  for (const stale of [await d.open(d.plan,more,other),await d.open(d.plan,more,owner,false),await d.open(d.posts[1],more)]) {
    expect(stale.content).not.toContain('Finish');
  }
  await using fresh = phone(d.remote, { bot:inboxBot });
  expect((await fresh.interact(more,owner,true,{channelId:d.plan})).content).toContain('Finish');
  expect((await fresh.interact('plan')).content).not.toContain('Publish files');
  d.ui.access.member = false;
  const failed = await d.open(d.plan,more);
  expect(failed.buttons).toEqual([]);
  expect(failed.content).not.toContain('Finish');
});

test.each(['linked','managed','removed','new binding','revoked','no history','access changed'])('plan withholds all task data on %s', async kind => {
  await using d = await setup();
  const post = d.posts[3]!;
  const bind = () => d.ui.store.saveBinding({ threadId:'local', parentThreadId:null, channelId:post,
    label:'secret', cwd:'/private', initialTurnId:null, checkpoint:null });
  const start = await d.open();
  d.reads.clear();
  if (kind === 'linked') bind();
  if (kind === 'managed') d.ui.board.act('discord:' + owner,'managed',{ action:'create',channel:post,recordAfter:post,text:'Private',needs:[] });
  if (kind === 'removed') d.all.delete(post);
  if (kind === 'new binding') d.beforeRead.set(post,bind);
  if (kind === 'revoked') d.beforeRead.set(post,() => { d.ui.access.member = false; });
  if (kind === 'no history') d.all.get(post)!.messages.shift();
  if (kind === 'access changed') d.beforeRead.set(post,() => { d.ui.access.bot = false; });
  const blocked = await d.open(d.plan,start.press('Refresh'));
  expect(blocked.content).toContain('unavailable');
  expect(blocked.buttons).toEqual([]);
  expect(blocked.content).not.toContain('Publish files');
  if (kind === 'linked' || kind === 'managed') expect(d.reads.has(post)).toBeFalse();
});

test('unreadable external prerequisites cannot disclose progress or cause private session reads', async () => {
  const remote = discord();
  const secret = remote.create('Private', '!task', publisher);
  await using d = await setup([{text:'Public',needs:[secret]}],remote);
  d.ui.store.saveBinding({ threadId:'local', parentThreadId:null, channelId:secret, label:'secret',
    cwd:'/private', initialTurnId:null, checkpoint:null });
  expect((await d.open()).content).toContain('unavailable');
  expect(d.reads.has(secret)).toBeFalse();
});

test('long and archived plans keep titles inert, show original numbers and jump to the correct question', async () => {
  await using d = await setup(Array.from({ length:70 }, (_,i) => ({ text:'A @everyone **' + '🚀'.repeat(40) + i })));
  const last = d.posts.at(-1)!;
  await d.remote.run(alice,'claim',last);
  const question = await d.remote.run(alice,'block',last,'Choose');
  d.all.get(d.plan)!.thread.thread_metadata.archived = true;
  d.all.get(d.posts[0]!)!.thread.thread_metadata.archived = true;
  const start = await d.open(last);
  expect(start.content).toContain('Archived');
  expect(start.content).not.toContain('@everyone');
  expect(start.content.isWellFormed()).toBeTrue();
  const focus = await d.open(last,start.press('Needs attention'));
  expect(focus.content).toContain('70 · Question');
  expect(focus.buttons.find(b => b.label === 'Open 70')?.url).toEndWith('/' + question.revision);
  for (const page of [start,focus]) {
    expect(page.content.length).toBeLessThanOrEqual(2000);
    expect(page.components!.length).toBeLessThanOrEqual(5);
    expect(page.components!.every(r => r.toJSON().components.length <= 5)).toBeTrue();
    expect(page.buttons.every(b => !b.custom_id || b.custom_id.length <= 100)).toBeTrue();
  }
}, 20000);

test('an expired lease, a failed task and a cancellation have distinct outcomes after refresh', async () => {
  await using d = await setup();
  const [child, write, failed, cancelled] = d.posts;
  await d.remote.run(alice,'claim',write!,'--lease-seconds','30');
  await d.remote.run(alice,'claim',failed!);
  await d.remote.run(alice,'fail',failed!,'Needs rework');
  await d.agent.change(cancelled!,'!cancel');
  const page = await d.open(child);
  expect(page.content).toContain('1 cancelled');
  expect(page.content).toContain('Lease ends');
  setSystemTime(new Date(d.now() + 31000));
  try {
    const refreshed = await d.open(child,page.press('Refresh'));
    expect(refreshed.content).toContain('Lease expired');
    const focus = await d.open(child,refreshed.press('Needs attention'));
    expect(focus.content).toContain('3 · Failed');
    expect(focus.buttons.filter(b => b.label.match(/^Open \d/)).length).toBe(1);
  } finally { setSystemTime(); }
});

test('only a readable external task affects the private dependency indicator', async () => {
  const remote = discord();
  const parent = remote.create('Beyond the plan','!task',publisher);
  await using d = await setup([{text:'Build',needs:[parent]}],remote);
  const page = await d.open();
  expect(page.content).toContain('Waiting for external task');
  expect(page.content).not.toContain('Beyond the plan');
  const access = d.ui.board.postAccess.readPosts!;
  d.ui.board.postAccess.readPosts = async (...args) => {
    const allowed = await access(...args);
    allowed?.delete(parent);
    return allowed;
  };
  d.reads.clear();
  const denied = await d.open(d.plan,page.press('Refresh'));
  expect(denied.content).toContain('unavailable');
  expect(denied.buttons).toHaveLength(0);
  expect(d.reads.has(parent)).toBeFalse();
});
