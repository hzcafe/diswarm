import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {join} from 'node:path';
import {forumCommand} from '../../src/forum-cli.js';
import type {Harness} from '../../src/forum-native.js';
import {temporaryDirectory} from '../../src/temporary-directory.js';
import {alice,bob,carol,inboxBot,other,owner,publisher} from '../../test/fixtures/forum.js';
import {phone} from '../../test/fixtures/forum-phone.js';
import {git,reviewFixture} from '../../test/fixtures/forum-review.js';
import {joinProcess,receiptGoal} from './forum-process.js';

type Fixture = ReturnType<typeof reviewFixture>;
type Trial = Awaited<ReturnType<typeof publish>>;

async function publish(d:Fixture) {
  const first = randomBytes(6).toString('hex'); const second = randomBytes(6).toString('hex');
  const title = '!plan <@'+publisher+'> in sample with pin workers '+alice+' '+carol+' reviewers '+bob;
  const rows = [
    {key:'start',for:alice,text:receiptGoal(first)},
    {key:'extend',for:carol,needs:['start'],text:'Keep the first line of receipt.txt unchanged. Append exactly '+second+' on line two followed by a single LF.'}
  ];
  const post = d.create('Plan project',title+'\n'+JSON.stringify(rows));
  await using ui = phone(d,{bot:inboxBot,channelId:post,allowAnswers:true,forumQuestionOwners:{[publisher]:owner},forumPlanPublishers:[publisher]});
  const preview = await ui.interact('plan');
  assert(preview.content.includes('pin one Git commit'));
  await ui.interact(preview.press('Confirm publication'));
  const scope = ['--from',owner,'--via',inboxBot,'--post',post,'--project','sample','--base',d.base];
  const scan = async ()=> await forumCommand(await d.open(publisher),['serve','publish',...scope,...d.repo,'--once']) as
    {events:Array<{action:string;plan:string;release:string}>};
  const event = (await scan()).events[0];
  assert(event?.action==='published');
  const {plan,release} = event;
  const home = await ui.interact('plan');
  assert(home.content.includes(d.base));
  const card = await ui.interact(home.press('Join plan'));
  const command = card.content.split('\n').find(line=>line.startsWith('diswarm agent join '));
  assert(command);
  const snapshot = await d.run(publisher,'plan',plan);
  assert.equal(snapshot.projectBase,d.base);
  const tasks = snapshot.tasks.map(t=>t.id);
  assert.equal(tasks.length,2);
  return {post,plan,release,scan,tasks,inspect:command.split(' ').slice(2),expected:first+'\n'+second+'\n'};
}

function processes(d:Fixture,trial:Trial) {
  let count = 0;
  const call = async (actor:string,task:string,command:string[],writes=0)=>{
    await using home = await temporaryDirectory(join(d.dir,'host-'));
    const repo = join(home.path,'repo');
    git(home.path,'clone','--quiet','--no-local','--',d.seed,repo);
    git(repo,'remote','remove','origin');
    assert.equal(git(repo,'rev-parse','HEAD').toString().trim(),d.base);
    assert.equal(git(repo,'remote').length,0);
    assert.equal(await Bun.file(join(repo,'receipt.txt')).text(),'pending\n');
    const args = command[0]==='serve' ? [...command,'--repo',repo,'--retry-format'] : command;
    const related = [trial.post,trial.plan,...trial.tasks.filter(id=>id!==task)];
    count++;
    return await joinProcess({...d,dir:home.path},task,related,{actor,args,writes});
  };
  return {call,count:()=>count};
}

async function check(d:Fixture,author:Harness,reviewer:Harness) {
  const neighbor = d.create('Private task','Unrelated',other);
  const trial = await publish(d);
  const {call,count} = processes(d,trial);
  const [one,two] = trial.tasks;
  assert(one && two);
  async function role(actor:string,task:string,harness:Harness) {
    const info = await call(actor,task,trial.inspect);
    assert(info.readOnly && info.project==='sample' && info.base===d.base);
    assert.equal(info.commands.length,1);
    const [cmd] = info.commands as string[];
    assert(cmd && cmd.includes('--project sample --base '+d.base));
    return cmd.replace('HARNESS',harness).replace('FILE','receipt.txt').split(' ').slice(2);
  }
  const work = await role(alice,one,author);
  const review = await role(bob,one,reviewer);
  assert.deepEqual((await call(carol,two,work)).events,[]);
  assert.equal((await call(alice,one,work,2)).events[0].count,1);
  assert.deepEqual((await call(carol,two,work)).events,[]);
  assert.equal((await call(bob,one,review,1)).events[0].count,1);
  const parent = await d.run(publisher,'show',one);
  assert(parent.approved?.base===d.base && parent.approved.reviewer===bob && parent.holder===alice);
  const next = await role(carol,two,author);
  assert.equal((await call(carol,two,next,2)).events[0].count,1);
  const exhausted = await call(bob,two,review);
  assert.deepEqual([exhausted.events[0].used,exhausted.events[0].count],[1,0]);
  const resume = review.with(review.indexOf('--limit')+1,'2');
  assert.equal((await call(bob,two,resume,1)).events[0].used,2);
  const child = await d.run(publisher,'show',two);
  assert(child.holder===carol && child.commit===d.base && child.approved?.reviewer===bob && child.approved.base!==d.base);
  assert.equal((await trial.scan()).events[0]?.action,'reported');
  const report = d.posts.get(trial.post)!.messages.at(-1)!.content;
  const combined = /Combined commit `([a-f0-9]+)`/.exec(report)?.[1];
  assert(combined);
  const before = JSON.stringify([...d.posts]);
  for (const [actor,cmd] of [[carol,next],[bob,resume]] as const) assert((await call(actor,two,cmd)).closed);
  git(d.second,'remote','remove','origin');
  const result = await forumCommand(await d.open(bob),['checkout','--plan',trial.plan,'--after',trial.release,'--from',publisher,
    '--project','sample','--base',d.base,'--repo',d.second,'--version',combined,'--output',d.output]) as {cwd:string;patches:Array<{sha256:string}>};
  const hashes = [parent.approved.hash,child.approved.hash];
  assert.deepEqual(result.patches.map(p=>p.sha256),hashes);
  assert.equal(await Bun.file(join(result.cwd,'receipt.txt')).text(),trial.expected);
  assert.equal(git(result.cwd,'rev-parse','HEAD').toString().trim(),combined);
  assert.equal(git(result.cwd,'status','--porcelain').length,0);
  assert.equal(JSON.stringify([...d.posts]),before);
  assert(!d.reads.has(neighbor));
  return {author,reviewer,processes:count(),freshClones:count(),workers:2,reviewed:2,projectBase:d.base,dependentBase:child.approved.base,
    hashes,combined,clean:true,matched:true,earlyClaims:0,replayWrites:0,unrelatedReads:0};
}

for (const [author,reviewer] of [['codex','claude'],['claude','codex']] as const) {
  const d=reviewFixture();
  try {console.log(JSON.stringify({discord:'simulated',phone:'scripted',...await check(d,author,reviewer)}));}
  finally {d.cleanup();}
}
