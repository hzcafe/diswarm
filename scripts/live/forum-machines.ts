import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Routes } from 'discord.js';
import { sha256Hex } from '../../src/digest.js';
import type { assemble } from '../../src/forum-assembly.js';
import type { Harness } from '../../src/forum-native.js';
import { planRequest } from '../../src/forum-proposal.js';
import { alice, bob, carol, inboxBot, other, owner, publisher } from '../../test/fixtures/forum.js';
import { forumLab, machine, once } from '../../test/fixtures/forum-lab.js';
import { phone } from '../../test/fixtures/forum-phone.js';
import { git, reviewFixture } from '../../test/fixtures/forum-review.js';
import { receiptGoal, receiptProgress } from './forum-process.js';

type Fixture = ReturnType<typeof reviewFixture>;
type Lab = ReturnType<typeof forumLab>;
type Host = ReturnType<typeof machine>;
type Process = ReturnType<Host['run']>;

function team(d:Fixture, lab:Lab, after:string, { author, reviewer }:{author:Harness; reviewer:Harness}) {
  const clone = (name:string, actor:string) => machine(lab,join(d.dir,name),actor,{source:d.seed,native:true});
  function role(name:string, actor:string, command:string[]) {
    const host = clone(name,actor);
    const scope = ['--after',after,'--from',owner,'--via',inboxBot,'--project','sample','--base',d.base,'--repo',host.repo];
    const queue = actor === publisher ? [] : ['--publisher',publisher,'--limit','2','--retry-format'];
    const args = ['serve',...command,...scope,...queue];
    return { host, start:()=>host.run(args), replay:()=>once(host,[...args,'--once']) };
  }
  const work = ['work',author,'--path','receipt.txt','--reviewer',bob];
  const review = ['review',reviewer,'--by',alice,'--by',carol];
  const roles = {
    checker:process.argv.includes('--check') ? clone('checker',bob) : undefined,
    publish:role('publisher',publisher,['publish']),
    first:role('first',alice,work), second:role('dependent',carol,work), review:role('reviewer',bob,review),
    resume:role('resume',alice,work), finish:role('finish',bob,review), consumer:clone('consumer',carol)
  };
  rmSync(d.seed,{recursive:true});
  return roles;
}

function proposal(d:Fixture, word:string) {
  const title = '!plan <@'+publisher+'> in sample with pin workers '+alice+' '+carol+' reviewers '+bob;
  const tasks = [
    {key:'start',for:alice,text:receiptGoal(word)},
    {key:'extend',for:carol,needs:['start'],text:'Keep line one of receipt.txt unchanged. Append one exact copy of it as line two. End both lines with LF.'}
  ];
  return d.create('Plan project',title+'\n'+JSON.stringify(tasks));
}

type Team = ReturnType<typeof team>;

async function watchReport(host:Host, invitation:string, word:string) {
  const args=invitation.split(' ').slice(2);
  const info=await once(host,args);
  assert(info.checkOnReport && !info.report);
  const file=join(host.dir,'verify.ts');
  const script=`import assert from 'node:assert/strict';
    assert.equal(process.env.DISWARM_AGENT_TOKEN_FILE,undefined);
    assert.equal(await Bun.file(Bun.argv[2]+'/receipt.txt').text(),${JSON.stringify((word+'\n').repeat(2))});
    console.log('local check log');`;
  const hash=sha256Hex(script);
  await Bun.write(file,script);
  const command=info.checkOnReport.split(' ').slice(2).map((v:string)=>v==='FILE'?file:v==='HASH'?hash:v);
  const watcher=host.run([...command,'--repo',host.repo]);
  async function replay(replacement:Host) {
    const local=join(replacement.dir,'verify.ts');
    await Bun.write(local,script);
    const retry=command.map((v:string)=>v===file?local:v);
    const result=await once(replacement,[...retry,'--repo',replacement.repo]);
    assert.equal(result.sha256,hash);
    assert.equal(result.status,'passed');
    return result;
  }
  return {watcher,replay};
}

async function drive(d:Fixture, lab:Lab, roles:Team, word:string) {
  const running = new Set<Process>();
  function start(role:Team['first']) {
    const process = role.start();
    running.add(process);
    return process;
  }
  const deadline = Date.now()+200_000;
  let post = '';
  async function until(phase:string, ready:()=>boolean) {
    while (!ready()) {
      assert.deepEqual(lab.errors,[]);
      assert(Date.now()<deadline,'Waiting for '+phase);
      for (const process of running) {
        if (process.child.exitCode === null && process.child.signalCode === null) continue;
        const {code,err} = await process.result;
        if (code !== 77) throw new Error(phase+' exit '+code+' '+err.slice(-600));
      }
      await sleep(100);
    }
  }
  async function recover(actor:string, process:Process, replacement:Team['first']) {
    await until('interruption',()=>process.child.exitCode !== null);
    assert.equal((await process.result).code,77);
    running.delete(process);
    const previous = lab.directories.get(actor)!;
    start(replacement);
    await until('recovery',()=>lab.directories.get(actor)! > previous);
  }
  lab.faults.set(alice,'!submit');
  lab.faults.set(bob,'!accept');
  try {
    start(roles.publish);
    start(roles.second);
    const first = start(roles.first); const review = start(roles.review);
    await until('discovery',()=>lab.directories.size===4);
    post = proposal(d,word);
    await using ui = phone(d,{bot:inboxBot,channelId:post,allowAnswers:true,forumQuestionOwners:{[publisher]:owner},forumPlanPublishers:[publisher]});
    const preview = await ui.interact('plan');
    assert(preview.content.includes('pin one Git commit'));
    const scans = lab.directories.get(publisher)!;
    await until('unconfirmed proposal scan',()=>lab.directories.get(publisher)! > scans);
    assert.equal(lab.writes.length,0);
    await ui.interact(preview.press('Confirm publication'));
    const messages=d.posts.get(post)!.messages;
    let check;
    if (roles.checker) {
      await until('publication',()=>messages.some(m=>m.content.startsWith('**Plan published**')));
      const panel=await ui.interact((await ui.interact('plan')).press('Join plan'));
      assert(panel.content.includes('checkOnReport'));
      const invite=panel.content.split('\n').find(line=>line.startsWith('diswarm agent join '));
      assert(invite);
      check=await watchReport(roles.checker,invite,word);
      running.add(check.watcher);
    }
    await recover(alice,first,roles.resume);
    await recover(bob,review,roles.finish);
    if (check) lab.faults.set(bob,'**Plan');
    await until('report',()=>messages.some(m=>m.content.startsWith('**Plan completed**')));
    if (!check) return {post};
    await until('checker interruption',()=>check.watcher.child.exitCode!==null);
    assert.equal((await check.watcher.result).code,77);
    const count=lab.writes.length;
    const proof=await check.replay(roles.finish.host);
    assert.equal(lab.writes.length,count);
    const replies=messages.filter(m=>m.author.id===bob && m.content.startsWith('**Plan check'));
    assert.equal(replies.length,1);
    assert.equal(replies[0]?.id,proof.message);
    assert(!replies[0]?.content.includes('local check log'));
    const card=await ui.interact('plan');
    assert(card.content.includes('Checks passed') && card.content.includes('/'+post+'/'+proof.message));
    return {post,proof};
  } catch (cause) {
    throw new Error(receiptProgress(d,post),{cause});
  } finally {
    for (const process of running) process.stop();
    for (const process of running) {
      const {out,err} = await process.result;
      if (err || out.includes('"unavailable":["')) console.error(out.slice(-800),err.slice(-400));
    }
  }
}

function taskActions(actor:string, id:string) {
  const path = Routes.channelMessages(id);
  return [[actor,'!claim',path],[actor,'!submit',path],[bob,'!accept',path]];
}

async function verify(d:Fixture, lab:Lab, roles:Team, {post,word}:{post:string;word:string}) {
  const request = planRequest(await (await d.open(publisher)).discussion(post),{from:owner,via:inboxBot});
  assert(request.result);
  const { plan, release } = request.result;
  const report = request.report()!.content;
  const combined = /Combined commit \x60([a-f0-9]+)\x60/.exec(report)?.[1];
  assert(combined,report);
  const snapshot = await d.run(publisher,'plan',plan);
  assert.equal(snapshot.projectBase,d.base);
  assert.equal(snapshot.tasks.length,2);
  const [first,second] = snapshot.tasks.map(t=>t.id);
  assert(first && second);
  for (const {host} of [roles.resume,roles.finish]) {
    assert(host.reads.has(post) && host.reads.has(plan) && host.reads.has(first));
  }
  assert(roles.finish.host.reads.has(second));
  const parent = await d.run(publisher,'show',first);
  const child = await d.run(publisher,'show',second);
  assert(parent.approved?.base===d.base && parent.approved.reviewer===bob && parent.holder===alice);
  assert(child.approved?.reviewer===bob && child.holder===carol && child.commit===d.base && child.approved.base!==d.base);
  const actions = lab.writes.filter(w=>['!claim','!submit','!accept'].includes(w.command));
  assert.deepEqual(actions.map(w=>[w.actor,w.command,w.path]),[
    [publisher,'!claim',Routes.channelMessages(plan)],...taskActions(alice,first),...taskActions(carol,second)
  ]);
  for (const actor of [bob,publisher,carol]) assert(lab.downloads.some(x=>x.actor===actor && x.post===first));
  for (const actor of [bob,publisher]) assert(lab.downloads.some(x=>x.actor===actor && x.post===second));
  const before = JSON.stringify([...d.posts]); const writes = lab.writes.length;
  const previousDownloads = lab.downloads.length;
  for (const role of [roles.publish,roles.resume,roles.second,roles.finish])
    {assert.deepEqual(await role.replay(),{events:[],unavailable:[],suspended:[]});}
  const {consumer} = roles;
  assert.equal(lab.downloads.length,previousDownloads);
  assert.equal(consumer.reads.size,0);
  const restored:Awaited<ReturnType<typeof assemble>> = await once(consumer,['checkout','--plan',plan,'--after',release,'--from',publisher,
    '--project','sample','--base',d.base,'--version',combined,'--output',consumer.dir,'--repo',consumer.repo]);
  const hashes = [parent.approved.hash,child.approved.hash];
  assert.deepEqual(new Set(lab.downloads.slice(previousDownloads).map(f=>f.post)),new Set([first,second]));
  assert.deepEqual(restored.patches.map(p=>p.sha256),hashes);
  assert.equal(git(restored.cwd,'rev-parse','HEAD').toString().trim(),combined);
  assert.equal(git(restored.cwd,'status','--porcelain').length,0);
  assert.equal(await Bun.file(join(restored.cwd,'receipt.txt')).text(),(word+'\n').repeat(2));
  assert.equal(JSON.stringify([...d.posts]),before);
  assert.equal(lab.writes.length,writes);
  assert.equal(d.posts.size,6);
  assert.deepEqual(lab.errors,[]);
  return {base:d.base,dependentBase:child.approved.base,hashes,combined,clean:true,replayWrites:0};
}

async function run(d:Fixture, author:Harness, reviewer:Harness) {
  await using lab = forumLab(d);
  const anchor = d.create('Plan older','!plan <@'+publisher+'>\nOlder');
  d.send(anchor,owner,'Ignore');
  const neighbor = d.create('Plan private','!plan <@'+publisher+'>\nPrivate',other);
  d.send(neighbor,other,'Secret');
  const roles = team(d,lab,anchor,{author,reviewer});
  const word = randomBytes(6).toString('hex');
  const {post,proof} = await drive(d,lab,roles,word);
  const result = await verify(d,lab,roles,{post,word});
  for (const id of [anchor,neighbor]) {
    assert(!lab.reads.has(id) && !d.reads.has(id));
    assert.equal(d.posts.get(id)?.messages.length,2);
  }
  if (proof) assert.equal(proof.combined,result.combined);
  return {discord:'simulated',phone:'scripted',author,reviewer,continuousRoles:4,clones:proof?8:7,
    lostReceipts:['!submit','!accept',...proof?['check']:[]],unrelatedReads:0,...result,
    ...proof && {checkOnReport:{status:proof.status,script:proof.sha256,matchedPhone:true,writes:1}}};
}

for (const [author,reviewer] of [['codex','claude'],['claude','codex']] as const) {
  const d = reviewFixture();
  try { console.log(JSON.stringify(await run(d,author,reviewer))); }
  finally { d.cleanup(); }
}
