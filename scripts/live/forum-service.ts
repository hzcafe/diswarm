import assert from 'node:assert/strict';
import { Routes } from 'discord.js';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { ForumAgent } from '../../src/forum-agent.js';
import type { assemble } from '../../src/forum-assembly.js';
import { forumCommand } from '../../src/forum-cli.js';
import { planRequest } from '../../src/forum-proposal.js';
import { alice, bob, forum, guild, inboxBot, other, owner, publisher } from '../../test/fixtures/forum.js';
import { phone } from '../../test/fixtures/forum-phone.js';
import { git, reviewFixture } from '../../test/fixtures/forum-review.js';
import { receiptGoal, receiptProgress } from './forum-process.js';

type Fixture = ReturnType<typeof reviewFixture>;
type Role = { actor:string; args:string[] };
const settings = { bot:inboxBot, allowAnswers:true, forumQuestionOwners:{ [publisher]:owner }, forumPlanPublishers:[publisher] };

function roles(d:Fixture, after:string):Role[] {
  const scope = ['--after',after,'--from',owner,'--via',inboxBot,'--base',d.base];
  const job = [...scope,'--publisher',publisher,'--limit','3','--retry-format'];
  return [
    { actor:publisher,args:['serve','publish','--planner','codex',...scope,...d.repo] },
    { actor:alice,args:['serve','work','claude',...job,...d.repo,'--path','receipt.txt','--reviewer',bob] },
    { actor:bob,args:['serve','review','codex',...job,'--repo',d.second,'--by',alice] }
  ];
}

function outageTrial(d:Fixture, reads:Set<string>) {
  const faults={ directory:0, proposal:0 };
  let message:string|undefined;
  function connect(actor:string) {
    const api=d.api(actor,undefined,reads); const get=api.get;
    api.get=async(path,options)=>{
      if (actor===alice && path===Routes.guildActiveThreads(guild) && faults.directory<3) {
        faults.directory++;
        throw Object.assign(new Error('Directory unavailable'),{status:502});
      }
      if (actor===bob && path===message && faults.proposal<3) {
        faults.proposal++;
        throw Object.assign(new Error('Proposal unavailable'),{status:503});
      }
      return get(path,options);
    };
    return ForumAgent.connect(api,forum);
  }
  return {connect,faults, watch:(post:string)=>{ message=Routes.channelMessage(post,post); }};
}

async function run(d:Fixture) {
  const anchor = d.create('Plan older','!plan <@'+publisher+'>\nOlder');
  d.send(anchor,owner,'Ignore');
  const unrelated = d.create('Plan private','!plan <@'+publisher+'>\nPrivate',other);
  d.send(unrelated,other,'Secret');
  const team = roles(d,anchor);
  const reads = new Set<string>();
  const outage = process.argv.includes('--outage') ? outageTrial(d,reads) : undefined;
  const connect = outage?.connect ?? ((actor:string) => ForumAgent.connect(d.api(actor,undefined,reads),forum,d.now));
  const stop = new AbortController();
  const running = team.map(async ({ actor,args }) => {
    try { await forumCommand(await connect(actor),args,undefined,stop.signal); }
    catch (error) { if (error !== stop.signal.reason) stop.abort(error); }
  });
  const deadline = AbortSignal.any([stop.signal,AbortSignal.timeout(240000)]);
  const word = randomBytes(6).toString('hex');
  const goal = receiptGoal(word);
  const post = d.create('Plan receipt','!plan <@'+publisher+'> at '+d.base+'\n'+goal);
  outage?.watch(post);
  const messages = d.posts.get(post)!.messages;
  const until = async (phase:string, count:number) => {
    try {
      while (messages.length < count) await sleep(125,undefined,{ signal:deadline });
      deadline.throwIfAborted();
    } catch (cause) {
      throw new Error('Waiting for '+phase+'. '+receiptProgress(d,post),{ cause });
    }
  };
  try {
    await using ui = phone(d,{ ...settings,channelId:post });
    await ui.interact((await ui.interact('plan')).press('Request draft'));
    await until('the draft',3);
    assert.equal(d.posts.size,3);
    const preview = await ui.interact('plan');
    assert(preview.content.includes('receipt.txt') && preview.content.includes(word),preview.content);
    await ui.interact(preview.press('Confirm publication'));
    await until('the publisher report',6);
  } finally {
    stop.abort();
    await Promise.all(running);
  }
  const observer = await connect(publisher);
  const request = planRequest(await observer.discussion(post),{ from:owner,via:inboxBot });
  assert(request.result);
  const { plan,release } = request.result;
  const report = request.report()!.content;
  const combined = /Combined commit `([a-f0-9]+)`/.exec(report)?.[1];
  assert(combined && report.includes('**Plan completed**'),report);
  const [task] = [...d.posts.keys()].filter(id => ![anchor,unrelated,post,plan].includes(id));
  assert(task);
  assert.equal(d.posts.size,5);
  const approved = (await observer.inspect(task)).approved;
  assert(approved);
  const history = d.posts.get(task)!.messages;
  assert(history.some(m => m.author.id === alice && m.id === approved.message && m.attachments.length === 1));
  assert(history.some(m => m.author.id === bob && m.content.startsWith('!accept ')));
  const before = JSON.stringify([...d.posts]);
  for (const { actor,args } of team)
    {assert.deepEqual(await forumCommand(await connect(actor),[...args,'--once']),{ events:[], unavailable:[], suspended:[] });}
  const restored = await forumCommand(await connect(bob),['checkout','--plan',plan,'--after',release,'--from',publisher,
    '--base',d.base,'--repo',d.second,'--version',combined,'--output',d.output]) as Awaited<ReturnType<typeof assemble>>;
  assert.equal(restored.patches[0]?.sha256,approved.hash);
  assert.equal(git(restored.cwd,'rev-parse','HEAD').toString().trim(),combined);
  assert.equal(git(restored.cwd,'status','--porcelain').length,0);
  assert.equal(await Bun.file(join(restored.cwd,'receipt.txt')).text(),word+'\n');
  assert.equal(JSON.stringify([...d.posts]),before);
  assert(!reads.has(unrelated) && !reads.has(anchor));
  if (outage) {
    assert.deepEqual(outage.faults,{directory:3,proposal:3});
    for (const action of ['!claim','!submit','!accept'])
      {assert.equal(history.filter(m=>m.content.startsWith(action+' ')).length,1);}
  }
  return { discord:'simulated', phone:'scripted', continuousRoles:3, planner:'codex', author:'claude', reviewer:'codex',
    publicationConfirmed:true, planIdsProvidedToWorkers:0, operatorShellActionsAfterStart:0, combined, patch:approved.hash,
    cleanSecondCheckout:true, replayWrites:0, unrelatedReads:0, ...outage && {readFailures:outage.faults,restarts:0,claims:1,verdicts:1} };
}

const trial = reviewFixture();
try { console.log(JSON.stringify(await run(trial))); }
finally { trial.cleanup(); }
