import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { withDeadline } from '../../src/deadline.js';
import { alice, bob, carol, other, owner } from '../../test/fixtures/forum.js';
import { reply } from '../../test/fixtures/forum-discussion.js';
import { forumLab, machine, once } from '../../test/fixtures/forum-lab.js';
import { reviewFixture } from '../../test/fixtures/forum-review.js';
import { receiptGoal } from './forum-process.js';

const fixture = reviewFixture();
using d = {...fixture,[Symbol.dispose]:fixture.cleanup};
const tag = '700000000000000001';
d.tags.push({id:tag,name:'Work'});
const after = d.create('Earlier','!task in sample');
d.create('Untagged','!task in sample');
const neighbor = d.create('Other member','!task in sample',other);
const value = 'a'+randomBytes(8).toString('hex');
const post = d.create('Receipt',receiptGoal(value));
for (const id of [after,neighbor,post]) d.posts.get(id)!.thread.applied_tags = [tag];
d.send(post,owner,'!task in sample',reply(post));

const arrivals = new Set<string>();
const both = Promise.withResolvers<void>();
function contest(...args:Parameters<typeof d.api>) {
  const api = d.api(...args);
  const send = api.post;
  api.post = async (path,options)=>{
    arrivals.add(args[0]);
    if (arrivals.size===2) both.resolve();
    await withDeadline(both.promise,15_000,'Both machines did not reach the claim');
    return send(path,options);
  };
  return api;
}
await using lab = forumLab({...d,api:contest});
const reverse = process.argv.includes('--reverse');
const author = reverse ? 'codex' : 'claude'; const reviewer = reverse ? 'claude' : 'codex';
const scope = ['--direct','--tag',tag,'--from',owner,'--project','sample','--base',d.base,'--limit','2','--after',after,'--once'];
const work = ['serve','work',author,...scope,'--pool','--path','receipt.txt','--reviewer',carol];
const clone = (name:string,actor:string)=>machine(lab,join(d.dir,name),actor,{source:d.seed,native:true});

async function interrupted(name:string,actor:string,command:string) {
  const host = clone(name,actor);
  lab.faults.set(actor,command);
  await using run = host.run([...work,'--repo',host.repo]);
  const result = await run.result;
  assert.equal(result.code,77,result.err.slice(-500)+result.out.slice(-500));
}

await Promise.all([interrupted('a',alice,'!claim'),interrupted('b',bob,'!claim')]);
const view = await (await d.open(carol)).snapshot()(post);
const winner = view.task.holder;
assert(winner===alice || winner===bob);
const loser = winner===alice ? bob : alice;
assert.equal(view.task.lease?.id,lab.writes.find(w=>w.actor===winner)?.id);
assert.equal(lab.writes.filter(w=>view.accepted.has(w.id)).length,1);
async function idle(name:string,bot:string) {
  const host = clone(name,bot);
  assert.deepEqual(await once(host,[...work,'--repo',host.repo]),{events:[],unavailable:[],suspended:[]});
}
await idle('lost',loser);
await interrupted('resume',winner,'!submit');
const file = d.posts.get(post)!.messages.at(-1)?.attachments[0];
assert(file);
await idle('submitted',winner);
const peer = clone('review',carol);
const verdict = await once(peer,['serve','review',reviewer,...scope,'--repo',peer.repo,'--by',winner]);
assert.deepEqual(verdict.events,[{post,action:'review',count:1,used:1}]);
assert(lab.downloads.some(f=>f.actor===carol && f.file===file.id));
const reader = clone('checkout',loser);
const checkout = await once(reader,['checkout',post,'--repo',reader.repo,'--output',reader.dir]);
assert.equal(readFileSync(join(checkout.cwd,'receipt.txt'),'utf8'),value+'\n');
await idle('finished',loser);
assert.deepEqual(lab.writes.map(w=>w.command),['!claim','!claim','!submit','!accept']);
assert.equal(lab.writes[2]?.actor,winner);
assert.equal(lab.writes[3]?.actor,carol);
assert.deepEqual([...lab.reads],[post]);
assert.deepEqual(lab.errors,[]);
console.log(JSON.stringify({author,reviewer,discord:'simulated',contenders:2,claimsApplied:1,claimsInterrupted:2,
  submissionInterrupted:true,readBack:checkout.sha256,replayWrites:0,unrelatedReads:0}));
