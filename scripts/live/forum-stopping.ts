import assert from 'node:assert/strict';
import { join } from 'node:path';
import { forumCommand } from '../../src/forum-cli.js';
import { nativeReply, type Harness, type Respond } from '../../src/forum-native.js';
import { alice, bob, inboxBot, owner, publisher } from '../../test/fixtures/forum.js';
import { reviewFixture } from '../../test/fixtures/forum-review.js';
import { phone } from '../../test/fixtures/forum-phone.js';

const timed = process.argv.includes('--deadline');
const mobile = timed || process.argv.includes('--phone');
const settings = { bot:inboxBot, allowAnswers:true, forumQuestionOwners:{ [publisher]:owner }, forumPlanPublishers:[publisher] };

async function publish(d: ReturnType<typeof reviewFixture>) {
  const rows = JSON.stringify([
    { title:'Candidate', text:'Change receipt.txt to the word aqua and one newline.' },
    { title:'Active', text:'Replace receipt.txt with the first 250 primes in increasing order, one per line.' }
  ]);
  const creator = await d.open(publisher);
  if (mobile) {
    const source = d.create('Plan', '!plan <@' + publisher + '> at ' + d.base + (timed ? ' for 5m' : '') + '\n' + rows);
    await using ui = phone(d, { ...settings, channelId:source });
    await ui.interact((await ui.interact('plan')).press('Confirm publication'));
    const result = await forumCommand(creator,['publish','--post',source,'--from',owner,'--via',inboxBot]) as { plan:string; release:string };
    const task = (name:string) => [...d.posts.values()].find(p => p.thread.name === name)!.thread.id;
    return { ...result, source, candidate:task('Candidate'), active:task('Active') };
  }
  const path = join(d.dir,'plan.json');
  await Bun.write(path,rows);
  const result = await creator.plan(path,{base:d.base,operator:owner,request:'stop'});
  assert('plan' in result);
  return { ...result, source:undefined, candidate:result.tasks[0]!.id, active:result.tasks[1]!.id };
}

async function interrupt(ui: ReturnType<typeof phone>) {
  const panel = await ui.interact('plan');
  const preview = await ui.interact(panel.press('Stop plan'));
  assert(preview.content.includes('1 claimed · 1 awaiting review'));
  const confirm = preview.press('Confirm stop');
  const stopped = await ui.interact(confirm);
  assert(stopped.content.includes('2 cancelled'));
  assert.equal((await ui.interact(confirm)).content,stopped.content);
}

async function exercise(author: Harness, reviewer: Harness) {
  const d = reviewFixture();
  try {
    if (timed) d.advance(-299700);
    const neighbor = d.create('Do not stop', '!task', publisher);
    const { source, plan, release, candidate, active } = await publish(d);
    await using ui = phone(d, { ...settings, channelId:source });
    await d.run(alice,'claim',candidate);
    const {cwd} = await d.checkout(alice,candidate);
    const submission = await d.submit(candidate,d.patch(cwd,'receipt.txt','aqua\n'));
    if (timed) d.advance(299500);
    d.reads.clear();
    const scope = ['--ready','--plan',plan,'--from',publisher,'--base',d.base,'--limit','2'];
    const authorArgs = ['work',author,...scope,'--path','receipt.txt','--reviewer',bob,'--request','write',...d.repo];
    const reviewArgs = ['review',reviewer,...scope,'--by',alice,'--after',release,'--repo',d.second];
    const started = new Set<Harness>(); const aborted: Harness[] = []; const returned: Harness[] = [];
    let click: Promise<void> | undefined;
    const run: Respond = async (model,text,signal,images) => {
      assert(signal && !started.has(model));
      started.add(model);
      const turn = nativeReply(model,text,signal,images);
      if (!timed && started.size === 2) {
        if (mobile) click = interrupt(ui);
        else d.send(plan,owner,'!stop-plan',{message_reference:{message_id:release}});
      }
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
    await click;
    if (timed) {
      assert.deepEqual(aborted.toSorted(),['claude','codex']);
      d.advance(500);
    }
    assert(ended.every(entry => entry.status === 'rejected'));
    assert.deepEqual([...returned,...aborted].toSorted(),['claude','codex']);
    assert.equal(d.posts.get(candidate)?.messages.at(-1)?.id,submission.revision);
    assert(d.posts.get(active)?.messages.at(-1)?.content.startsWith('!claim '));
    const snapshot = JSON.stringify([...d.posts.values()]);
    assert.deepEqual(await forumCommand(await d.open(alice),authorArgs,run),{receipts:[],reason:'closed',used:1});
    assert.deepEqual(await forumCommand(await d.open(bob),reviewArgs,run),{receipts:[],reason:'closed',used:0,decisions:[]});
    assert.equal(snapshot,JSON.stringify([...d.posts.values()]));
    assert.deepEqual(d.reads,new Set([plan,candidate,active,...source && !timed ? [source] : []]));
    const stops = d.posts.get(plan)!.messages.filter(m => m.content.startsWith('!stop-plan'));
    const page = await ui.interact('plan',owner,true,{channelId:candidate});
    assert(page.content.includes('2 cancelled'));
    if (timed) {
      assert(source && !stops.length && page.content.includes('Time limit reached'));
      const args = ['serve','publish','--once','--from',owner,'--via',inboxBot,'--post',source];
      const announce = async () => forumCommand(await d.open(publisher),args);
      await announce();
      const evidence = d.posts.get(source)!.messages.at(-1)!;
      assert(evidence.content.startsWith('**Plan timed out**'));
      assert.deepEqual(await announce(),{ events:[], unavailable:[], suspended:[] });
      assert.equal(d.posts.get(source)!.messages.at(-1)!.id,evidence.id);
      assert.deepEqual(d.reads,new Set([plan,candidate,active,source]));
      return { author,reviewer,aborted,publicStops:0,phoneCancelled:2,lateWrites:0,restartWrites:0,unrelatedReads:0,reports:1 };
    }
    assert.equal(stops.length,1);
    assert.equal(stops[0]?.author.id,mobile ? inboxBot : owner);
    assert.equal(stops[0].message_reference?.message_id,release);
    assert.equal(d.posts.get(neighbor)?.messages.length,1);

    assert(page.content.includes('Stopped by'));
    return { author, reviewer, via:mobile ? 'phone' : 'reply', publicStops:stops.length, aborted, returnedBeforePoll:returned, lateWrites:0, restartWrites:0, unrelatedReads:0, phoneCancelled:2 };
  } finally { d.cleanup(); }
}

const pairs = [await exercise('codex','claude'), await exercise('claude','codex')];
console.log(JSON.stringify({discord:'simulated',pairs}));
