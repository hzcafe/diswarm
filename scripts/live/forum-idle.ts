import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Routes } from 'discord.js';
import { ForumAgent } from '../../src/forum-agent.js';
import { forumCommand } from '../../src/forum-cli.js';
import { alice, bob, discord, forum, guild, inboxBot, other, owner, publisher } from '../../test/fixtures/forum.js';
import { proposal } from '../../test/fixtures/forum-idle.js';
import { phone } from '../../test/fixtures/forum-phone.js';

async function assign(d:ReturnType<typeof discord>, post:string) {
  await using ui = phone(d,{channelId:post,bot:inboxBot,allowAnswers:true,forumPlanPublishers:[publisher],forumQuestionOwners:{[publisher]:owner}});
  const menu = await ui.interact((await ui.interact('plan')).press('Manage 1'));
  const form = await ui.interact(menu.press('Assign'));
  assert(form.modal);
  const preview = await ui.interact(form.modal,owner,true,alice);
  const receipt = await ui.interact(preview.press('Confirm change'));
  assert(receipt.content.includes('View receipt'));
}

async function check(harness:'claude'|'codex') {
  const d = discord();
  const after = d.create('Anchor','Existing post');
  const secret = randomBytes(8).toString('hex');
  const neighbor = d.create('Plan hidden','!plan <@'+publisher+'>\nOutside',other);
  d.send(neighbor,other,'Ignore');
  const plan = await proposal(d,[{text:'Reply with exactly the following value and nothing else. '+secret,for:bob}],' with controls');
  const reads = new Set<string>();
  const api = d.api(alice,undefined,reads);
  const {get} = api;
  const agent = await ForumAgent.connect(api,forum,d.now);
  const costs:number[] = [];
  const done = new AbortController();
  const signal = AbortSignal.any([done.signal,AbortSignal.timeout(180000)]);
  api.get = async(path,options)=>{
    if (path===Routes.guildActiveThreads(guild)) {
      if (costs.length===2) await assign(d,plan.post);
      if (costs.length===3) done.abort();
      costs.push(0);
    } else {
      assert(costs.length);
      const index = costs.length-1;
      costs[index]=costs[index]!+1;
    }
    return get(path,options);
  };
  const args = ['serve','work',harness,'--from',owner,'--via',inboxBot,'--publisher',publisher,'--text','--limit','1','--after',after];
  try { await forumCommand(agent,args,undefined,signal); }
  catch (error) { if (!done.signal.aborted || error!==done.signal.reason) throw error; }
  assert(done.signal.aborted);
  assert(costs[0] && costs[2]);
  assert.equal(costs[1],0);
  assert.deepEqual(reads,new Set([plan.post,plan.plan,plan.task]));
  const saved = await d.run(alice,'show',plan.task);
  assert.equal(saved.state,'done');
  assert.equal(saved.result,secret);
  const before = JSON.stringify([...d.posts]);
  const replay = await forumCommand(await d.open(alice),[...args,'--once'],async()=>{ throw new Error('Duplicate model turn'); });
  assert.deepEqual(JSON.stringify([...d.posts]),before);
  assert.deepEqual(replay,{events:[{post:plan.post,action:'limit',plan:plan.plan,release:plan.release,count:0,used:1}],unavailable:[],suspended:[]});
  console.log(JSON.stringify({harness,discord:'simulated',coldReads:costs[0],idleReads:costs[1],assignmentReads:costs[2],
    directoryReads:costs.length,answered:1,replayWrites:0,unrelatedReads:0}));
}

await check('codex');
await check('claude');
