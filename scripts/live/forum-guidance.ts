import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import type { assemble } from '../../src/forum-assembly.js';
import { forumCommand } from '../../src/forum-cli.js';
import { nativeReply, type Harness, type Respond } from '../../src/forum-native.js';
import { planRequest } from '../../src/forum-proposal.js';
import { alice, bob, inboxBot, other, owner, publisher } from '../../test/fixtures/forum.js';
import { phone } from '../../test/fixtures/forum-phone.js';
import { git, reviewFixture } from '../../test/fixtures/forum-review.js';

const usage = process.argv.includes('--usage');
type Fixture = ReturnType<typeof reviewFixture>;
const settings = { bot:inboxBot, allowAnswers:true, forumQuestionOwners:{ [publisher]:owner }, forumPlanPublishers:[publisher] };

async function guide(d:Fixture, channelId:string, word:string) {
  const options = { ...settings,channelId,path:join(d.dir,'operator.db') };
  let token:string;
  {
    await using ui = phone(d,options);
    const modal = await ui.interact((await ui.interact('plan')).press('Guide 1'));
    assert(modal.modal);
    const preview = await ui.interact(modal.modal,owner,true,'Use the exact value '+word+'.');
    assert(preview.content.includes(word));
    token = preview.press('Post guidance');
  }
  await using fresh = phone(d,options);
  const send = fresh.rest.post;
  fresh.rest.post = async (...args) => { await send(...args); throw new Error('Lost guidance response'); };
  const receipt = await fresh.interact(token);
  assert(receipt.content.includes('Guidance recorded'));
  assert.equal((await fresh.interact(token)).content,receipt.content);
}

async function trial(d:Fixture, author:Harness, reviewer:Harness) {
  const secret = randomBytes(6).toString('hex'); const later = randomBytes(6).toString('hex');
  const neighbor = d.create('Plan private','Unrelated',other);
  const text = 'Replace receipt.txt with just the 12-character value from operatorGuidance and one newline. Check the exact contents.';
  const source = d.create('Plan receipt','!plan <@'+publisher+'> at '+d.base+' with guidance'+(usage ? ' and usage' : '')+'\n'+JSON.stringify([{ text }]));
  {
    await using ui = phone(d,{ ...settings,channelId:source });
    const preview = await ui.interact('plan');
    assert(preview.content.includes('guidance'));
    await ui.interact(preview.press('Confirm publication'));
  }
  const common = ['--once','--post',source,'--from',owner,'--via',inboxBot,'--base',d.base];
  const job = [...common,'--publisher',publisher,'--limit','2','--retry-format'];
  const serve = async (actor:string,args:string[],respond?:Respond) => {
    const result = await forumCommand(await d.open(actor),['serve',...args],respond) as { unavailable:string[]; events:Array<{ action:string }> };
    assert.deepEqual(result.unavailable,[]);
    return result.events[0]?.action;
  };
  const launch = ['publish',...common,...d.repo];
  assert.equal(await serve(publisher,launch),'published');
  const agent = await d.open(publisher);
  const request = planRequest(await agent.discussion(source),{ from:owner, via:inboxBot });
  assert(request.result);
  const { plan,release } = request.result;
  const task = [...d.posts.keys()].find(id=>![neighbor,source,plan].includes(id))!;
  assert(task);
  d.send(task,other,'Use '+later+' instead.');
  await guide(d,source,secret);
  const observed:Harness[] = [];
  const checked:Respond = async (h,prompt,signal,images) => {
    assert(prompt.includes(secret) && !prompt.includes(later));
    const input = JSON.parse(prompt.split('\n').at(-1)!);
    const notes = input.history.filter((m:{operatorGuidance?:unknown}) => m.operatorGuidance);
    assert.equal(notes.length,1);
    assert.deepEqual(notes[0].operatorGuidance,{ member:owner, via:inboxBot });
    observed.push(h);
    return nativeReply(h,prompt,signal,images);
  };
  const edit = ['work',author,...job,...d.repo,'--path','receipt.txt','--reviewer',bob];
  const review = ['review',reviewer,...job,'--by',alice,'--repo',d.second];
  assert.equal(await serve(alice,edit,checked),'work');
  const candidate = (await agent.inspect(task)).review;
  assert(candidate);
  await guide(d,task,later);
  assert.equal(await serve(bob,review,checked),'review');
  const approved = (await agent.inspect(task)).approved;
  assert.equal(approved?.hash,candidate.hash);
  assert.deepEqual([...new Set(observed)],[author,reviewer]);
  assert.equal(await serve(publisher,launch),'reported');
  const report = planRequest(await agent.discussion(source),{ from:owner,via:inboxBot }).report();
  const combined = /Combined commit `([a-f0-9]+)`/.exec(report?.content ?? '')?.[1];
  assert(combined);
  const saved = JSON.stringify([...d.posts]);
  const measurements = usage ? await checkUsage(d,{plan,task,source},observed) : undefined;
  const result = await forumCommand(await d.open(bob),['checkout','--plan',plan,'--after',release,'--from',publisher,
    '--base',d.base,'--repo',d.second,'--version',combined,'--output',d.output]) as Awaited<ReturnType<typeof assemble>>;
  assert.equal(result.patches[0]?.sha256,candidate.hash);
  assert.equal(await Bun.file(join(result.cwd,'receipt.txt')).text(),secret+'\n');
  assert.equal(git(result.cwd,'rev-parse','HEAD').toString().trim(),combined);
  assert.equal(git(result.cwd,'status','--porcelain').length,0);
  for (const [actor,args] of [[alice,edit],[bob,review],[publisher,launch]] as const)
    {assert.equal(await serve(actor,args),undefined);}
  assert.equal(JSON.stringify([...d.posts]),saved);
  assert(!d.reads.has(neighbor));
  const notes = d.posts.get(task)!.messages.filter(m=>m.content.startsWith('!plan-guide'));
  assert.equal(notes.length,2);
  return { author, reviewer, observed, measurements, guidance:notes.length, lostResponses:2, staleGuidanceInReview:false, patch:candidate.hash,
    combined, clean:true, matched:true, replayWrites:0, unrelatedReads:0 };
}

async function checkUsage(d:Fixture, {plan,task,source}:{plan:string; task:string; source:string}, observed:Harness[]) {
  const status = await forumCommand(await d.open(bob),['plan',plan]) as Awaited<ReturnType<typeof import('../../src/forum-plan-scope.js').planStatus>>;
  const { participants, totals } = status.workers;
  assert.equal(participants.length,2);
  assert.equal(totals.measured,observed.length);
  assert.equal(totals.missing,0);
  assert(totals.tokens && totals.tokens>0);
  for (const actor of participants) assert(actor.tokens && actor.tokens>0);
  for (const channelId of [source,plan,task]) {
    await using ui = phone(d,{...settings,channelId});
    const card = await ui.interact((await ui.interact('plan')).press('Workers & usage'));
    assert(card.content.includes(totals.tokens.toLocaleString('en-US')+' tokens'));
    assert(card.content.includes('Claude Code') && card.content.includes('Codex'));
  }
  return { totals, participants };
}

const trials = [];
for (const [author,reviewer] of [['codex','claude'],['claude','codex']] as const) {
  const d = reviewFixture();
  try { trials.push(await trial(d,author,reviewer)); }
  finally { d.cleanup(); }
}
console.log(JSON.stringify({ discord:'simulated',phone:'scripted',trials }));
