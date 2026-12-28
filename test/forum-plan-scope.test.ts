import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { Routes } from 'discord.js';
import { ForumAgent } from '../src/forum-agent.js';
import { forumCommand } from '../src/forum-cli.js';
import { temporaryDirectory } from '../src/temporary-directory.js';
import { alice, bob, discord, forum, guild, other, publisher } from './fixtures/forum.js';
import { reviewFixture } from './fixtures/forum-review.js';

async function fixture(rows: unknown[] = [{ text:'Copy', needs:['write'] }, { key:'write', text:'Write' }]) {
  const dir = await temporaryDirectory(join(process.cwd(), 'plan-scope-'));
  const file = join(dir.path, 'plan.json');
  await Bun.write(file, JSON.stringify(rows));
  const d = discord(); const rest = d.api(publisher);
  const publish = async (request = 'first') => {
    const result = await (await ForumAgent.connect(rest, forum, d.now)).plan(file, { request });
    if (!('plan' in result)) throw new Error('Missing release.');
    return result;
  };
  return { ...d, rest, publish, [Symbol.asyncDispose]: () => dir[Symbol.asyncDispose]() };
}

const scope = (plan: string) => ['--ready', '--from', publisher, '--plan', plan];

test('one plan survives restarts in input order without listing or reading adjacent tasks by the same publisher', async () => {
  await using d = await fixture();
  await d.publish('unrelated');
  const { plan, release, tasks: [copy, write] } = await d.publish();
  await d.run(publisher,'create','Extra','Same dependency','--needs',plan,'--for',alice);
  const rest = d.api(alice); const get = rest.get;
  rest.get = async (path, opts) => {
    expect([Routes.guildActiveThreads(guild), Routes.channelThreads(forum, 'public')]).not.toContain(path);
    return get(path, opts);
  };
  const run = async (...args: string[]) => forumCommand(await ForumAgent.connect(rest, forum, d.now), args);
  d.reads.clear();
  expect(await run('plan',plan)).toMatchObject({ plan, release, publisher, counts:{ waiting:1, ready:1 },
    tasks:[{ id:copy!.id, waitingFor:[write!.id] }, { id:write!.id, state:'ready' }] });
  const claim = ['claim',...scope(plan),'--request','take'];
  const held = await run(...claim);
  expect(held).toMatchObject({ id:write!.id });
  expect(await run(...claim)).toEqual(held);
  const lease = (await d.run(alice,'show',write!.id)).lease!;
  await run('done',write!.id,'Complete','--claim',lease.id);
  d.posts.get(write!.id)!.thread.thread_metadata.archived = true;
  d.posts.get(plan)!.thread.thread_metadata.archived = true;
  expect(await run('claim',...scope(plan))).toMatchObject({ id:copy!.id });
  expect(d.reads).toEqual(new Set([plan,copy!.id,write!.id]));
});

test('a trusted creator is checked before following links and assignment still wins inside the plan', async () => {
  await using d = await fixture([{ text:'Open' }, { text:'Assigned', for:alice }]);
  const { plan, tasks } = await d.publish();
  d.reads.clear();
  await expect(d.run(alice,'claim','--ready','--from',other,'--plan',plan)).rejects.toThrow('publisher');
  expect(d.reads.size).toBe(0);
  expect(await d.run(alice,'claim',...scope(plan))).toMatchObject({ id:tasks[1]!.id });
});

test.each(['ordinary','pending','order','webhook','missing','outside','changed','owner'])('invalid %s fails closed with no fallback pickup', async kind => {
  await using d = await fixture();
  const ordinary = d.create('Other','!task',publisher);
  const { plan, tasks } = await d.publish();
  const message = d.posts.get(plan)!.messages.at(-1)!; const member = d.posts.get(tasks[0]!.id)!;
  if (kind === 'pending') d.posts.get(plan)!.messages.pop();
  if (kind === 'order') {
    const lines = message.content.split('\n');
    message.content = [...lines.slice(0,2), ...lines.slice(2).toReversed()].join('\n');
  }
  if (kind === 'webhook') message.webhook_id = other;
  if (kind === 'missing') d.posts.delete(member.thread.id);
  if (kind === 'outside') member.thread.parent_id = other;
  if (kind === 'changed') member.messages[0]!.edited_timestamp = 'changed';
  if (kind === 'owner') member.thread.owner_id = other;
  const id = kind === 'ordinary' ? ordinary : plan;
  await expect(d.run(alice,'claim',...scope(id))).rejects.toThrow();
  expect([...d.posts.values()].flatMap(p => p.messages).some(m => m.author.id === alice)).toBeFalse();
});

test('plan selection cannot broaden a direct action or combine with a post cursor', async () => {
  const d = discord();
  const args = ['--base','a'.repeat(40),'--plan',other,'--from',publisher];
  for (const cmd of [
    ['plan',other,'--file','plan.json'], ['claim',other,'--plan',other], ['claim','--ready','--plan',''],
    ['review','codex',other,other,'--plan',other],
    ['work','codex',other,'--claim',other,...args,'--path','x','--reviewer',bob],
    ['review','codex','--ready',...args,'--by',alice,'--post',other],
    ['review','codex','--ready',...args,'--by',alice,'--limit','2','--after',other],
    ['work','codex','--ready',...args,'--path','x','--reviewer',bob,'--request','x','--post',other]
  ]) await expect(forumCommand(await d.open(alice),cmd)).rejects.toThrow(/Discord ID|diswarm agent/);
});

test('a long plan survives disconnect during indexing and refuses truncated or edited pages', async () => {
  await using d = await fixture(Array.from({ length: 101 }, (_, i) => ({ text:'Task ' + i })));
  const send = d.rest.post;
  d.rest.post = async (path, options) => {
    const result = await send(path, options);
    if (JSON.stringify(options?.body).includes('Plan index')) throw new Error('Disconnected');
    return result;
  };
  await expect(d.publish()).rejects.toThrow('Disconnected');
  const gate = [...d.posts.values()][0]!;
  await expect(d.run(alice,'claim',...scope(gate.thread.id))).rejects.toThrow();
  d.rest.post = send;
  const receipt = await d.publish();
  expect(await d.publish()).toEqual(receipt);
  const pages = gate.messages.filter(m => m.content.includes('Plan index'));
  expect(pages.length).toBe(2);
  for (const m of pages) expect(m.content.length).toBeLessThanOrEqual(2000);
  expect(await d.run(alice,'plan',receipt.plan)).toMatchObject({ counts:{ ready:101 } });
  pages[0]!.edited_timestamp = 'changed';
  await expect(d.run(alice,'claim',...scope(receipt.plan))).rejects.toThrow('index');
  gate.messages = gate.messages.filter(m => !pages.includes(m));
  await expect(d.run(alice,'plan',receipt.plan)).rejects.toThrow('index');
}, 20000);

test('a plan author and reviewer stay inside one release and recover the author budget from archived members', async () => {
  const d = reviewFixture();
  try {
    const file = join(d.dir,'plan.json');
    await Bun.write(file, JSON.stringify([{ text:'Receipt' }]));
    const creator = await d.open(publisher);
    const publish = async (request: string) => {
      const result = await creator.plan(file, { base:d.base, request });
      if (!('plan' in result)) throw new Error('Missing plan.');
      return result;
    };
    const decoy = await publish('decoy');
    const { plan, tasks } = await publish('wanted');
    const work = async (id: string) => forumCommand(await d.open(alice),
      ['work','codex',...scope(id),'--request','write','--limit','1','--base',d.base,'--path','receipt.txt','--reviewer',bob,...d.repo],
      async () => JSON.stringify({ files:[{ path:'receipt.txt',text:'approved\n' }] }));
    await work(decoy.plan);
    d.reads.clear();
    expect(await work(plan)).toMatchObject({ used:1, receipts:[{ post:tasks[0]!.id, state:'review' }] });
    expect(await forumCommand(await d.open(bob),
      ['review','claude',...scope(plan),'--by',alice,'--limit','2','--base',d.base,'--repo',d.second],
      async () => 'APPROVE\nMatches the requested receipt.')).toMatchObject({ reason:'closed', receipts:[{ post:tasks[0]!.id, state:'done' }] });
    d.posts.get(tasks[0]!.id)!.thread.thread_metadata.archived = true;
    expect(await work(plan)).toEqual({ receipts:[], used:1, reason:'limit' });
    expect(d.reads).toEqual(new Set([plan,tasks[0]!.id]));
  } finally { d.cleanup(); }
});

test('an external prerequisite can unblock a plan but is never a pickup candidate', async () => {
  const d = discord();
  const external = d.create('External', '!task', publisher);
  await using dir = await temporaryDirectory(join(process.cwd(), 'plan-parent-'));
  const path = join(dir.path,'parent.json');
  await Bun.write(path, JSON.stringify([{ text:'Depends', needs:[external] }]));
  const receipt = await (await d.open(publisher)).plan(path, { request:'outside' });
  if (!('plan' in receipt)) throw new Error('Missing plan.');
  const worker = await d.open(alice);
  const cmd = ['claim',...scope(receipt.plan)];
  await expect(forumCommand(worker,cmd)).rejects.toThrow('No ready');
  const creator = await d.open(publisher);
  await creator.change(external,'!claim');
  await creator.change(external,'!done Ready');
  expect(await forumCommand(worker,cmd)).toMatchObject({ id:receipt.tasks[0]!.id, holder:alice });
});

test('a page removed before publication prevents release and the next publisher restores it', async () => {
  await using d = await fixture(Array.from({ length:20 }, (_,i) => ({ key:'k'.repeat(95) + i, text:'Task ' + i })));
  const send = d.rest.post;
  d.rest.post = async (path,options) => {
    const sent = await send(path,options);
    if (JSON.stringify(options?.body).includes('Plan index')) [...d.posts.values()][0]!.messages.pop();
    return sent;
  };
  await expect(d.publish()).rejects.toThrow('index');
  const [gate, first] = d.posts.keys();
  await expect(d.run(alice,'claim',first!)).rejects.toThrow();
  d.rest.post = send;
  const result = await d.publish();
  expect(result.plan).toBe(gate!);
  expect(await d.run(bob,'plan',result.plan)).toMatchObject({ counts:{ ready:20 } });
  expect(d.posts.size).toBe(21);
});
