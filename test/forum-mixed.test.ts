import { expect, test } from 'bun:test';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { sha256Hex } from '../src/digest.js';
import type { assemble } from '../src/forum-assembly.js';
import { forumCommand } from '../src/forum-cli.js';
import type { planStatus } from '../src/forum-plan-scope.js';
import { alice, bob, inboxBot, other, owner, publisher } from './fixtures/forum.js';
import { phone } from './fixtures/forum-phone.js';
import { git, reviewFixture } from './fixtures/forum-review.js';

const route = ['--from',owner,'--via',inboxBot];
const settings = { bot:inboxBot, allowAnswers:true, forumQuestionOwners:{ [publisher]:owner }, forumPlanPublishers:[publisher] };
const steps: Array<{ text:string; key:string; needs?:string[]; kind?:string }> = [
  { key:'last',text:'Finish',needs:['link'],kind:'code' },
  { key:'link',text:'Instructions',needs:['a'],kind:'text' },
  { key:'a',text:'Begin',needs:['decide'] },
  { key:'decide',text:'Choose',kind:'text' }
];
const long = 'Decision\n' + 'line\n'.repeat(440) + 'Aqua';
const denied = async ():Promise<string> => { throw new Error('Unexpected inference'); };

function fixture() {
  const d = reviewFixture();
  return { ...d, [Symbol.dispose]:d.cleanup };
}

type Fixture = ReturnType<typeof fixture>;
type Status = Awaited<ReturnType<typeof planStatus>>;

async function create(d: Fixture, project = false, rows = steps) {
  const header = '!plan <@'+publisher+'>' + (project ? ' in sample' : ' at '+d.base);
  const source = d.create('Plan',header+'\n'+JSON.stringify(rows));
  const options = { ...settings,channelId:source };
  await using ui = phone(d,options);
  const preview = await ui.interact('plan');
  await ui.interact(preview.press('Confirm publication'));
  const post = ['--post',source,...route];
  const publish = async () => await forumCommand(await d.open(publisher),['publish',...post]) as { plan:string; release:string };
  const release = await publish();
  const show = async () => await forumCommand(await d.open(alice),['plan',release.plan]) as Status;
  const ids = (await show()).tasks.map(t => t.id);
  const messages = d.posts.get(source)!.messages;
  const local = ['--base',d.base,...project ? ['--project','sample'] : []];
  const scope = ['--ready','--from',publisher,'--plan',release.plan];
  const text = ['work','claude',...scope,'--text','--request','answers','--limit','2'];
  const report = async () => forumCommand(await d.open(publisher),['report',...post,...local,...d.repo]);
  const checkout = async (...args:string[]) => await forumCommand(await d.open(bob),['checkout','--plan',release.plan,
    '--after',release.release,'--from',publisher,...local,'--repo',d.second,'--output',d.output,...args]) as Awaited<ReturnType<typeof assemble>>;
  return { ...release, publish, preview, options, show, ids, messages, scope, local, text, report, checkout };
}

type Plan = Awaited<ReturnType<typeof create>>;

async function patch(d: Fixture, t: Plan, id: string, [path, input]: [string,string]) {
  const work = ['work','codex',...t.scope,...t.local,...d.repo,'--request',id,'--path',path,'--reviewer',bob];
  const check = (prompt:string) => {
    const data = JSON.parse(prompt.split('\n').at(-1)!);
    expect(data.prerequisiteResults.at(-1).result).toBe(input);
  };
  const candidate = await forumCommand(await d.open(alice),work,async (_,prompt) => {
    check(prompt);
    return JSON.stringify({ files:[{ path, text:'new '+path+'\n' }] });
  });
  expect(candidate).toMatchObject({ id, state:'review' });
  await expect(t.checkout()).rejects.toThrow('approved patches');
  const review = ['review','claude',...t.scope,...t.local,'--by',alice,'--repo',d.second];
  expect(await forumCommand(await d.open(bob),review,async (_,prompt) => {
    check(prompt);
    return 'APPROVE\nApproved '+path;
  })).toMatchObject({ id,state:'done' });
}

test.each([false,true])('one phone plan carries a decision and an approved patch through a text step to a second checkout, project=%p',async project => {
  using d = fixture();
  const t = await create(d,project);
  const [last,link,first,choice] = t.ids as [string,string,string,string];
  expect(t.preview.content).toContain('Choose · Text');
  expect(t.preview.content).toContain('Begin · Code');
  expect((await t.show()).tasks.map(row => row.kind)).toEqual(['code','text','code','text']);
  const neighbor = d.create('Unrelated','!task',other);
  d.reads.clear();
  const write = async (text:string) => forumCommand(await d.open(alice),t.text,async () => text);
  expect(await write(long)).toMatchObject({ used:1, receipts:[{post:choice,state:'done'}] });
  const message = d.posts.get(choice)!.messages.at(-1)!;
  const file = message.attachments[0]!;
  d.posts.get(choice)!.thread.thread_metadata.archived = true;
  await patch(d,t,first,['receipt.txt',long]);
  expect(await write('Carry this change.')).toMatchObject({ used:2, receipts:[{post:link,state:'done'}] });
  await patch(d,t,last,['more.txt','Carry this change.']);
  expect((await d.checkout(bob,last)).prerequisites.map(p => p.task)).toEqual([first]);
  expect(await t.publish()).toMatchObject({plan:t.plan,release:t.release});
  const before = readdirSync(d.output);
  d.files.set(file.id,Buffer.alloc(file.size));
  await expect(t.report()).rejects.toThrow('digest mismatch');
  await expect(t.checkout()).rejects.toThrow('digest mismatch');
  expect(readdirSync(d.output)).toEqual(before);
  expect(t.messages).toHaveLength(3);
  d.files.set(file.id,Buffer.from(long));
  const receipt = await t.report();
  expect(receipt).toMatchObject({phase:'completed',done:4,approved:2});
  const reply = t.messages.at(-1)!;
  const combined = reply.content.match(/Combined commit .([a-f0-9]{40})./)?.[1];
  expect(combined).toBeDefined();
  expect(reply.content).toContain('Verified patch downloads · 2');
  expect(reply.content).toContain('[Text 4]');
  expect(reply.content).toContain('/'+choice+'/'+message.id);
  expect(reply.content).toContain('[Patch 1]');
  await using ui = phone(d,t.options);
  const panel = await ui.interact('plan');
  expect(panel.content).toContain(combined!);
  expect(panel.content).toContain('Text');
  expect(panel.content).toContain('Code');
  const saved = await t.checkout('--version',combined!);
  expect(saved.patches.map(p => p.task)).toEqual([first,last]);
  expect(saved.textResults).toEqual([
    { task:link,message:d.posts.get(link)!.messages.at(-1)!.id,sha256:sha256Hex('Carry this change.') },
    { task:choice,message:message.id,sha256:sha256Hex(long) }
  ]);
  for (const path of ['receipt.txt','more.txt']) expect(git(saved.cwd,'show','HEAD:'+path).toString()).toBe('new '+path+'\n');
  expect(await t.report()).toEqual(receipt);
  expect(t.messages).toHaveLength(4);
  expect(await forumCommand(await d.open(alice),t.text,denied)).toEqual({ used:2,reason:'limit',receipts:[] });
  expect(d.reads.has(neighbor)).toBeFalse();
},30_000);

test('invalid roles and source combinations fail before creating any drafts',async () => {
  using d = fixture();
  const file = join(d.dir,'plan.json');
  const agent = await d.open(publisher);
  for (const [kind,base] of [['unknown',d.base],['text',d.base],['code',undefined]] as const) {
    await Bun.write(file,JSON.stringify([{ text:'Task',kind }]));
    await expect(agent.plan(file,{request:'one',base})).rejects.toThrow();
  }
  expect(d.posts.size).toBe(0);
});

test('file preview and request receipts distinguish step kinds without depending on a phone confirmation',async () => {
  using d = fixture();
  const file = join(d.dir,'plan.json');
  const agent = await d.open(publisher);
  const options = { request:'same',base:d.base };
  await Bun.write(file,JSON.stringify(steps));
  const preview = await agent.plan(file,{...options,preview:true});
  expect(preview).toMatchObject({ order:[4,3,2,1] });
  expect(d.posts.size).toBe(0);
  const result = await agent.plan(file,options);
  expect(await agent.plan(file,options)).toEqual(result);
  const count = d.posts.size;
  await Bun.write(file,JSON.stringify(steps.map(row => row.key === 'last' ? {...row,kind:'text'} : row)));
  expect(await agent.plan(file,{...options,preview:true})).not.toEqual(preview);
  await expect(agent.plan(file,options)).rejects.toThrow();
  expect(d.posts.size).toBe(count);
});

test('a changed task opening cannot move a code task to the text queue under the same release',async () => {
  using d = fixture();
  const t = await create(d);
  const post = d.posts.get(t.ids[2]!)!;
  const message = post.messages.find(m => m.content.startsWith('!task'))!;
  message.content = message.content.replace(' at '+d.base,'');
  await expect(t.show()).rejects.toThrow('plan index');
  await expect(forumCommand(await d.open(alice),t.text,denied)).rejects.toThrow('plan index');
  await expect(t.checkout()).rejects.toThrow('plan index');
  await expect(t.report()).rejects.toThrow();
  expect(t.messages).toHaveLength(3);
});

test('stopping a mixed plan preserves the written decision and cancels pending changes without reporting a combined commit',async () => {
  using d = fixture();
  const t = await create(d);
  expect(await forumCommand(await d.open(alice),t.text,async () => 'Use Aqua.')).toMatchObject({used:1});
  await d.run(publisher,'stop-plan',t.plan,t.release);
  expect(await t.report()).toMatchObject({ phase:'stopped', cancelled:3, done:1, approved:0 });
  expect(t.messages.at(-1)!.content).not.toContain('Combined commit');
  await expect(t.checkout()).rejects.toThrow('approved patches');
});

test('a conflict counts only patches and links the exact step alongside the verified written decision',async () => {
  using d = fixture();
  const t = await create(d,false,[{text:'Decide',key:'choice',kind:'text'},
    {text:'First',key:'one',needs:['choice']},{text:'Second',key:'two',needs:['choice']}]);
  await forumCommand(await d.open(alice),t.text,async () => long);
  for (const id of t.ids.slice(1)) {
    await d.run(alice,'claim',id);
    const { cwd } = await d.checkout(alice,id);
    const proposed = await d.submit(id,d.patch(cwd,'receipt.txt',id+'\n'));
    await d.accept(id,proposed.revision);
  }
  const conflict = t.ids[2]!;
  const before = readdirSync(d.output);
  await expect(t.checkout()).rejects.toThrow('Conflicting reviewed patch');
  expect(readdirSync(d.output)).toEqual(before);
  const feedback = await t.report();
  expect(feedback).toMatchObject({ done:3, approved:2, conflict });
  expect(feedback).not.toHaveProperty('combined');
  expect(t.messages.at(-1)!.content).toContain('[Text 1]');
  await using ui = phone(d,t.options);
  const panel = await ui.interact('plan');
  expect(panel.content).toContain('Needs integration');
  const focus = await ui.interact(panel.press('Needs attention'));
  expect(focus.content).toContain('Git conflict');
  expect(focus.content).toContain('Second');
  expect(focus.content).not.toContain('Decide');
});

test('changing just the selected kind invalidates an open confirmation',async () => {
  using d = fixture();
  const doc = JSON.stringify(steps);
  const source = d.create('Plan', '!plan <@'+publisher+'> at '+d.base+'\n'+doc);
  await using ui = phone(d,{...settings,channelId:source});
  const preview = await ui.interact('plan');
  const messages = d.posts.get(source)!.messages;
  messages[0]!.content = messages[0]!.content.replace('"kind":"text"','"kind":"code"');
  await ui.interact(preview.press('Confirm publication'));
  expect(messages).toHaveLength(1);
  expect(d.posts.size).toBe(1);
});
