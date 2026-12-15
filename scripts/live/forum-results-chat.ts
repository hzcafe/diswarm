import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { alice, bob, other, owner } from '../../test/fixtures/forum.js';
import { publishedPatch, reply } from '../../test/fixtures/forum-discussion.js';
import { joinProcess } from './forum-process.js';

async function check(author:'codex'|'claude') {
  const reviewer = author==='codex' ? 'claude' : 'codex';
  const value = 'a'+randomBytes(8).toString('hex');
  await using d = await publishedPatch(value);
  const {source,gate,post,sent,approved,neighbor} = d;
  const run = async (actor:string,writes:number, extra:string[]=[])=>{
    const harness = actor===alice ? author : reviewer;
    const args = [...d.args.map(v=>v==='codex' ? harness : v),...extra];
    const result = await joinProcess(d,post,[source,gate],{actor,args,writes});
    assert.equal(result.receipts.length,writes);
    assert(!result.unanswered);
    return d.posts.get(post)!.messages.at(-1)!;
  };
  const question = 'Reply with only the exact new value of receipt.txt from the approved patch.';
  const first = d.send(post,owner,question,reply(sent.revision));
  const second = d.send(post,other,question,reply(approved.revision));
  await run(bob,0);
  const answer = await run(alice,1);
  assert.equal(answer.message_reference?.message_id,first.id);
  assert.equal(answer.content.trim(),value);
  await run(alice,0);
  const review = await run(bob,1,['--by',other]);
  assert.equal(review.message_reference?.message_id,second.id);
  assert.equal(review.content.trim(),value);
  const again = d.send(post,owner,'Repeat your previous answer in uppercase. Reply with the value only.',reply(answer.id));
  const follow = await run(alice,1);
  assert.equal(follow.message_reference?.message_id,again.id);
  assert.equal(follow.content.trim(),value.toUpperCase());
  const withdrawn = d.send(post,owner,'Withdraw this',reply(review.id));
  d.send(post,owner,'!stop',reply(withdrawn.id));
  await run(bob,0,['--by',other]);
  await run(alice,0);
  const current = await d.run(bob,'show',post);
  assert.equal(current.revision,approved.revision);
  assert.deepEqual(current.approved,approved.approved);
  assert(!d.reads.has(neighbor));
  console.log(JSON.stringify({author,reviewer,source:'approved Discord patch fixture',answers:3,withdrawn:1,replays:0,revisionUnchanged:true}));
}

await check('codex');
await check('claude');
