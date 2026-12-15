import assert from 'node:assert/strict';
import { randomBytes, randomInt } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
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
const reverse = process.argv.includes('--reverse');
const author = reverse ? 'codex' : 'claude', reviewer = reverse ? 'claude' : 'codex';
const clone = (name:string,actor:string)=>machine(lab,join(d.dir,name),actor,{source:d.seed,native:true});
const options = ['a','b'].map(letter=>letter+randomBytes(6).toString('hex'));
const brief = 'The release code needs an explicit decision. Until the creator clarifies, return only '+
  JSON.stringify({question:'Which release code?',options})+
  '. Once clarified, replace receipt.txt with exactly the selected code followed by one LF.';
const delegation = ['--tag',tag,'--inbox',owner,'--via',inboxBot];
const create = ['create','Receipt',brief,...delegation,'--for',alice,'--project','sample','--request','release'];
const scope = ['--direct','--from-bot',publisher,...delegation,'--after',after,'--limit','2','--once'];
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

await interrupt(clone('lead',publisher),publisher,'-#',create);
const post = lab.writes[0]!.id;
const empty = {events:[],unavailable:[],suspended:[]};
assert.deepEqual(await worker('draft'),empty);
assert.equal((await once(clone('resumed',publisher),create)).id,post);
const messages = d.posts.get(post)!.messages;
assert.deepEqual((await worker('ask')).events,[{post,action:'work',count:1,used:1}]);
const value = options[randomInt(options.length)]!;
{
  await using ui = phone(d,{bot:inboxBot,allowAnswers:true,forumQuestionOwners:{[publisher]:owner}});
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
assert.deepEqual((await worker('submitted')).events,[{post,action:'limit',count:0,used:2}]);
const peer = clone('review',bob);
const verdict = await once(peer,['serve','review',reviewer,...scope,...local,'--repo',peer.repo,'--by',alice]);
assert.deepEqual(verdict.events,[{post,action:'review',count:1,used:1}]);
assert(lab.downloads.some(f=>f.actor===bob && f.file===file.id));
const reader = clone('checkout',carol);
const checkout = await once(reader,['checkout',post,'--repo',reader.repo,'--output',reader.dir]);
assert.equal(readFileSync(join(checkout.cwd,'receipt.txt'),'utf8'),value+'\n');
assert.deepEqual(lab.writes.map(w=>w.command),['-#','!task','!claim','!block','!claim','!submit','!accept']);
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
assert.equal(lab.writes.length,8);
assert.deepEqual([...lab.reads],[post]);
assert.deepEqual(lab.errors,[]);
console.log(JSON.stringify({author,reviewer,discord:'simulated',draftRecovered:true,inboxAnswers:1,
  submissionRecovered:true,readBack:checkout.sha256,memberReplies:1,replayWrites:0,unrelatedReads:0}));
