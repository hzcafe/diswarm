import { expect, test } from 'bun:test';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { assemble } from '../src/forum-assembly.js';
import { forumCommand } from '../src/forum-cli.js';
import { alice, bob, inboxBot, other, owner, publisher } from './fixtures/forum.js';
import { phone } from './fixtures/forum-phone.js';
import { git, reviewFixture } from './fixtures/forum-review.js';

type Trial = ReturnType<typeof reviewFixture>;
type Step = { text:string; key?:string; needs?:string[] };
const siblings = [{ text:'First' },{ text:'Second' }];
const route = ['--from',owner,'--via',inboxBot];
const settings = { bot:inboxBot, allowAnswers:true,
  forumQuestionOwners:{ [publisher]:owner }, forumPlanPublishers:[publisher] };

async function proposal(d: Trial, steps: Step[], project = false) {
  const header = '!plan <@' + publisher + '>' + (project ? ' in sample' : ' at ' + d.base);
  const source = d.create('Plan work',header + '\n' + JSON.stringify(steps));
  await using ui = phone(d,{ ...settings, channelId:source });
  const button = (await ui.interact('plan')).press('Confirm publication');
  await ui.interact(button);
  const release = await forumCommand(await d.open(publisher),['publish','--post',source,...route]) as { plan:string; release:string };
  const { plan } = release;
  const { tasks } = await forumCommand(await d.open(alice), ['plan',plan]) as { tasks:Array<{ id:string }> };
  const ids = tasks.map(t => t.id);
  const report = async (...args: string[]) => forumCommand(await d.open(publisher),['report','--post',source,...route,...args]);
  const local = ['--base',d.base,...project ? ['--project','sample'] : []];
  const target = ['--plan',plan,'--after',release.release,'--from',publisher];
  const checkout = async (...args:string[]) => await forumCommand(await d.open(bob),
    ['checkout',...target,'--repo',d.second,'--output',d.output,...args]) as Awaited<ReturnType<typeof assemble>>;
  return { ...release, ids, source, messages:d.posts.get(source)!.messages, target, local, report, checkout };
}

async function approve(d:Trial, post:string, file:string, text:string | Buffer) {
  await d.run(alice,'claim',post);
  const { cwd } = await d.checkout(alice,post);
  const submission = await d.submit(post,d.patch(cwd,file,text));
  const result = await d.accept(post,submission.revision);
  expect(result.state).toBe('done');
  return { task:post, message:submission.revision, sha256:result.approved!.hash };
}

function trial() {
  const d = reviewFixture();
  return { ...d, [Symbol.dispose]:d.cleanup };
}

test('a phone plan integrates a diamond once in dependency order and repeats on another clone after archival',async () => {
  using d = trial();
  const neighbor = d.create('Other','!task',other);
  const t = await proposal(d,[{ text:'Last',needs:['b','c'] }, { key:'a',text:'First' },
    { key:'b',text:'Left',needs:['a'] },{ key:'c',text:'Right',needs:['a'] }]);
  const [last,a,b,c] = t.ids as [string,string,string,string];
  const bytes = Buffer.from([0,1,20,245]);
  const patches = [await approve(d,a,'proof.bin',bytes),await approve(d,b,'left','left\n'),
    await approve(d,c,'right','right\n'),await approve(d,last,'receipt.txt','done\n')];
  d.posts.get(a)!.thread.thread_metadata.archived = true;
  writeFileSync(join(d.seed,'receipt.txt'),'private changes\n');
  d.reads.clear();
  const result = await t.report(...t.local,...d.repo);
  const combined = t.messages.at(-1)!.content.match(/Combined commit .([a-f0-9]{40})./)?.[1];
  expect(combined).toBeDefined();
  expect(t.messages.at(-1)!.content).toContain('tests not run');
  expect(result).toMatchObject({ combined, phase:'completed', approved:4 });
  expect(await t.report(...t.local,'--repo',d.second)).toEqual(result);
  expect(t.messages).toHaveLength(4);
  await using ui = phone(d,{ ...settings,channelId:t.source });
  const panel = await ui.interact('plan');
  expect(panel.content).toContain(combined!);
  expect(panel.content).toContain('tests not run');
  expect(panel.buttons.find(button => button.label === 'View report')?.url).toEndWith('/' + t.source + '/' + t.messages[3]!.id);
  const before = JSON.stringify([...d.posts]);
  const verified = await t.checkout(...t.local,'--version',combined!);
  expect(verified).toMatchObject({ combined, patches, base:d.base, publisher, plan:t.plan, release:t.release });
  expect(git(verified.cwd,'rev-parse','HEAD').toString().trim()).toBe(combined!);
  expect(git(verified.cwd,'rev-parse','HEAD^').toString().trim()).toBe(d.base);
  expect(git(verified.cwd,'status','--porcelain')).toHaveLength(0);
  for (const file of ['left','right']) expect(readFileSync(join(verified.cwd,file),'utf8')).toBe(file + '\n');
  expect(readFileSync(join(verified.cwd,'receipt.txt'),'utf8')).toBe('done\n');
  expect(readFileSync(join(verified.cwd,'proof.bin'))).toEqual(bytes);
  expect(readFileSync(join(d.seed,'receipt.txt'),'utf8')).toBe('private changes\n');
  expect(git(d.second,'status','--porcelain')).toHaveLength(0);
  expect(d.reads.has(neighbor)).toBeFalse();
  expect(JSON.stringify([...d.posts])).toBe(before);
},30_000);

test('a genuine three-way conflict identifies the task in Discord and leaves no combined directory',async () => {
  using d = trial();
  const t = await proposal(d,siblings);
  for (const id of t.ids) await approve(d,id,'receipt.txt',id+'\n');
  const before = readdirSync(d.output);
  await expect(t.checkout(...t.local)).rejects.toThrow('Conflicting reviewed patch');
  expect(readdirSync(d.output)).toEqual(before);
  const conflict = t.ids[1]!;
  const result = await t.report(...t.local,...d.repo);
  expect(result).toMatchObject({ conflict, approved:2 });
  expect(result).not.toHaveProperty('combined');
  const body = t.messages.at(-1)!.content;
  expect(body).toContain('Plan needs integration');
  expect(body).toContain('Git conflict at <#' + conflict + '>');
  expect(body).not.toContain('Combined commit');
  expect(body).not.toContain(d.dir);
  expect(await t.report(...t.local,...d.repo)).toEqual(result);
  expect(t.messages).toHaveLength(4);
  await expect(t.report()).rejects.toThrow('changed');
  await using ui = phone(d,{ ...settings,channelId:t.source });
  const panel = await ui.interact('plan');
  expect(panel.content).toContain('Needs integration');
  expect(panel.content).toContain('Needs attention (1)');
  const focus = await ui.interact(panel.press('Needs attention'));
  expect(focus.content).toContain('Git conflict');
  expect(focus.content).not.toContain('Nothing needs attention');
  expect(focus.buttons.some(b => b.url?.includes('/' + conflict + '/'))).toBeTrue();
  expect(focus.buttons.some(b => b.url?.includes('/' + t.ids[0]! + '/'))).toBeFalse();
  const report = t.messages.at(-1)!;
  for (const id of [t.ids[0]!,other]) {
    report.content = body.replace(conflict,id);
    const stale = await ui.interact(panel.press('Refresh'));
    expect(stale.content).toContain('Could not verify');
    expect(stale.content).not.toContain('Git conflict');
    expect(stale.buttons.some(b => b.label === 'View report')).toBeFalse();
  }
  report.content = body;
  report.edited_timestamp = 'changed';
  expect((await ui.interact('plan')).content).toContain('Could not verify');
  expect(d.reads.has(other)).toBeFalse();
},20_000);

test('a conflict cannot hide a corrupt later patch or turn a missing local repository into a report',async () => {
  using d = trial();
  const t = await proposal(d,[...siblings,{text:'Third'}]);
  for (const id of t.ids) await approve(d,id,'receipt.txt',id+'\n');
  const last = [...d.files.keys()].at(-1)!;
  d.files.set(last,Buffer.alloc(d.files.get(last)!.length));
  await expect(t.report(...t.local,...d.repo)).rejects.toThrow('digest mismatch');
  await expect(t.report(...t.local,'--repo',join(d.dir,'absent'))).rejects.toThrow();
  expect(await forumCommand(await d.open(publisher),['report','--ready',...route,...t.local,...d.repo]))
    .toEqual({ terminal:false, unavailable:[t.source] });
  expect(t.messages).toHaveLength(3);
},20_000);

test('the plan checkout rejects incomplete and stopped work, a different release and foreign edges before reading them',async () => {
  using d = trial();
  const t = await proposal(d,siblings);
  const neighbor = d.create('Another','!task',other);
  await expect(t.checkout(...t.local)).rejects.toThrow('completed plan');
  await expect(d.run(alice,'checkout','--plan',t.plan,'--after',neighbor,'--from',publisher,...t.local,'--output',d.output))
    .rejects.toThrow('release ID');
  await expect(d.run(alice,'checkout','--plan',t.plan,'--after',t.release,'--from',other,...t.local,'--output',d.output))
    .rejects.toThrow('trusted plan publisher');
  await approve(d,t.ids[0]!,'receipt.txt','done\n');
  d.send(t.plan,owner,'!stop-plan',{message_reference:{message_id:t.release}});
  const before = readdirSync(d.output);
  await expect(t.checkout(...t.local)).rejects.toThrow('completed plan');
  expect(await t.report(...t.local,...d.repo)).toMatchObject({ phase:'stopped', approved:1, cancelled:1 });
  expect(t.messages.at(-1)!.content).not.toContain('Combined commit');
  const second = await proposal(d,siblings);
  await d.run(publisher,'needs',second.ids[1]!,'--needs',neighbor);
  d.reads.clear();
  await expect(second.checkout(...second.local)).rejects.toThrow();
  expect(d.reads.has(neighbor)).toBeFalse();
  expect(readdirSync(d.output)).toEqual(before);
},20_000);

test('wrong Git pins, hidden approvals and a changed outcome remove all local output and leave nothing on Discord',async () => {
  using d = trial();
  const t = await proposal(d,[siblings[0]!]);
  const [first] = t.ids as [string];
  await approve(d,first,'receipt.txt','ready\n');
  const before = readdirSync(d.output);
  const wrong = 'f'.repeat(40);
  await expect(t.checkout('--base',wrong)).rejects.toThrow('project and base');
  await expect(t.checkout(...t.local,'--version',wrong)).rejects.toThrow('differs');
  await expect(t.report('--base',wrong,...d.repo)).rejects.toThrow('proposal');
  d.reads.clear();
  expect(await forumCommand(await d.open(publisher),['report','--ready',...route,'--base',wrong,...d.repo]))
    .toEqual({ terminal:false, unavailable:[] });
  expect(d.reads.has(t.plan)).toBeFalse();
  const approval = d.posts.get(first)!.messages.at(-1)!;
  let count = 0;
  d.beforeRead.set(first,() => {
    if (++count % 2 === 0) approval.content += '\nchanged verdict';
  });
  await expect(t.checkout(...t.local)).rejects.toThrow('evidence changed');
  await expect(t.report(...t.local,...d.repo)).rejects.toThrow('changed');
  d.beforeRead.set(first,() => {
    if (++count % 2 === 0) approval.edited_timestamp = 'changed';
  });
  await expect(t.checkout(...t.local)).rejects.toThrow('evidence changed');
  expect(readdirSync(d.output)).toEqual(before);
  expect(t.messages).toHaveLength(3);
},20_000);

test('each CLI mode requires its own arguments before reading release history',async () => {
  using d = trial();
  const t = await proposal(d,siblings);
  const post = t.ids[0]!;
  d.reads.clear();
  for (const invalid of [
    ['checkout',...t.target],['checkout',...t.local],['checkout',post,...t.target,...t.local],
    ['checkout',...t.target,...t.local,'--claim',post],['checkout',...t.target,...t.local,'--from',other],
    ['checkout',post,'--version',d.base],['checkout',...t.target,'--base','main'],
    ['checkout',...t.target,...t.local,'--version','abc'],['checkout','--plan',t.plan,'--from',publisher,...t.local],
    ['checkout','--plan',t.plan,'--after',t.release,...t.local]
  ]) await expect(forumCommand(await d.open(alice),[...invalid,'--output',d.output])).rejects.toThrow();
  for (const invalid of [['--repo',d.seed],['--project','sample'],['--base','main'],[...t.local,'--project','..']])
    {await expect(t.report(...invalid)).rejects.toThrow();}
  await expect(d.run(publisher,'publish','--post',t.source,...route,...t.local)).rejects.toThrow();
  expect(d.reads.size).toBe(0);
  expect(t.messages).toHaveLength(3);
});

test('a project report requires each task to use the same locally pinned commit and project',async () => {
  using d = trial();
  const t = await proposal(d,siblings,true);
  for (const [i,post] of t.ids.entries()) {
    const path = 'file' + i + '.txt';
    await forumCommand(await d.open(alice),['work','codex','--ready','--from',publisher,'--post',post,'--path',path,
      '--request','work-'+i,'--reviewer',bob,...t.local,...d.repo],async () => JSON.stringify({files:[{path,text:'done\n'}]}));
    const view = await d.run(bob,'show',post);
    expect(view.state).toBe('review');
    await d.accept(post,view.revision);
  }
  await expect(t.checkout('--base',d.base)).rejects.toThrow('project and base');
  await expect(t.report('--base',d.base,...d.repo)).rejects.toThrow('proposal');
  await expect(t.report('--base','f'.repeat(40),'--project','sample',...d.repo)).rejects.toThrow('project and base');
  const result = await t.checkout(...t.local);
  const combined = git(result.cwd,'rev-parse','HEAD').toString().trim();
  expect(await forumCommand(await d.open(publisher),['report','--ready',...route,...t.local,...d.repo])).toMatchObject({ combined, approved:2 });
  expect(t.messages.at(-1)!.content).toContain(combined);
  expect(t.messages).toHaveLength(4);
},20_000);
