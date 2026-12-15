import { expect, test } from 'bun:test';
import { ForumAgent } from '../src/forum-agent.js';
import { forumCommand } from '../src/forum-cli.js';
import type { Respond } from '../src/forum-native.js';
import { serviceScan } from '../src/forum-service.js';
import { alice, bob, discord, forum, inboxBot, other, owner, publisher } from './fixtures/forum.js';
import { phone } from './fixtures/forum-phone.js';
import { reviewFixture } from './fixtures/forum-review.js';

type Board = ReturnType<typeof discord>;
type Scan = { events:{ action:string; post:string; plan?:string; release?:string; count?:number; used?:number }[]; unavailable:string[]; suspended:string[] };
const settings = { bot:inboxBot, allowAnswers:true, forumQuestionOwners:{ [publisher]:owner }, forumPlanPublishers:[publisher] };
const route = ['--from',owner,'--via',inboxBot];
const work = ['work','codex','--publisher',publisher];
const writer = [...work,'--text','--limit','2'];
const publish = ['publish','--planner','claude'];
const edit = (s:string) => async () => JSON.stringify({ files:[{ path:'receipt.txt', text:s+'\n' }] });
const empty = { events:[], unavailable:[], suspended:[] };
const unexpected = async () => { throw Error('Unexpected inference'); };
const prefix = '!plan <@' + publisher + '>';
const plan = (text:string) => prefix+'\n'+JSON.stringify([{ text }]);

async function scan(d:Board, actor:string, options:string[], respond:Respond = unexpected) {
  return await forumCommand(await d.open(actor),['serve',...options,...route,'--once'],respond) as Scan;
}

async function press(d:Board, source:string, action = 'Confirm publication') {
  await using ui = phone(d,{ ...settings, channelId:source });
  await ui.interact((await ui.interact('plan')).press(action));
}

async function release(d:Board, body:string) {
  const post = d.create('Plan',body);
  await press(d,post);
  const result = await scan(d,publisher,[...publish,'--post',post]);
  expect(result.events[0]?.action).toBe('published');
  const id = result.events[0]!.plan!;
  return { post, id };
}

test('a phone goal waits for both permissions, then workers and publisher resume from Discord alone',async () => {
  const board = discord();
  const reads = new Set<string>();
  const d = { ...board, reads, open:(actor:string) => ForumAgent.connect(board.api(actor,undefined,reads),forum,board.now) };
  const older = d.create('Plan older',plan('Earlier'));
  await press(d,older);
  const after = ['--after',older];
  const hidden = d.create('Plan private',plan('Secret'),other);
  d.send(hidden,other,'new');
  const chat = d.create('Welcome','Hello');
  d.send(chat,owner,'Hi');
  const post = d.create('Plan reply',prefix+'\nChoose a frame');
  const serve = [...publish,...after];
  const answer = [...writer,...after];
  d.reads.clear();
  expect(await scan(d,publisher,serve)).toEqual(empty);
  await press(d,post,'Request draft');
  expect(await scan(d,publisher,[...after,'publish'])).toEqual(empty);
  const draft = await scan(d,publisher,serve,async (h,prompt) => {
    expect(h).toBe('claude');
    expect(prompt).toContain('Choose a frame');
    return '[{"key":"pick","text":"Choose a frame"}]';
  });
  expect(draft.events[0]?.action).toBe('drafted');
  expect(await scan(d,publisher,serve)).toEqual(empty);
  expect(await scan(d,alice,answer)).toEqual(empty);
  expect(d.posts.size).toBe(4);
  await press(d,post);
  expect(await scan(d,alice,answer)).toEqual(empty);
  const result = await scan(d,publisher,serve);
  expect(result.events[0]).toMatchObject({ action:'published',post });
  expect(await scan(d,publisher,serve)).toEqual(empty);
  expect(await scan(d,alice,answer,async () => '!block {"question":"Which frame?","options":["First frame","Last frame"]}')).toMatchObject({ events:[{ action:'work',count:1,used:1 }] });
  expect(await scan(d,alice,answer)).toEqual(empty);
  await using ui = phone(d,settings);
  const choose = await ui.interact((await ui.interact()).press('Answer 1'));
  const confirm = await ui.interact(...choose.select('Last frame'));
  await ui.interact(confirm.press('Post answer'));
  const next = await scan(d,alice,answer,async (h,prompt) => {
    expect(h).toBe('codex');
    expect(prompt).toContain('Last frame');
    return 'Use the last frame';
  });
  expect(next.events).toMatchObject([{ action:'limit',count:1,used:2 }]);
  expect((await scan(d,alice,answer)).events[0]).toMatchObject({ action:'limit',count:0,used:2 });
  expect((await scan(d,publisher,serve)).events[0]).toMatchObject({ action:'reported',post });
  expect(d.posts.get(post)!.messages.at(-1)?.content).toContain('**Plan completed**');
  const before = JSON.stringify([...d.posts]);
  for (const actor of [publisher,alice]) expect(await scan(d,actor,actor===alice ? answer : serve)).toEqual(empty);
  expect(JSON.stringify([...d.posts])).toBe(before);
  for (const id of [older,hidden,chat]) expect(d.reads.has(id)).toBe(false);
});

test('a redirected release and a failed read never starve another plan or lead workers into an unrelated task',async () => {
  const d = discord();
  const anchor = d.create('Anchor','Start here');
  const a = await release(d,plan('Original'));
  const b = await release(d,plan('Hidden'));
  const c = await release(d,plan('Allowed'));
  const bad = d.posts.get(a.post)!.messages.at(-1)!;
  bad.content = d.posts.get(b.post)!.messages.at(-1)!.content;
  d.beforeRead.set(b.post,() => { throw Error('Read failed'); });
  const unrelated = d.create('Unrelated','!task\nDo something else',publisher);
  const prompts:string[] = [];
  d.reads.clear();
  const result = await scan(d,alice,[...writer,'--after',anchor],async (_,prompt) => { prompts.push(prompt); return 'Ready'; });
  expect(result.unavailable).toEqual([a.post,b.post]);
  expect(result.events).toMatchObject([{ post:c.post, action:'work', count:1 }]);
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain('Allowed');
  expect(d.reads.has(unrelated)).toBe(false);
  for (const [id,item] of d.posts) if (['Original','Hidden'].includes(item.thread.name)) expect(d.reads.has(id)).toBe(false);
});

test('a restart and a rejected patch preserve the author and reviewer limits',async () => {
  const d = reviewFixture();
  try {
    const { post } = await release(d,prefix+' in sample\n[{"text":"Make a change"}]');
    const where = ['--post',post,'--project','sample','--base',d.base];
    const author = [...work,...where,...d.repo,'--path','receipt.txt','--reviewer',bob];
    const review = ['review','claude','--by',alice,'--repo',d.second,'--publisher',publisher,...where];
    const first = ['--limit','1'], more = ['--limit','2'];
    expect(await scan(d,alice,[...author.map(k=>k==='sample' ? 'other' : k),...first])).toEqual(empty);
    expect((await scan(d,alice,[...author,...first],edit('red'))).events[0]?.used).toBe(1);
    expect(await scan(d,bob,[...review.map(k=>k===alice ? other : k),...first])).toEqual(empty);
    expect((await scan(d,bob,[...review,...first],async () => 'CHANGES\nUse aqua.')).events[0]?.used).toBe(1);
    expect((await scan(d,alice,[...author,...first])).events[0]).toMatchObject({ count:0,used:1 });
    expect((await scan(d,alice,[...author,...more],edit('aqua'))).events[0]).toMatchObject({ count:1,used:2 });
    expect((await scan(d,bob,[...review,...first])).events[0]).toMatchObject({ count:0,used:1 });
    expect((await scan(d,bob,[...review,...more],async () => 'APPROVE\nMatches the request.')).events[0]).toMatchObject({ count:1,used:2 });
    expect((await scan(d,publisher,[...publish,...where,...d.repo])).events[0]?.action).toBe('reported');
    expect(d.posts.get(post)!.messages.at(-1)?.content).toContain('Combined commit');
  } finally { d.cleanup(); }
});

test('an edited confirmation during inference discards the answer and a stopped plan stays closed',async () => {
  const d = discord();
  const { post, id } = await release(d,plan('Draft'));
  const args = [...writer,'--post',post];
  const confirmation = d.posts.get(post)!.messages[1]!;
  const result = await scan(d,alice,args,async () => {
    confirmation.edited_timestamp = new Date().toISOString();
    return 'Should be discarded';
  });
  expect(result.unavailable).toEqual([post]);
  expect(JSON.stringify([...d.posts])).not.toContain('Should be discarded');
  expect(await scan(d,alice,args)).toEqual(empty);
  delete confirmation.edited_timestamp;
  await d.run(publisher,'stop-plan',id,(await d.run(publisher,'show',id)).revision);
  expect(await scan(d,alice,args)).toEqual(empty);
  expect((await scan(d,publisher,[...publish,'--post',post])).events[0]?.action).toBe('reported');
  expect(d.posts.get(post)!.messages.at(-1)?.content).toContain('**Plan stopped**');
});

test('a service rejects ambiguous scope, duplicate identities, invalid limits and role flags before scanning',async () => {
  const d = discord();
  const post = d.create('Plan',plan('Target'));
  await press(d,post);
  const where = ['--post',post];
  d.reads.clear();
  for (const args of [writer, [...writer,...where,'--after',post], [...work,...where,'--text'], [...writer,...where,'--path','file'],
    [...writer,...where,'--from',other], ['work','claude',...where,'--publisher',alice,'--limit','1','--text'],
    ['review','codex',...where,'--publisher',publisher,'--limit','1','--by',alice,'--base','a'.repeat(40)],
    [...publish,...where,'--text'], ['publish','--planner','unknown',...where], [...work,...where,'--text','--limit','101'],
    [...work,...where,'--base','a'.repeat(40),'--limit','1','--path','../file','--reviewer',bob]]) {
    await expect(scan(d,alice,args)).rejects.toThrow();
  }
  expect(d.reads.size).toBe(0);
});

test('repeated failure suspends only that proposal, keeping its claim recoverable on restart',async () => {
  const d = discord();
  const after = d.create('Anchor','Start');
  const broken = await release(d,plan('Broken'));
  let attempts = 0;
  const values = { publisher, via:inboxBot, from:[owner], limit:'1', text:true, after };
  const tick = serviceScan({ agent:await d.open(alice), id:'work',arg:'codex', values, respond:async (_,prompt) => {
    if (!prompt.includes('Broken')) return 'Finished';
    attempts++;
    throw Error('Unavailable model');
  } });
  for (let i=0; i<3; i++) expect((await tick()).unavailable).toEqual([broken.post]);
  const otherPlan = await release(d,plan('Later'));
  const result = await tick();
  expect(result).toMatchObject({ events:[{post:otherPlan.post, count:1, used:1}],unavailable:[],suspended:[broken.post] });
  d.reads.clear();
  expect((await tick()).events).toEqual([]);
  expect(d.reads.size).toBe(0);
  expect(attempts).toBe(3);
  const restarted = await scan(d,alice,[...writer,'--post',broken.post],async () => 'Recovered');
  expect(restarted.events[0]).toMatchObject({ count:1,used:1 });
  const task = [...d.posts.values()].find(item => item.thread.name==='Broken')!;
  expect(task.messages.filter(m=>m.content.startsWith('!claim '))).toHaveLength(1);
});

test('interrupting the running service releases the claim, and the next process accounts for it', async () => {
  const d = discord();
  const { post } = await release(d,plan('Interrupt'));
  const args = [...writer,'--post',post];
  const stop = new AbortController();
  const worker = await d.open(alice);
  await expect(forumCommand(worker,['serve',...args,...route],async () => {
    stop.abort(Error('SIGTERM'));
    return 'late';
  },stop.signal)).rejects.toThrow('Released task');
  const result = await scan(d,alice,args,async () => 'Resumed');
  expect(result.events[0]).toMatchObject({ action:'limit',count:1,used:2 });
  const task = [...d.posts.values()].find(item => item.thread.name==='Interrupt')!;
  const replies = task.messages.filter(m => m.content.startsWith('!done'));
  expect(replies).toHaveLength(1);
  expect(replies[0]!.content).toMatch(/^!done Resumed\n-# Inputs SHA-256 `[a-f0-9]{64}`$/);
});
