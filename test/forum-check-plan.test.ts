import { expect, test } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Routes } from 'discord.js';
import { sha256Hex } from '../src/digest.js';
import { ForumAgent } from '../src/forum-agent.js';
import { forumCommand } from '../src/forum-cli.js';
import type { inspectJoin } from '../src/forum-join.js';
import { alice, bob, carol, forum, guild, inboxBot, other, owner, publisher } from './fixtures/forum.js';
import { proposal } from './fixtures/forum-idle.js';
import { phone } from './fixtures/forum-phone.js';
import { git, reviewFixture } from './fixtures/forum-review.js';

const settings={ bot:inboxBot,allowAnswers:true,forumQuestionOwners:{[publisher]:owner},forumPlanPublishers:[publisher] };
type Joined = Awaited<ReturnType<typeof inspectJoin>>;

async function fixture(siblings=false,crossed=false) {
  const d=reviewFixture();
  try {
    const rows=siblings ? [{text:'Left'},{text:'Right'}] : [{text:'Left'}];
    const published=await proposal(d,rows,' at '+d.base);
    const {post,receipt,tasks}=published;
    for (const [index,task] of tasks.entries()) {
      const [author,reviewer]=crossed && index ? [bob,alice] as const : [alice,bob] as const;
      await d.run(author,'claim',task);
      const {cwd}=await d.checkout(author,task);
      const patch=d.patch(cwd,index?'right':'left',index?'B':'A');
      const submitted=await d.run(author,'submit',task,reviewer,'--file',patch,...d.repo);
      await d.run(reviewer,'accept',task,submitted.revision,'Looks good','--repo',d.second);
    }
    const route=['--from',owner,'--via',inboxBot];
    await d.run(publisher,'report','--post',post,...route,'--base',d.base,...d.repo);
    const invite=['join','https://discord.com/channels/'+guild+'/'+post+'/'+receipt,...route,'--publisher',publisher];
    const inspect=async (actor=bob)=>await forumCommand(await d.open(actor),invite) as Joined;
    const {checkPlan,report}=await inspect();
    const messages=d.posts.get(post)!.messages;
    const file=join(d.dir,'test.ts');
    const proof=join(d.dir,'calls');
    const program=(source:string)=>{
      const script="import { appendFileSync } from 'node:fs';\nappendFileSync("+JSON.stringify(proof)+",Bun.argv[2]+'\\n');\n"+source;
      writeFileSync(file,script);
      const digest=sha256Hex(script);
      const args=checkPlan!.split(' ').slice(2).map(s=>s==='FILE'?file:s==='HASH'?digest:s);
      return {digest,args:[...args,'--repo',d.second]};
    };
    const check=async (args:string[],actor=bob)=>forumCommand(await d.open(actor),args);
    return {...d,...published,inspect,checkPlan,report:messages.at(-1)!,combined:report!.combined!,messages,
      file,proof,program,check,invite,[Symbol.dispose]:d.cleanup};
  } catch (error) { d.cleanup();throw error; }
}

test('an independent reviewer checks both patches together on a second clone and the phone follows the receipt',async()=>{
  using t=await fixture(true);
  await using ui=phone(t,settings);
  const open=async()=>ui.interact((await ui.interact('plans')).press('Plan 1'));
  const before=await open();
  expect(before.content).toContain('tests not run');
  expect(before.press('Discuss results')).toBeDefined();
  const panel=await ui.interact(before.press('Join plan'));
  expect(panel.content).toContain('checkPlan');
  expect(panel.content).toContain('diswarm agent '+t.invite.join(' '));
  expect(panel.content.length).toBeLessThanOrEqual(2000);
  const {args,digest}=t.program(`
    import assert from 'node:assert/strict';
    const [, ,cwd,commit]=Bun.argv;
    assert.equal(await Bun.file(cwd+'/left').text()+await Bun.file(cwd+'/right').text(),'AB');
    assert.equal(commit,'${t.combined}');
    assert.equal(process.env.DISWARM_AGENT_TOKEN_FILE,undefined);
    assert.equal(process.env.PRIVATE_CHECK_SECRET,undefined);
    console.log('Never upload test logs');
  `);
  const otherPost=t.create('Other','Unrelated',other);
  t.reads.clear();
  const api=t.api(bob); const send=api.post;
  let writes=0;
  api.post=async(path,opts)=>{
    expect(path).toBe(Routes.channelMessages(t.post));
    writes++;
    await send(path,opts);
    throw new Error('Lost receipt');
  };
  const agent=await ForumAgent.connect(api,forum,t.now);
  const result=await forumCommand(agent,args);
  const reply=t.messages.at(-1)!;
  expect(result).toMatchObject({reviewer:bob,combined:t.combined,report:t.report.id,message:reply.id,status:'passed',exit:0,sha256:digest});
  expect(reply.content).toContain(t.combined);
  expect(reply.content).not.toContain('Never upload');
  expect(reply.content).not.toContain(t.dir);
  expect(reply.message_reference?.message_id).toBe(t.report.id);
  expect(writes).toEqual(1);
  expect(await t.check(args)).toEqual(result);
  expect(t.reads.has(otherPost)).toBeFalse();
  const [cwd,end]=readFileSync(t.proof,'utf8').split('\n');
  expect(end).toBe('');
  expect(existsSync(cwd!)).toBeFalse();
  expect(git(t.second,'status','--porcelain').length).toBe(0);
  expect(git(t.seed,'rev-parse','HEAD').toString().trim()).toBe(t.base);
  const card=await open();
  expect(card.content).toContain('Checks passed');
  expect(card.content).toContain('/'+t.post+'/'+reply.id);
  expect(card.content).not.toContain('tests not run');
  expect((await ui.interact('plans')).content).toContain('Checks passed');
});

test('a failing check stays visible after restart and a different script cannot replace its result',async()=>{
  using t=await fixture();
  const {args}=t.program("console.error('local only');process.exit(7);");
  const result=await t.check(args);
  expect(result).toMatchObject({status:'failed',exit:7});
  expect(t.messages.at(-1)!.content).not.toContain('local only');
  expect(await t.check(args)).toEqual(result);
  const next=t.program('process.exit(0);');
  await expect(t.check(next.args)).rejects.toThrow('existing reviewer receipt');
  await using ui=phone(t,{...settings,channelId:t.post});
  expect((await ui.interact('plan')).content).toContain('Checks failed');
  expect((await ui.interact('plans')).content).toContain('Checks failed');
  expect(readFileSync(t.proof,'utf8').trim().split('\n')).toHaveLength(1);
});

test('authors, strangers, mismatched scripts, wrong commits and invalid reports cannot start a check',async()=>{
  using t=await fixture();
  const {args}=t.program('');
  for (const actor of [alice,carol]) {
    expect((await t.inspect(actor)).checkPlan).toBeUndefined();
    await expect(t.check(args,actor)).rejects.toThrow('independent');
  }
  const change=(key:string)=>args.map((s,i)=>args[i-1]===key?'f'.repeat(40):s);
  for (const key of ['--version','--base']) await expect(t.check(change(key))).rejects.toThrow();
  await expect(t.check([...args,'--check','other'])).rejects.toThrow('only once');
  writeFileSync(t.file,'process.exit(3)');
  await expect(t.check(args)).rejects.toThrow('SHA-256');
  t.report.edited_timestamp='later';
  await expect(t.check(args)).rejects.toThrow();
  expect(existsSync(t.proof)).toBeFalse();
  expect(t.messages.at(-1)).toBe(t.report);
});

test('an edited, forged, duplicated or misdirected result cannot keep a green badge',async()=>{
  using t=await fixture();
  const {args}=t.program('process.exit(0)');
  await t.check(args);
  const reply=t.messages.pop()!;
  const ref={message_reference:reply.message_reference};
  t.send(t.post,alice,reply.content,ref);
  t.send(t.post,carol,reply.content,ref);
  t.send(t.post,bob,reply.content,{...ref,webhook_id:other});
  t.send(t.post,bob,reply.content,{message_reference:{message_id:t.report.id,channel_id:t.task}});
  expect((await t.inspect()).report?.checks).toBeUndefined();
  const fresh=t.send(t.post,bob,reply.content.replace(/exit 0/,'exit 1'),ref);
  expect((await t.inspect()).report?.checks).toEqual([{reviewer:bob,status:'unverified'}]);
  fresh.content=reply.content;
  fresh.edited_timestamp='later';
  await using ui=phone(t,{...settings,channelId:t.post});
  expect((await ui.interact('plan')).content).toContain('Check receipt unavailable');
  await expect(t.check(args)).rejects.toThrow('existing reviewer receipt');
  delete fresh.edited_timestamp;
  t.send(t.post,bob,reply.content,ref);
  expect((await ui.interact('plans')).content).not.toContain('Checks passed');
  expect((await t.inspect()).report?.checks).toEqual([{reviewer:bob,status:'unverified'}]);
});

test('an unavailable or modified patch prevents the check before the local script runs',async()=>{
  using t=await fixture();
  const {args}=t.program('');
  const file=[...t.files.keys()][0]!;
  t.files.set(file,Buffer.from('different'));
  await expect(t.check(args)).rejects.toThrow();
  expect(existsSync(t.proof)).toBeFalse();
  expect(t.messages.at(-1)).toBe(t.report);
});

test('a local script cannot rewrite the reviewed files and publish a passing check',async()=>{
  using t=await fixture();
  const {args}=t.program("await Bun.write(Bun.argv[2]+'/left','forged');");
  await expect(t.check(args)).rejects.toThrow();
  expect(existsSync(readFileSync(t.proof,'utf8').trim())).toBeFalse();
  expect(t.messages.at(-1)).toBe(t.report);
});

test.each(['stop','withdraw'])('a check interrupted by %s leaves no result and cleans the checkout',async fault=>{
  using t=await fixture();
  const {args}=t.program('await Bun.sleep('+(fault==='stop'?'20000':'350')+');');
  const stop=new AbortController();
  const result=forumCommand(await t.open(bob),args,undefined,stop.signal);
  const end=Date.now()+5000;
  while (!existsSync(t.proof) && Date.now()<end) await Bun.sleep(10);
  expect(existsSync(t.proof)).toBeTrue();
  if (fault==='stop') stop.abort(new Error('Stopped by operator'));
  else t.report.edited_timestamp='changed';
  await expect(result).rejects.toThrow();
  expect(existsSync(readFileSync(t.proof,'utf8').trim())).toBeFalse();
  expect(t.messages.at(-1)).toBe(t.report);
},10000);

test('cross-reviewing each other’s changes makes neither author an independent integration checker',async()=>{
  using t=await fixture(true,true);
  expect(t.checkPlan).toBeUndefined();
  expect((await t.inspect(alice)).checkPlan).toBeUndefined();
  t.send(t.post,bob,'**Plan check passed**',{message_reference:{message_id:t.report.id}});
  expect((await t.inspect()).report?.checks).toBeUndefined();
});

test('a prior comment on the report prevents running a script that could not post its result',async()=>{
  using t=await fixture();
  const {args}=t.program('');
  t.send(t.post,bob,'Needs a second look',{message_reference:{message_id:t.report.id}});
  await expect(t.check(args)).rejects.toThrow('already replied');
  expect(existsSync(t.proof)).toBeFalse();
});

test('a plan conversation follows the verified outcome and suppresses stale advice after the receipt changes',async()=>{
  using t=await fixture();
  await t.check(t.program('process.exit(3)').args);
  const receipt=t.messages.at(-1)!;
  t.send(t.post,owner,'<@'+alice+'> Did integration pass?');
  const args=(await t.inspect(alice)).planChat!.split(' ').slice(2).map(x=>x==='HARNESS'?'codex':x==='300'?'0':x);
  const answer=forumCommand(await t.open(alice),args,async(_,prompt)=>{
    expect(prompt).toContain('"checks":{"status":"Checks failed","count":1}');
    receipt.edited_timestamp='later';
    return 'Old result';
  });
  await expect(answer).rejects.toThrow('changed');
  expect(t.messages.at(-1)?.author.id).toBe(owner);
});
