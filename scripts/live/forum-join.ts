import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { sha256Hex } from '../../src/digest.js';
import type { assemble } from '../../src/forum-assembly.js';
import { forumCommand } from '../../src/forum-cli.js';
import { nativeReply, type Harness, type Respond } from '../../src/forum-native.js';
import { alice, bob, carol, inboxBot, other, owner, publisher, type Result } from '../../test/fixtures/forum.js';
import { phone } from '../../test/fixtures/forum-phone.js';
import { git, reviewFixture } from '../../test/fixtures/forum-review.js';
import { joinProcess, receiptGoal } from './forum-process.js';

type Fixture = ReturnType<typeof reviewFixture>;
const replace = process.argv.includes('--replacement');
const pause = process.argv.includes('--pause');
const team = pause || replace || process.argv.includes('--team');
const backup = '100000000000000052';
const reviewers = replace ? [bob,backup] : [bob];
const manage = (team && !pause) || process.argv.includes('--management');
const expand = team || process.argv.includes('--follow-ups');
const settings = { bot:inboxBot, allowAnswers:true, forumQuestionOwners:{ [publisher]:owner }, forumPlanPublishers:[publisher] };

function commandArgs(command:string) {
  assert(command.startsWith('diswarm agent '));
  return command.split(' ').slice(2);
}

function options() {
  const line = ' with usage';
  if (team) return line+' and follow-ups and controls'+(pause?' and pause':'')+' workers <@'+alice+'> '+carol+' reviewers '+reviewers.map(id=>'<@'+id+'>').join(' ');
  if (manage) return line+' and controls';
  return expand ? line+' and follow-ups' : line;
}

async function start(d:Fixture, word:string) {
  const post = d.create('Plan test','!plan <@'+publisher+'> at '+d.base+options()+'\n'+JSON.stringify([{text:receiptGoal(word)}]));
  const scope = ['--from',owner,'--via',inboxBot,'--post',post];
  await using ui = phone(d,{ ...settings,channelId:post });
  await ui.interact((await ui.interact('plan')).press('Confirm publication'));
  const { plan,release } = await forumCommand(await d.open(publisher),['publish',...scope]) as {plan:string;release:string};
  const panel = await ui.interact('plan');
  const card = await ui.interact(panel.press('Join plan'));
  const command = card.content.split('\n').find(line=>line.startsWith('diswarm agent join '));
  assert(command && !command.includes(word));
  const task = [...d.posts.values()].find(p=>p.thread.name.startsWith('One code task'))?.thread.id;
  assert(task);
  return { plan, release, post, task, scope, inspect:commandArgs(command) };
}

type Launch = Awaited<ReturnType<typeof start>>;

async function add(d:Fixture, context:Launch) {
  const { post,plan,task,scope,release } = context;
  await using ui = phone(d,{ ...settings,channelId:post });
  const card = await ui.interact('plan');
  assert(card.content.includes('Awaiting review'));
  const modal = await ui.interact(card.press('Add task'));
  assert(modal.modal);
  const word = randomBytes(6).toString('hex');
  const fields = { brief:receiptGoal(word), kind:'code',assignee:alice,needs:'1' };
  const preview = await ui.interact(modal.modal,owner,true,{fields});
  assert(preview.content.includes(word) && preview.content.includes(task));
  const token = preview.press('Confirm task');
  assert((await ui.interact(token)).content.includes('Task requested'));
  const publish = ['serve','publish',...scope,'--base',d.base,...d.repo,'--once'];
  const scan = async () => await forumCommand(await d.open(publisher),publish) as {events:Array<{action:string;task:string}>;unavailable:string[]};
  const status = await scan();
  const added = status.events[0];
  assert(added?.task && added.action==='added' && !status.unavailable.length);
  const saved = JSON.stringify([...d.posts]);
  await ui.interact(token);
  assert.deepEqual((await scan()).events,[]);
  assert.equal(JSON.stringify([...d.posts]),saved);
  const check = await d.run(alice,'plan',plan);
  assert.equal(check.release,release);
  assert.deepEqual(check.tasks[1]?.waitingFor,[task]);
  assert.equal(check.tasks[1].assignee,alice);
  return { id:added.task,word };
}

async function reassign(ui:ReturnType<typeof phone>) {
  const menu = await ui.interact((await ui.interact('plan')).press('Manage 1'));
  assert(menu.content.includes('<@'+carol+'>'));
  const form = await ui.interact(menu.press('Assign'));
  assert(form.modal);
  const preview = await ui.interact(form.modal,owner,true,alice);
  assert(preview.content.includes('Ends the current claim'));
  const token = preview.press('Confirm change');
  const result = await ui.interact(token);
  assert(result.content.includes('View receipt'));
  assert.equal((await ui.interact(token)).content,result.content);
}

async function handoff(d:Fixture, context:Launch, harness:Harness) {
  const {plan,post,task} = context;
  await using ui = phone(d,{...settings,channelId:post});
  const args = ['work',harness,'--ready','--from',publisher,'--plan',plan,'--base',d.base,'--path','receipt.txt',
    '--reviewer',bob,'--request','initial','--limit','1',...d.repo];
  let click:Promise<void> | undefined;
  let ended:string | undefined;
  const run:Respond = async (model,text,signal,images)=>{
    assert(signal && !click);
    const turn = nativeReply(model,text,signal,images);
    click = reassign(ui);
    try {
      const result = await turn;
      ended = 'returned';
      return result;
    } catch (error) {
      if (signal.aborted) ended = 'aborted';
      throw error;
    }
  };
  await assert.rejects(forumCommand(await d.open(carol),args,run));
  await click;
  assert(ended);
  const view = await d.run(alice,'show',task);
  assert.equal(view.state,'ready');
  assert.equal(view.assignee,alice);
  const posts = d.posts.get(task)!.messages;
  assert.equal(posts.filter(m=>m.author.id===carol).length,1);
  assert.equal(posts.filter(m=>m.content.startsWith('!plan-control ')).length,1);
  const before = JSON.stringify(posts);
  const replay = await forumCommand(await d.open(carol),args,async()=>{ throw new Error('Unexpected pickup'); }) as {used:number};
  assert.equal(replay.used,1);
  assert.equal(JSON.stringify(posts),before);
  return {replaced:harness,ended,priorRequests:replay.used,lateWrites:0,receipts:1};
}

function twice(args:string[]) {
  const index = args.indexOf('--limit');
  assert(index>=0 && args[index+1]==='1');
  return args.with(index+1,'2');
}

async function verifyTeam(d:Fixture,{task,inspect,plan}:Launch) {
  if (!team) return undefined;
  const expected = {workers:[alice,carol],reviewers};
  assert.deepEqual((await d.run(alice,'plan',plan)).team,expected);
  d.send(task,other,'!claim');
  d.send(task,other,'!done Unapproved');
  assert.equal((await d.run(alice,'show',task)).state,'ready');
  const saved = JSON.stringify([...d.posts]);
  await assert.rejects(forumCommand(await d.open(other),inspect),/outside the confirmed team/);
  await assert.rejects(d.run(bob,'claim',task));
  assert.equal(JSON.stringify([...d.posts]),saved);
  return {workers:2,reviewers:reviewers.length,unlistedJoinDenied:true,humanClaimIgnored:true,reviewerClaimDenied:true};
}

async function transfer(d:Fixture, proposal:string, task:string, number:number) {
  const { review } = await d.run(bob,'show',task);
  assert(review && review.reviewer===bob);
  await using ui = phone(d,{...settings,channelId:proposal});
  const menu = await ui.interact((await ui.interact('plan')).press('Manage '+number));
  const pick = await ui.interact(menu.press('Change reviewer'));
  assert(pick.content.includes('<@'+backup+'>'));
  const preview = await ui.interact(pick.press('Reviewer 1'));
  assert(preview.content.includes(review.hash));
  const token = preview.press('Confirm change');
  const send = ui.rest.post;
  ui.rest.post = async (...args)=>{ await send(...args); throw new Error('Lost confirmation'); };
  const receipt = await ui.interact(token);
  assert(receipt.content.includes('View receipt'));
  assert.equal((await ui.interact(token)).content,receipt.content);
  const fresh = await d.run(backup,'show',task);
  assert.deepEqual(fresh.review,{...review,reviewer:backup,originalReviewer:bob});
  assert.equal(fresh.messages.filter(m=>m.text.includes('!reviewer ')).length,1);
  assert.equal(fresh.messages.filter(m=>m.files.length).length,1);
  return review;
}

function roleCommand(info:{commands:string[]},role:'work'|'review') {
  assert.equal(info.commands.length,team ? 1 : 2);
  const command = info.commands.find(cmd=>cmd.startsWith('diswarm agent serve '+role+' '));
  assert(command);
  if (team) assert(command.endsWith(role==='work' ? '--reviewer '+bob : '--by '+alice+' --by '+carol));
  return command;
}

async function fromInbox(ui:ReturnType<typeof phone>, post:string) {
  const list = await ui.interact((await ui.interact('open')).press('Forum plans'));
  assert(list.buttons.some(b=>b.label==='Post 1' && b.url?.endsWith('/'+post+'/'+post)));
  const panel = await ui.interact(list.press('Plan 1'));
  assert(panel.content.includes('**Forum plan**'));
  return panel;
}

async function changePickup(d:Fixture, post:string, action:'Pause'|'Resume') {
  await using ui = phone(d,settings);
  const preview = await ui.interact((await fromInbox(ui,post)).press(action+' pickup'));
  const confirm = preview.press('Confirm '+action.toLowerCase());
  const card = await ui.interact(confirm);
  assert(card.content.includes(action==='Pause'?'Pickup paused':'Ready for pickup'));
  const snapshot = JSON.stringify([...d.posts]);
  await ui.interact(confirm);
  assert.equal(JSON.stringify([...d.posts]),snapshot);
}

async function checkQueue(d:Fixture,{plan,post}:Launch,joined:unknown,states:string[]) {
  const prior = JSON.stringify([...d.posts]);
  const {queue} = await d.run(publisher,'plan',plan);
  assert.deepEqual(joined,JSON.parse(JSON.stringify(queue)));
  assert.deepEqual(queue.items.map(i=>i.state).toSorted(),states.toSorted());
  await using ui = phone(d,settings);
  const card = await ui.interact((await fromInbox(ui,post)).press('Work queue'));
  assert(card.press('All '+queue.counts.all));
  for (const item of queue.items) {
    assert(card.buttons.some(b=>b.label==='Open '+item.number && b.url?.includes('/'+item.post+'/')));
    assert(item.since && card.content.includes('<t:'+Math.floor(item.since/1000)+':R>'));
  }
  assert.equal(JSON.stringify([...d.posts]),prior);
}

async function reviewNotice(d:Fixture, command:string, post:string, related:string[]) {
  const path = join(d.dir,'reviewer.sqlite');
  const args = commandArgs(command).map(arg=>arg==='PATH'?path:arg);
  const run = (input:string[])=>joinProcess(d,post,related,{actor:bob,args:input,writes:0});
  const page:Result<'activity'> = await run(args);
  assert(page.receipt && !page.more && !page.unavailable.length);
  assert.deepEqual(await run(args),page);
  const review = page.items.find(i=>i.post===post && i.reason==='task')?.task?.review;
  assert(review && review.reviewer===bob);
  const ack = ['ack',page.receipt,'--state',path];
  return async (approved:{message:string;hash:string})=>{
    assert.equal(review.message,approved.message);
    assert.equal(review.hash,approved.hash);
    const receipt = await run(ack);
    assert(receipt.acknowledged);
    assert.deepEqual(await run(ack),receipt);
  };
}

async function discuss(d:Fixture, context:Launch, extra:string, command:string) {
  const { plan, post, task } = context;
  const args = commandArgs(command.replace('--wait-seconds 300','--wait-seconds 0'));
  const listen = (writes:number) => joinProcess(d,post,[plan,task,extra],{actor:alice,args,writes});
  const ask = async (phase:'paused'|'ready', parent?:string) => {
    const text = parent ? 'And now? Use the latest plan status.' : '<@'+alice+'> What phase is this plan in?';
    const question = d.send(post,owner,text+' Reply only with the current value of progress.phase.',
      parent ? {message_reference:{message_id:parent}} : {});
    const before = await d.run(publisher,'plan',plan);
    const result = await listen(1);
    const answer = d.posts.get(post)!.messages.at(-1)!;
    assert.deepEqual(result.receipts,[{post,input:question.id,reply:answer.id}]);
    assert.equal(answer.message_reference?.message_id,question.id);
    assert.equal(answer.author.id,alice);
    assert.equal(answer.content.toLowerCase().match(/\b(paused|ready)\b/g)?.join(),phase);
    assert.deepEqual(await d.run(publisher,'plan',plan),before);
    return answer.id;
  };
  d.send(post,other,'<@'+alice+'> Is this ready?');
  const reply = await ask('paused');
  assert.deepEqual((await listen(0)).receipts,[]);
  await changePickup(d,post,'Resume');
  await ask('ready',reply);
  return {phases:['paused','ready'],replies:2,replayWrites:0,untrustedReplies:0};
}

async function checkCombined(d:Fixture, context:Launch, added:{id:string;word:string}, combined:string) {
  const {task,post,plan,inspect} = context;
  const report = d.posts.get(post)!.messages.at(-1)!;
  const reviewer = await joinProcess(d,task,[plan,post,added.id],{actor:bob,args:inspect,writes:0});
  assert.equal(reviewer.report.combined,combined);
  const file = join(d.dir,'integration.ts');
  const script = String.raw`import assert from 'node:assert/strict';
    assert.equal(process.env.DISWARM_AGENT_TOKEN_FILE,undefined);
    assert.equal(Bun.argv[3],'${combined}');
    assert.equal(await Bun.file(Bun.argv[2]+'/receipt.txt').text(),'${added.word}\n');
    console.log('local only');`;
  await Bun.write(file,script);
  const sha256 = sha256Hex(script);
  const args = [...commandArgs(reviewer.checkPlan.replace('FILE',file).replace('HASH',sha256)),'--repo',d.second];
  const run = (writes:number)=>joinProcess(d,post,[plan,task,added.id],{actor:bob,args,writes});
  const result = await run(1);
  const reply = d.posts.get(post)!.messages.at(-1)!;
  assert.deepEqual(result,{reviewer:bob,message:reply.id,post,report:report.id,combined,sha256,status:'passed',exit:0});
  assert.equal(reply.message_reference?.message_id,report.id);
  assert(reply.content.includes(sha256) && !reply.content.includes('local only'));
  assert.deepEqual(await run(0),result);
  await using ui = phone(d,settings);
  const panel = await fromInbox(ui,post);
  assert(panel.content.includes('Checks passed') && panel.content.includes('/'+post+'/'+reply.id));
  return {status:result.status,sha256,combined,reviewer:bob,matchedPhone:true,writes:1,replayWrites:0};
}

async function trial(d:Fixture, author:Harness, reviewer:Harness) {
  const neighbor = d.create('Plan private','Secret',other);
  const word = randomBytes(6).toString('hex');
  const context = await start(d,word);
  const { plan, release, post, task, scope, inspect } = context;
  const membership = await verifyTeam(d,context);
  const interrupted = manage ? await handoff(d,context,reviewer) : undefined;
  const related = [post,plan];
  const run = (actor:string, args:string[], writes=0) => joinProcess(d,task,related,{ actor,args,writes });
  const first = await run(alice,inspect);
  assert(first.readOnly && first.bot === alice && first.release === release);
  if (pause) await checkQueue(d,context,first.queue,['ready']);
  const edit = [...commandArgs(roleCommand(first,'work').replace('HARNESS',author).replace('FILE','receipt.txt').replace('REVIEWER_ID',bob)),...d.repo,'--retry-format'];
  assert.equal((await run(alice,edit,2)).events[0].count,1);
  const added = expand ? await add(d,context) : undefined;
  if (added) related.push(added.id);
  if (pause) await changePickup(d,post,'Pause');
  const second = await run(bob,inspect);
  if (pause) await checkQueue(d,context,second.queue,['review','prerequisite']);
  if (added) assert.deepEqual(second.tasks[1].waitingFor,[task]);
  assert(second.readOnly && second.bot===bob && second.tasks[0].reviewer===bob);
  const notice = pause && await reviewNotice(d,second.activity,task,related);
  const review = [...commandArgs(roleCommand(second,'review').replace('HARNESS',reviewer).replace('AUTHOR_ID',alice)),'--repo',d.second,'--retry-format'];
  const selected = replace ? backup : bob;
  const original = replace ? await transfer(d,post,task,1) : undefined;
  if (original) {
    assert.deepEqual((await run(bob,review)).events,[]);
    const joined = await run(backup,inspect);
    assert.equal(joined.tasks[0].reviewer,backup);
    assert.deepEqual(joined.commands,second.commands);
  }
  assert.equal((await run(selected,review,1)).events[0].count,1);
  const { approved } = await d.run(publisher,'show',task);
  assert(approved?.reviewer===selected);
  if (notice) await notice(approved);
  if (original) assert(approved.message===original.message && approved.hash===original.hash);
  const hashes = [approved.hash];
  let planChat;
  if (added) {
    const more = (actor:string,args:string[],writes=0)=>joinProcess(d,added.id,[post,plan,task],{actor,args,writes});
    for (const [id,args] of [[alice,edit],[selected,review]] as const)
      {assert.equal((await more(id,args)).events[0].action,'limit');}
    if (pause) {
      const snapshot = JSON.stringify([...d.posts]);
      const held = await more(alice,inspect);
      assert.equal(held.progress.phase,'paused');
      await checkQueue(d,context,held.queue,['paused']);
      assert.deepEqual(held.commands,[]);
      assert.deepEqual((await more(alice,twice(edit))).events,[]);
      assert.equal(JSON.stringify([...d.posts]),snapshot);
      planChat = await discuss(d,context,added.id,first.planChat.replace('HARNESS',author));
    }
    assert.equal((await more(alice,twice(edit),2)).events[0].count,1);
    const pending = replace ? await transfer(d,post,added.id,2) : undefined;
    const followUp = pause && await reviewNotice(d,second.activity,added.id,[post,plan,task]);
    if (pending) assert.deepEqual((await more(bob,review)).events,[]);
    assert.equal((await more(selected,twice(review),1)).events[0].count,1);
    const later = await d.run(publisher,'show',added.id);
    assert(later.approved?.reviewer===selected && later.approved.hash!==approved.hash);
    if (followUp) await followUp(later.approved);
    if (pending) assert(later.approved.message===pending.message && later.approved.hash===pending.hash);
    hashes.push(later.approved.hash);
  }
  const { workers } = await d.run(publisher,'plan',plan);
  assert.equal(workers.totals.missing,0);
  assert(workers.totals.tokens && workers.totals.tokens>0);
  await forumCommand(await d.open(publisher),['report',...scope,'--base',d.base,...d.repo]);
  const report = d.posts.get(post)!.messages.at(-1)!.content;
  const combined = /Combined commit `([a-f0-9]+)`/.exec(report)?.[1];
  assert(combined);
  const integration = pause && added ? await checkCombined(d,context,added,combined) : undefined;
  const saved = JSON.stringify([...d.posts]);
  const finished = await run(alice,inspect);
  assert.deepEqual(finished.commands,[]);
  if (pause) await checkQueue(d,context,finished.queue,[]);
  for (const [id,cmd] of [[alice,edit],[selected,review]] as const) assert((await run(id,cmd)).closed);
  const result = await forumCommand(await d.open(bob),['checkout','--plan',plan,'--after',release,'--from',publisher,
    '--base',d.base,'--repo',d.second,'--version',combined,'--output',d.output]) as Awaited<ReturnType<typeof assemble>>;
  assert.deepEqual(result.patches.map(p=>p.sha256),hashes);
  assert.equal(await Bun.file(join(result.cwd,'receipt.txt')).text(),(added?.word ?? word)+'\n');
  assert.equal(git(result.cwd,'rev-parse','HEAD').toString().trim(),combined);
  assert.equal(git(result.cwd,'status','--porcelain').length,0);
  assert.equal(JSON.stringify([...d.posts]),saved);
  assert(!d.reads.has(neighbor));
  return { author,reviewer,membership,interrupted,planChat,integration,processes:pause ? 27 : replace ? 14 : added ? 11 : 7,
    ...pause && {activity:{notices:2,replayedPages:2,replayedAcks:2,matchedPatches:2,writes:0}},
    ...replace && {transfers:2,lostResponses:2,priorReviewerWrites:0,matchingSubmissions:true},
    ...added && {hashes,retainedLimits:true,waitedForReview:true},...pause && {entry:'Forum plans',queueSnapshots:4,queueWrites:0,reviewWhilePaused:true,pausedWorkerWrites:0,resumed:true},readOnlyInspections:pause ? 5 : replace ? 4 : 3,patch:approved.hash,combined,tokens:workers.totals.tokens,
    clean:true, matched:true, replayWrites:0, unrelatedReads:0 };
}

const trials = [];
for (const [author,reviewer] of [['codex','claude'],['claude','codex']] as const) {
  const d = reviewFixture();
  try { trials.push(await trial(d,author,reviewer)); }
  finally { d.cleanup(); }
}
console.log(JSON.stringify({ discord:'simulated',phone:'scripted',trials }));
