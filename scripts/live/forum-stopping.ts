import assert from 'node:assert/strict';
import { join } from 'node:path';
import { forumCommand } from '../../src/forum-cli.js';
import { nativeReply, type Harness, type Respond } from '../../src/forum-native.js';
import { alice, bob, owner, publisher } from '../../test/fixtures/forum.js';
import { reviewFixture } from '../../test/fixtures/forum-review.js';
import { phone } from '../../test/fixtures/forum-phone.js';

async function exercise(author: Harness, reviewer: Harness) {
  const d = reviewFixture();
  try {
    const neighbor = d.create('Do not stop', '!task', publisher);
    const path = join(d.dir,'plan.json');
    await Bun.write(path,JSON.stringify([
      {text:'Change receipt.txt to the word aqua and one newline.'},
      {text:'Replace receipt.txt with the first 250 primes in increasing order, one per line.'}
    ]));
    const creator = await d.open(publisher);
    const result = await creator.plan(path,{base:d.base,operator:owner,request:'stop'});
    assert('plan' in result);
    const {plan,release,tasks} = result;
    const candidate = tasks[0]!.id, active = tasks[1]!.id;
    await d.run(alice,'claim',candidate);
    const {cwd} = await d.checkout(alice,candidate);
    const submission = await d.submit(candidate,d.patch(cwd,'receipt.txt','aqua\n'));
    d.reads.clear();
    const scope = ['--ready','--plan',plan,'--from',publisher,'--base',d.base,'--limit','2'];
    const authorArgs = ['work',author,...scope,'--path','receipt.txt','--reviewer',bob,'--request','write',...d.repo];
    const reviewArgs = ['review',reviewer,...scope,'--by',alice,'--after',release,'--repo',d.second];
    const started = new Set<Harness>(), aborted: Harness[] = [], returned: Harness[] = [];
    const run: Respond = async (model,text,signal,images) => {
      assert(signal && !started.has(model));
      started.add(model);
      const turn = nativeReply(model,text,signal,images);
      if (started.size === 2) d.send(plan,owner,'!stop-plan',{message_reference:{message_id:release}});
      try {
        const answer = await turn;
        returned.push(model);
        return answer;
      } catch (error) {
        if (signal.aborted) aborted.push(model);
        throw error;
      }
    };
    const agents = await Promise.all([d.open(alice),d.open(bob)]);
    const ended = await Promise.allSettled([forumCommand(agents[0],authorArgs,run),forumCommand(agents[1],reviewArgs,run)]);
    assert(ended.every(entry => entry.status === 'rejected'));
    assert.deepEqual([...returned,...aborted].toSorted(),['claude','codex']);
    assert.equal(d.posts.get(candidate)?.messages.at(-1)?.id,submission.revision);
    assert(d.posts.get(active)?.messages.at(-1)?.content.startsWith('!claim '));
    const snapshot = JSON.stringify([...d.posts.values()]);
    assert.deepEqual(await forumCommand(await d.open(alice),authorArgs,run),{receipts:[],reason:'closed',used:1});
    assert.deepEqual(await forumCommand(await d.open(bob),reviewArgs,run),{receipts:[],reason:'closed',used:0,decisions:[]});
    assert.equal(snapshot,JSON.stringify([...d.posts.values()]));
    assert.deepEqual(d.reads,new Set([plan,candidate,active]));
    assert.equal(d.posts.get(neighbor)?.messages.length,1);
    await using ui = phone(d);
    const page = await ui.interact('plan',owner,true,{channelId:candidate});
    assert(page.content.includes('2 cancelled') && page.content.includes('Stopped by'));
    return { author, reviewer, aborted, returnedBeforePoll:returned, lateWrites:0, restartWrites:0, unrelatedReads:0, phoneCancelled:2 };
  } finally { d.cleanup(); }
}

const pairs = [await exercise('codex','claude'), await exercise('claude','codex')];
console.log(JSON.stringify({discord:'simulated',pairs}));
