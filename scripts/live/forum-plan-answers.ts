import assert from 'node:assert/strict';
import type { inspectJoin } from '../../src/forum-join.js';
import { bob, guild, owner } from '../../test/fixtures/forum.js';
import { proposal } from '../../test/fixtures/forum-idle.js';
import { phone } from '../../test/fixtures/forum-phone.js';
import { invite, preview, settings } from '../../test/fixtures/forum-plan-answers.js';
import { reviewFixture } from '../../test/fixtures/forum-review.js';
import { joinProcess } from './forum-process.js';

async function trial(d:ReturnType<typeof reviewFixture>, harness:string, choice:string) {
  const opposite = choice==='First frame' ? 'Full GIF' : 'First frame';
  const other = await proposal(d,[{text:'Other preview'}]);
  await preview(d,other.task,opposite);
  const run = await proposal(d,[{text:'Pick a preview'},{text:'Export'}]);
  const {post,plan,task,tasks} = run;
  const {question,answer} = await preview(d,task,choice);
  d.posts.get(task)!.thread.thread_metadata.archived=true;
  const snapshot = () => JSON.parse(JSON.stringify([...d.posts]));
  const before = snapshot();
  const url = 'https://discord.com/channels/'+guild+'/'+task+'/';
  {
    await using ui = phone(d,{...settings,allowAnswers:false});
    const plans = await ui.interact('plans');
    d.reads.clear();
    const home = await ui.interact(plans.press('Plan 1'));
    const decisions = await ui.interact(home.press('Plan decisions'));
    assert(decisions.content.includes(choice) && !decisions.content.includes(opposite),decisions.content);
    assert.deepEqual(decisions.buttons.filter(b=>b.url).map(b=>b.url),[url+question,url+answer]);
    assert(![other.post,other.plan,other.task].some(id=>d.reads.has(id)));
  }
  const read = (args:string[])=>joinProcess(d,task,[post,plan,...tasks.slice(1)],{actor:bob,args,writes:0});
  const joined:Awaited<ReturnType<typeof inspectJoin>> = await read(['join',...invite(run)]);
  const search = joined.decisions.replace('QUERY','preview').split(' ').slice(2);
  const result = await read(search);
  assert.equal(result.items.length,1);
  const row = result.items[0];
  assert.equal(row.questionUrl,url+question);
  assert.equal(row.answerUrl,url+answer);
  assert.equal(row.answer.member,owner);
  assert.equal(row.answer.text,choice);
  assert.equal(row.archived,true);
  assert.deepEqual(await read(search),result);
  assert.deepEqual(snapshot(),before);
  const input = d.send(post,owner,'<@'+bob+'> Which GIF preview did we choose? Reply only with the exact chosen option.');
  const args = joined.planChat!.replace('HARNESS',harness).replace('--wait-seconds 300','--wait-seconds 0').split(' ').slice(2);
  const listen = (writes:number)=>joinProcess(d,post,[plan,...tasks],{actor:bob,args,writes});
  const sent = await listen(1);
  const message = d.posts.get(post)!.messages.at(-1)!;
  assert.deepEqual(sent.receipts,[{post,input:input.id,reply:message.id}]);
  assert.equal(message.message_reference?.message_id,input.id);
  assert.equal(message.author.id,bob);
  assert.equal(message.content.toLowerCase().match(/first frame|full gif/g)?.join(),choice.toLowerCase());
  assert.deepEqual((await listen(0)).receipts,[]);
  return {harness,choice,archived:true,matchedLinks:2,processes:5,searchWrites:0,replies:1,replayWrites:0,unrelatedReads:0};
}

const trials = [];
for (const [harness,choice] of [['codex','First frame'],['claude','Full GIF']] as const) {
  const d = reviewFixture();
  try { trials.push(await trial(d,harness,choice)); }
  finally { d.cleanup(); }
}
console.log(JSON.stringify({discord:'simulated',phone:'scripted',trials}));
