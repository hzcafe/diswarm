import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { alice, bob, carol, inboxBot, other, owner } from '../../test/fixtures/forum.js';
import { reply } from '../../test/fixtures/forum-discussion.js';
import { forumLab, machine, once } from '../../test/fixtures/forum-lab.js';
import { phone } from '../../test/fixtures/forum-phone.js';
import { reviewFixture } from '../../test/fixtures/forum-review.js';
import { receiptGoal } from './forum-process.js';

const fixture = reviewFixture();
using d = {...fixture,[Symbol.dispose]:fixture.cleanup};
await using lab = forumLab(d);
const value = 'a'+randomBytes(8).toString('hex');
const assigned = '!task <@'+alice+'> in sample';
const after = d.create('Earlier',assigned);
const neighbor = d.create('Elsewhere',assigned,other);
const tagged = process.argv.includes('--tagged');
const switchReviewer = tagged || process.argv.includes('--replacement');
const tag = '700000000000000001';
const filter = tagged ? ['--tag',tag] : [];
const unmarked = tagged ? d.create('Unmarked',assigned+'\n'+receiptGoal('wrong')) : undefined;
const grant = switchReviewer ? ' via <@'+inboxBot+'> with review changes' : '';
const firstLine = 'The verification code is '+value+'. What is the code? Reply with the code alone.';
const post = d.create('Receipt',tagged ? firstLine : '!task in sample'+grant+'\n'+receiptGoal(value));
const messages = d.posts.get(post)!.messages;
const scope = ['--direct',...filter,'--from',owner,'--project','sample','--base',d.base,'--limit','2'];
const reversed = process.argv.includes('--reverse');
const author = reversed ? 'codex' : 'claude'; const reviewer = reversed ? 'claude' : 'codex';
const worker = ['serve','work',author,...scope,'--after',after,'--path','receipt.txt','--reviewer',bob];
const review = ['serve','review',reviewer,...scope,'--post',post,'--by',alice,'--once'];
const clone = (name:string,actor=alice)=>machine(lab,join(d.dir,name),actor,{source:d.seed,native:true});

const chatArgs = [author,'--from',owner,'--post',post];
if (tagged) {
  const chat = '700000000000000002';
  d.tags.push({id:chat,name:'Diswarm chat'},{id:tag,name:'Work'});
  d.posts.get(post)!.thread.applied_tags = [chat,tag];
  await d.run(alice,'listen',...chatArgs);
  assert.equal(messages.at(-1)?.content.trim(),value);
  assert.equal(messages.at(-1)?.message_reference?.message_id,post);
  d.send(post,owner,'Discarded draft',{attachments:[{id:tag,filename:'skip.zip',size:7,
    url:'https://cdn.discordapp.com/attachments/'+post+'/'+tag+'/skip.zip'}]});
}
const first = clone('first');
lab.faults.set(alice,'!claim');
await using serving = first.run([...worker,'--repo',first.repo]);
const end = Date.now()+30_000;
while (!first.reads.has(post) && Date.now()<end && serving.child.exitCode===null) await sleep(100);
assert(first.reads.has(post));
await sleep(500);
assert.equal(lab.writes.length,0);
if (tagged) {
  d.send(post,owner,assigned+grant+'\nReplace receipt.txt with exactly the verification code from the starter followed by one LF.',reply(post));
  const chat = await d.run(alice,'listen',...chatArgs);
  assert.deepEqual(chat,{me:alice,harness:author,receipts:[]});
} else d.send(post,owner,'!assign <@'+alice+'>');
const held = await serving.result;
assert.equal(held.code,77,held.err.slice(-500));

lab.faults.set(alice,'!submit');
const replacement = clone('replacement');
await using resumed = replacement.run([...worker,'--repo',replacement.repo,'--once']);
const submitted = await resumed.result;
assert.equal(submitted.code,77,submitted.err.slice(-500)+submitted.out.slice(-500));
const candidate = messages.at(-1)!;
const file = candidate.attachments[0]!;
const replay = clone('third');
assert.deepEqual((await once(replay,[...worker,'--repo',replay.repo,'--once'])).events,[]);

async function changeReviewer() {
  await using ui = phone(d,{bot:inboxBot,allowAnswers:true});
  const list = await ui.interact('tasks');
  const dialog = await ui.interact(list.press('Change reviewer 1'));
  assert(dialog.modal);
  const preview = await ui.interact(dialog.modal,owner,true,carol);
  assert(preview.content.includes('/'+post+'/'+candidate.id));
  assert((await ui.interact(preview.press('Confirm change'))).content.includes('Reviewer changed'));
  const receipt = messages.at(-1)!;
  assert.equal(receipt.author.id,inboxBot);
  assert.equal(receipt.message_reference?.message_id,candidate.id);
  const prior = clone('displaced',bob);
  assert.deepEqual((await once(prior,[...review,'--repo',prior.repo])).events,[]);
  assert(!lab.downloads.some(f=>f.actor===bob));
  assert.equal(lab.writes.length,2);
  return receipt;
}

const target = switchReviewer ? await changeReviewer() : candidate;
const approver = switchReviewer ? carol : bob;
const peer = clone('reviewer',approver);
const result = await once(peer,[...review,'--repo',peer.repo]);
assert.deepEqual(result.events,[{post,action:'review',count:1,used:1}]);
assert(lab.downloads.some(f=>f.actor===approver && f.file===file.id));
const reader = clone('independent',approver);
assert.deepEqual((await once(reader,[...review,'--repo',reader.repo])).events,[]);
const checkout = await once(reader,['checkout',post,'--repo',reader.repo,'--output',reader.dir]);
assert.equal(readFileSync(join(checkout.cwd,'receipt.txt'),'utf8'),value+'\n');
assert.deepEqual(lab.writes.map(w=>w.command),['!claim','!submit','!accept']);
assert.equal(messages.at(-1)?.message_reference?.message_id,target.id);
assert.equal(messages.at(-1)?.author.id,approver);
async function followResult() {
  const verdict = messages.at(-1)!;
  const count = lab.downloads.length;
  const options = ['--direct',...filter,'--from',owner,'--limit','2'];
  const listen = ['serve','listen',author,...options,'--after',after];
  const discuss = ['serve','listen',reviewer,...options,'--post',post,'--once','--by',other];
  const host = clone('listener');
  lab.faults.set(alice,value);
  await using watching = host.run(listen);
  const until = Date.now()+30_000;
  while (!host.reads.has(post) && Date.now()<until && watching.child.exitCode===null) await sleep(100);
  assert(host.reads.has(post));
  await sleep(400);
  assert.equal(lab.writes.length,3);
  const why = d.send(post,other,'Reply with only the exact single word in receipt.txt before the patch.',reply(verdict.id));
  const what = d.send(post,owner,'Reply with only the new value of receipt.txt in the approved patch.',reply(candidate.id));
  const sent = await watching.result;
  assert.equal(sent.code,77,sent.err.slice(-500)+sent.out.slice(-500));
  const saved = messages.at(-1)!;
  assert.equal(saved.content.trim(),value);
  assert.equal(saved.message_reference?.message_id,what.id);
  const answer = await once(clone('peer-chat',approver),discuss);
  assert.equal(answer.events[0].answer.input,why.id);
  assert.equal(messages.at(-1)?.content.trim(),'pending');
  const next = d.send(post,owner,'What file changed? Reply only with the filename, without formatting.',reply(saved.id));
  const continued = await once(clone('listener-new'),[...listen,'--once']);
  assert.equal(continued.events[0].answer.input,next.id);
  assert.equal(continued.events[0].used,2);
  assert.equal(messages.at(-1)?.content.trim(),'receipt.txt');
  const retry = await once(clone('listener-retry'),[...listen,'--once']);
  assert.deepEqual(retry.events,[{post,action:'limit',used:2,count:0}]);
  assert.deepEqual((await once(clone('peer-retry',approver),discuss)).events,[]);
  const downloads = lab.downloads.slice(count);
  for (const actor of [alice,approver]) assert(downloads.some(f=>f.actor===actor && f.file===file.id));
  assert.equal(lab.writes.length,6);
  return {answers:3,lostReply:true,repeatedWrites:0,verifiedReaders:2};
}

const replies = tagged || process.argv.includes('--replies') ? await followResult() : undefined;
if (unmarked) assert(!lab.reads.has(unmarked) && d.posts.get(unmarked)?.messages.length===1);
assert(!lab.reads.has(neighbor) && !lab.reads.has(after));
assert(!lab.directories.has(bob) && !lab.directories.has(approver));
assert.deepEqual(lab.errors,[]);
console.log(JSON.stringify({author,reviewer,assigned:true,losses:['claim','submit'],writes:lab.writes.length,
  readBack:checkout.sha256,switchReviewer,tagged,replies,unrelatedReads:0,discord:'simulated'}));
