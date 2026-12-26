import assert from 'node:assert/strict';
import { randomBytes, randomInt } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { postedAt } from '../../src/forum-deadline.js';
import { alice, bob, carol, inboxBot, other, owner, publisher } from '../../test/fixtures/forum.js';
import { reply } from '../../test/fixtures/forum-discussion.js';
import { forumLab, machine, once } from '../../test/fixtures/forum-lab.js';
import { phone } from '../../test/fixtures/forum-phone.js';
import { reviewFixture } from '../../test/fixtures/forum-review.js';

const fixture = reviewFixture();
using d = {...fixture,[Symbol.dispose]:fixture.cleanup};
const tag = '700000000000000001';
d.tags.push({id:tag,name:'Work'});
const after = d.create('Earlier','!task');
const neighbor = d.create('Other member','!task in sample',other);
d.posts.get(neighbor)!.thread.applied_tags = [tag];
await using lab = forumLab(d);
const timed = process.argv.includes('--timed');
const operator = timed || process.argv.includes('--operator');
const approver = operator ? carol : bob;
const limit = operator ? 3 : 2;
const reverse = process.argv.includes('--reverse');
const author = reverse ? 'codex' : 'claude'; const reviewer = reverse ? 'claude' : 'codex';
const clone = (name:string,actor:string)=>machine(lab,join(d.dir,name),actor,{source:d.seed,native:true});
const options = ['a','b'].map(letter=>letter+randomBytes(6).toString('hex'));
const brief = 'The release code needs an explicit decision. Until the creator clarifies, return only '+
  JSON.stringify({question:'Which release code?',options})+
  '. Once clarified, replace receipt.txt with exactly the selected code followed by one LF.';
const delegation = ['--tag',tag,'--inbox',owner,'--via',inboxBot];
const bounds = timed ? ['--minutes','30','--usage'] : [];
const create = ['create','Receipt',brief,...delegation,...bounds,...operator ? ['--operator',owner,'--for',bob] : ['--for',alice],'--project','sample','--request','release'];
const scope = ['--direct','--from-bot',publisher,...delegation,'--after',after,'--limit',String(limit),'--once'];
const local = ['--project','sample','--base',d.base];
const work = ['serve','work',author,...scope,...local,'--reviewer',bob,'--path','receipt.txt'];

async function interrupt(host:ReturnType<typeof clone>,actor:string,command:string,args:string[]) {
  lab.faults.set(actor,command);
  await using run = host.run(args);
  const result = await run.result;
  assert.equal(result.code,77,result.err.slice(-500)+result.out.slice(-500));
}

async function worker(name:string) {
  const host = clone(name,alice);
  return once(host,[...work,'--repo',host.repo]);
}

const settings = {bot:inboxBot,allowAnswers:true,forumQuestionOwners:{[publisher]:owner},path:join(d.dir,'bridge.sqlite')};
async function change(label:string,value?:string) {
  let key:string;
  {
    await using ui = phone(d,settings);
    const menu = await ui.interact((await ui.interact('tasks')).press('Manage 1'));
    const page = await ui.interact(menu.press(label));
    const preview = page.modal ? await ui.interact(page.modal,owner,true,value) : page;
    key = preview.press('Confirm change');
  }
  await using ui = phone(d,settings);
  const send = ui.rest.post;
  ui.rest.post = async (...args)=>{await send(...args);throw new Error('Lost receipt');};
  for (let i=0;i<2;i++) assert((await ui.interact(key)).content.includes('View receipt'));
}

await interrupt(clone('lead',publisher),publisher,'-#',create);
const post = lab.writes[0]!.id;
const empty = {events:[],unavailable:[],suspended:[]};
assert.deepEqual(await worker('draft'),empty);
assert.equal((await once(clone('resumed',publisher),create)).id,post);
const messages = d.posts.get(post)!.messages;
if (operator) {
  await change('Hold','Wait for assignment');
  await change('Assign',alice);
  assert.deepEqual(await worker('held'),empty);
  await change('Resume');
  const lost = clone('abandoned',alice);
  await interrupt(lost,alice,'!claim',[...work,'--repo',lost.repo]);
  await change('Release claim');
}
assert.deepEqual((await worker('ask')).events,[{post,action:'work',count:1,used:limit-1}]);
const value = options[randomInt(options.length)]!;
{
  await using ui = phone(d,settings);
  const detail = await ui.interact((await ui.interact()).press('Answer 1'));
  assert.deepEqual(detail.menu?.options?.map(o=>o.label),options);
  const preview = await ui.interact(...detail.select(value));
  const confirm = preview.press('Post answer');
  for (let i=0;i<2;i++) assert((await ui.interact(confirm)).content.includes('Answer posted'));
  assert.equal(messages.filter(m=>m.content.startsWith('!clarify')).length,1);
}
const host = clone('patch',alice);
await interrupt(host,alice,'!submit',[...work,'--repo',host.repo]);
const candidate = messages.at(-1)!;
const file = candidate.attachments[0];
assert(file);
assert.deepEqual((await worker('submitted')).events,[{post,action:'limit',count:0,used:limit}]);
async function review(name:string,actor:string) {
  const peer = clone(name,actor);
  return once(peer,['serve','review',reviewer,...scope,...local,'--repo',peer.repo,'--by',alice]);
}
if (operator) {
  await change('Change reviewer',approver);
  assert.deepEqual(await review('old-review',bob),empty);
  assert.equal(messages.filter(m=>m.content.startsWith('!task-control')).length,5);
}
const verdict = await review('review',approver);
assert.deepEqual(verdict.events,[{post,action:'review',count:1,used:1}]);
assert(lab.downloads.some(f=>f.actor===approver && f.file===file.id));
const reader = clone('checkout',operator ? bob : carol);
const checkout = await once(reader,['checkout',post,'--repo',reader.repo,'--output',reader.dir]);
assert.equal(readFileSync(join(checkout.cwd,'receipt.txt'),'utf8'),value+'\n');
assert.deepEqual(lab.writes.map(w=>w.command),['-#','!task',...operator ? ['!claim'] : [],'!claim','!block','!claim','!submit','!accept']);
d.send(post,publisher,'Ignore this bot reply.',reply(candidate.id));
const listen = ['serve','listen',author,...scope];
assert.deepEqual(await once(clone('silent',alice),listen),empty);
const input = d.send(post,owner,'Reply with only the new value of receipt.txt in the approved patch.',reply(candidate.id));
const response = await once(clone('listener',alice),listen);
assert.equal(response.events[0].answer.input,input.id);
assert.equal(messages.at(-1)?.content.trim(),value);
assert.equal(messages.at(-1)?.message_reference?.message_id,input.id);
assert.deepEqual(await once(clone('restarted',alice),listen),empty);
const replay = await once(clone('retry',publisher),create);
assert.equal(replay.id,post);
assert.equal(replay.state,'done');
if (timed) {
  assert.equal(replay.deadline,postedAt(messages[1]!.id)+1_800_000);
  assert.equal(replay.usageTotals.replies,3);
  assert.equal(replay.usageTotals.missing,0);
  assert.equal(replay.usageTotals.measured,3);
  assert(replay.usageTotals.tokens>0);
  await using ui = phone(d,settings);
  const history = await ui.interact((await ui.interact('tasks')).press('History'));
  assert(history.content.includes(replay.usageTotals.tokens.toLocaleString('en-US')+' tokens measured'));
  assert(history.content.includes('Deadline <t:'));
}
assert.equal(lab.writes.length,operator ? 9 : 8);
assert.deepEqual([...lab.reads],[post]);
assert.deepEqual(lab.errors,[]);
console.log(JSON.stringify({author,reviewer,discord:'simulated',...operator && {operatorReceipts:5,replacedReviewer:true,claimReleased:true},draftRecovered:true,inboxAnswers:1,
  ...timed && {usage:replay.usageTotals,minutes:30},submissionRecovered:true,readBack:checkout.sha256,memberReplies:1,replayWrites:0,unrelatedReads:0}));
