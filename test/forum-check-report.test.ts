import { expect, test } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha256Hex } from '../src/digest.js';
import { forumCommand } from '../src/forum-cli.js';
import type { inspectJoin } from '../src/forum-join.js';
import { alice, bob, carol, inboxBot, other, owner, publisher } from './fixtures/forum.js';
import { proposal } from './fixtures/forum-idle.js';
import { invite } from './fixtures/forum-plan-answers.js';
import { forumLab, machine, once } from './fixtures/forum-lab.js';
import { reviewFixture } from './fixtures/forum-review.js';

async function setup(options='') {
  const d = reviewFixture();
  try {
    const plan = await proposal(d,[{text:'Change receipt'}],' at '+d.base+options);
    const {task,post} = plan;
    const source = d.posts.get(post)!;
    const neighbor = d.create('Another plan','Unrelated',other);
    const inspect = ['join',...invite(plan)];
    const status = async (actor=bob) => await forumCommand(await d.open(actor),inspect) as Awaited<ReturnType<typeof inspectJoin>>;
    const script = join(d.dir,'verify.ts'); const proof = join(d.dir,'starts');
    const program = `import { appendFileSync } from 'node:fs';
      const [,,cwd,commit]=Bun.argv;
      appendFileSync(${JSON.stringify(proof)},commit+'\\n');
      if (await Bun.file(cwd+'/receipt.txt').text()!=='delivered') process.exit(3);
      if (process.env.DISWARM_AGENT_TOKEN_FILE) process.exit(4);
      console.log('Local only');`;
    writeFileSync(script,program);
    const hash = sha256Hex(program);
    const args = ['check-plan','--join',...invite(plan),'--base',d.base,'--on-report','--check',script,'--sha256',hash];
    async function approve() {
      await d.run(alice,'claim',task);
      const {cwd}=await d.checkout(alice,task);
      const file=d.patch(cwd,'receipt.txt','delivered');
      const submission=await d.run(alice,'submit',task,bob,'--file',file,...d.repo);
      await d.run(bob,'accept',task,submission.revision,'Ready','--repo',d.second);
    }
    async function publish() {
      await d.run(publisher,'report','--post',post,'--from',owner,'--via',inboxBot,'--base',d.base,...d.repo);
      return source.messages.at(-1)!;
    }
    const run = async (actor=bob, signal?:AbortSignal) => forumCommand(await d.open(actor),[...args,'--repo',d.second],undefined,signal);
    return {...d,...plan,script,proof,hash,source,neighbor,inspect,status,args,approve,publish,runCheck:run,[Symbol.dispose]:d.cleanup};
  } catch (error) { d.cleanup(); throw error; }
}

test('a reviewer starts before the first claim, then checks the published commit and recovers its receipt on restart',async()=>{
  using t=await setup();
  await using lab=forumLab(t);
  const reviewer=machine(lab,join(t.dir,'reviewer'),bob,{source:t.seed});
  const found=await once(reviewer,t.inspect);
  expect(found.checkOnReport).toBeString();
  const command=found.checkOnReport.split(' ').slice(2).map((s:string)=>s==='FILE'?t.script:s==='HASH'?t.hash:s);
  expect(command).toEqual(t.args);
  command.push('--repo',reviewer.repo);
  await using watcher=reviewer.run(command);
  const end=Date.now()+5000;
  reviewer.reads.clear();
  while (!reviewer.reads.has(t.task) && Date.now()<end && watcher.child.exitCode===null) await Bun.sleep(20);
  expect(reviewer.reads.has(t.task)).toBeTrue();
  expect(existsSync(t.proof)).toBeFalse();
  await t.approve();
  expect(existsSync(t.proof)).toBeFalse();
  const report=await t.publish();
  const {code,out,err}=await watcher.result;
  expect(err).not.toContain('Local only');
  expect(code,err).toBe(0);
  const checked=JSON.parse(out);
  const {combined}= (await t.status()).report!;
  expect(checked).toMatchObject({status:'passed',exit:0,reviewer:bob,report:report.id,combined,sha256:t.hash});
  expect(t.source.messages.at(-1)!.message_reference?.message_id).toBe(report.id);
  expect(await once(reviewer,command)).toEqual(checked);
  expect(readFileSync(t.proof,'utf8')).toBe(combined+'\n');
  expect(lab.writes).toHaveLength(1);
  expect(reviewer.reads.has(t.neighbor)).toBeFalse();
  expect(lab.errors).toEqual([]);
},25000);

test('waiting requires one invitation, a matching project and an independent role',async()=>{
  using t=await setup(' workers '+alice+' reviewers '+bob);
  expect((await t.status(alice)).checkOnReport).toBeUndefined();
  expect((await t.status(bob)).checkOnReport).toContain('--on-report');
  await expect(t.runCheck(alice)).rejects.toThrow('independent');
  await expect(t.runCheck(carol)).rejects.toThrow('team');
  const agent=await t.open(bob);
  const first=t.args;
  const variants=[
    first.filter(a=>a!=='--on-report'),
    [...first,'--version',t.base],
    [...first,'--on-report'],
    [...first,'--after',t.post],
    first.map(a=>a===t.base?'f'.repeat(40):a),
    first.map(a=>a===t.hash?'0'.repeat(64):a).concat('--repo',t.second)
  ];
  for(const args of variants) await expect(forumCommand(agent,args)).rejects.toThrow();
  expect(existsSync(t.proof)).toBeFalse();
});

test('a stopped plan, a removed confirmation and a deadline do not launch checks',async()=>{
  using t=await setup(' for 5m');
  t.advance(300001);
  await expect(t.runCheck()).rejects.toThrow('active code plan');
  expect(existsSync(t.proof)).toBeFalse();
  using next=await setup();
  await next.run(publisher,'stop-plan',next.plan,next.release);
  await expect(next.runCheck()).rejects.toThrow('active code plan');
  next.source.messages.splice(1,1);
  await expect(next.runCheck()).rejects.toThrow();
  expect(existsSync(next.proof)).toBeFalse();
});

test('while waiting, shutdown leaves the forum and repository alone',async()=>{
  using t=await setup();
  const snapshot=structuredClone(t.posts);
  const stop=new AbortController();
  t.beforeRead.set(t.task,()=>{setTimeout(()=>stop.abort(new Error('Shutdown')),50);});
  await expect(t.runCheck(bob,stop.signal)).rejects.toThrow('Shutdown');
  expect(t.posts).toEqual(snapshot);
  expect(existsSync(t.proof)).toBeFalse();
});

test('a completed report still requires an independent approval and a matching script',async()=>{
  using t=await setup();
  await t.approve();
  expect((await t.status(carol)).checkOnReport).toBeUndefined();
  expect((await t.status()).checkOnReport).toContain('--on-report');
  await t.publish();
  for (const actor of [alice,carol]) await expect(t.runCheck(actor)).rejects.toThrow('independent');
  writeFileSync(t.script,'process.exit(1);');
  await expect(t.runCheck()).rejects.toThrow('SHA-256');
  expect(existsSync(t.proof)).toBeFalse();
  const member=await t.status();
  expect(member.checkOnReport).toBeUndefined();
  expect(member.checkPlan).toContain('--version '+member.report!.combined);
});

test('a report without a combined checkout never triggers the host script', async()=>{
  using t=await setup();
  await t.approve();
  await t.run(publisher,'report','--post',t.post,'--from',owner,'--via',inboxBot);
  await expect(t.runCheck()).rejects.toThrow('combined commit');
  expect(existsSync(t.proof)).toBeFalse();
});

test('the checker reads current local bytes after a Discord outage and refuses a changed script',async()=>{
  using t=await setup();
  const outage=Promise.withResolvers<void>();
  t.beforeRead.set(t.task,()=>{
    t.beforeRead.delete(t.task);
    outage.resolve();
    throw Object.assign(new Error('Unavailable'),{status:503});
  });
  const pending=t.runCheck();
  await outage.promise;
  await t.approve();
  await t.publish();
  writeFileSync(t.script,'process.exit(0)');
  await expect(pending).rejects.toThrow('SHA-256');
  expect(existsSync(t.proof)).toBeFalse();
  expect(t.source.messages.at(-1)!.content).toContain('**Plan completed**');
},12000);

test('a deadline passing during the local check suppresses its late result', async()=>{
  using t=await setup(' for 5m');
  await t.approve();
  const report=await t.publish();
  const script=readFileSync(t.script,'utf8')+'\nawait Bun.sleep(300);';
  writeFileSync(t.script,script);
  const args=t.args.map(v=>v===t.hash?sha256Hex(script):v);
  const result=forumCommand(await t.open(bob),[...args,'--repo',t.second]);
  const end=Date.now()+5000;
  while (!existsSync(t.proof) && Date.now()<end) await Bun.sleep(10);
  expect(existsSync(t.proof)).toBeTrue();
  t.advance(300001);
  await expect(result).rejects.toThrow('time limit');
  expect(t.source.messages.at(-1)).toBe(report);
},10000);

test('a failing check returns a nonzero CLI exit even when recovering the published failure', async()=>{
  using t=await setup();
  await t.approve();
  await t.publish();
  const script=readFileSync(t.script,'utf8')+'\nprocess.exit(9);';
  writeFileSync(t.script,script);
  await using lab=forumLab(t);
  const host=machine(lab,join(t.dir,'retry'),bob,{source:t.seed});
  const args=t.args.map(v=>v===t.hash?sha256Hex(script):v);
  for(let i=0;i<2;i++){
    await using child=host.run([...args,'--repo',host.repo]);
    const {code,out}=await child.result;
    expect(code).toBe(1);
    expect(JSON.parse(out)).toMatchObject({status:'failed',exit:9,reviewer:bob});
  }
  expect(readFileSync(t.proof,'utf8').trim().split('\n')).toHaveLength(1);
  expect(lab.writes).toHaveLength(1);
  expect(t.source.messages.at(-1)!.content).toContain('**Plan check failed**');
},15000);

test('replacing the selected report with identical text cannot redirect an automatic check',async()=>{
  using t=await setup();
  await t.approve();
  const report=await t.publish();
  let reads=0;
  t.beforeRead.set(t.task,()=>{
    if (++reads!==2) return;
    expect(t.source.messages.pop()).toBe(report);
    t.send(t.post,publisher,report.content,{message_reference:report.message_reference});
  });
  await expect(t.runCheck()).rejects.toThrow('publisher report changed');
  expect(t.source.messages.at(-1)!.id).not.toBe(report.id);
  expect(existsSync(t.proof)).toBeFalse();
});
