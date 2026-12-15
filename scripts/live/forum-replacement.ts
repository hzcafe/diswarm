import assert from 'node:assert/strict';
import { join } from 'node:path';
import { forumCommand } from '../../src/forum-cli.js';
import { nativeReply, type Harness, type Respond } from '../../src/forum-native.js';
import { alice, bob, carol, inboxBot, other, owner, publisher } from '../../test/fixtures/forum.js';
import { phone } from '../../test/fixtures/forum-phone.js';
import { reviewFixture } from '../../test/fixtures/forum-review.js';

type Fixture = ReturnType<typeof reviewFixture>;
const settings = {bot:inboxBot,allowAnswers:true,forumQuestionOwners:{[publisher]:owner},forumPlanPublishers:[publisher]};

async function pending(d:Fixture, ui:ReturnType<typeof phone>, source:string) {
  await ui.interact((await ui.interact('plan')).press('Confirm publication'));
  const result = await (await d.open(publisher)).publish({from:owner,via:inboxBot,post:source,seconds:0});
  assert('plan' in result);
  const [first,second] = (await d.run(alice,'plan',result.plan)).tasks;
  assert(first && second);
  const post = first.id;
  await d.run(alice,'claim',post);
  const {cwd} = await d.checkout(alice,post);
  const sent = await d.submit(post,d.patch(cwd,'receipt.txt','Aqua\n'));
  assert(sent.review);
  const menu = await ui.interact((await ui.interact('plan')).press('Manage 1'));
  const pick = await ui.interact(menu.press('Change reviewer'));
  const confirm = (await ui.interact(pick.press('Reviewer 1'))).press('Confirm change');
  return {post,dependent:second.id,patch:sent.review,confirm:()=>ui.interact(confirm)};
}

type Pending = Awaited<ReturnType<typeof pending>>;

async function replace(d:Fixture, task:Pending, harness:Harness) {
  let ended:string | undefined;
  let transfer:ReturnType<Pending['confirm']> | undefined;
  const respond:Respond = async (model,prompt,signal,options)=>{
    assert(signal && !transfer);
    const answer = nativeReply(model,prompt,signal,options);
    transfer = task.confirm();
    try {
      const result = await answer;
      ended = 'returned';
      return result;
    } catch (error) {
      if (signal.aborted) ended = 'interrupted';
      throw error;
    }
  };
  const args = ['review',harness,task.post,task.patch.message,'--repo',d.second];
  await assert.rejects(forumCommand(await d.open(bob),args,respond),/stale|review changed/);
  assert(ended && transfer);
  assert((await transfer).content.includes('View receipt'));
  const view = await d.run(carol,'show',task.post);
  assert.equal(view.review?.reviewer,carol);
  assert(!view.messages.some(m=>m.author===bob));
  return {ended,revision:view.revision};
}

async function contest(d:Fixture, {post,patch,dependent}:Pending, revision:string) {
  const content = '!accept '+revision+' '+patch.hash;
  const ref = {message_id:revision,channel_id:post};
  for (let i=0;i<1000;i++) {
    const id = i ? String(200000000000000000n+BigInt(i)) : bob;
    d.send(post,id,content,{author:{id,bot:true,username:'user-'+carol},message_reference:ref});
  }
  const view = await d.run(carol,'show',post);
  assert.equal(view.revision,revision);
  assert.equal(view.messages.filter(m=>m.text===content && m.applied===false).length,1000);
  assert.equal((await d.run(alice,'show',dependent)).state,'waiting');
}

async function trial(original:Harness, replacement:Harness) {
  const d = reviewFixture();
  try {
    const neighbor = d.create('Unrelated','Other session',other);
    const header = '!plan <@'+publisher+'> at '+d.base+' with controls workers '+alice+' reviewers '+bob+' '+carol;
    const rows = [{key:'first',text:'Replace receipt.txt with exactly Aqua followed by one newline.'},{needs:['first'],text:'Read it.'}];
    const source = d.create('Plan trial',header+'\n'+JSON.stringify(rows));
    await using ui = phone(d,{...settings,channelId:source});
    const task = await pending(d,ui,source);
    const {ended,revision} = await replace(d,task,original);
    await contest(d,task,revision);
    const args = ['review',replacement,task.post,revision,'--repo',d.second,'--retry-format'];
    await forumCommand(await d.open(carol),args);
    const done = await d.run(bob,'show',task.post);
    assert.equal(done.approved?.reviewer,carol);
    assert.equal(done.approved.hash,task.patch.hash);
    assert.equal(done.messages.filter(m=>m.text.startsWith('!accept') && m.applied).length,1);
    const later = await d.checkout(alice,task.dependent);
    assert.equal(later.prerequisites[0]?.sha256,task.patch.hash);
    assert.equal(await Bun.file(join(later.cwd,'receipt.txt')).text(),'Aqua\n');
    assert(!d.reads.has(neighbor));
    return {original,ended,lateWrites:0,ignored:1000,replacement,applied:1,dependent:true,unrelatedReads:0,hash:task.patch.hash};
  } finally { d.cleanup(); }
}

const trials = [await trial('claude','codex'),await trial('codex','claude')];
console.log(JSON.stringify({discord:'simulated',phone:'scripted',trials}));
