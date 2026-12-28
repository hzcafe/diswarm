import assert from 'node:assert/strict';
import { forumCommand } from '../../src/forum-cli.js';
import { pause } from '../../src/forum-inference.js';
import { nativeReply, type Harness, type Respond } from '../../src/forum-native.js';
import { alice, other } from '../../test/fixtures/forum.js';
import { proposal } from '../../test/fixtures/forum-idle.js';
import { invite } from '../../test/fixtures/forum-plan-answers.js';
import { reviewFixture } from '../../test/fixtures/forum-review.js';
import { joinProcess } from './forum-process.js';

async function exercise(harness:Harness) {
  const d=reviewFixture();
  try {
    const neighbor=d.create('Unrelated','!task',other);
    const text='Provide sample input for a line counter. Give the numbers 1 to 250 inclusive, in order, one per line.';
    const f=await proposal(d,[{text,kind:'text',for:alice}]);
    const args=['serve','work',harness,'--text','--join',...invite(f),'--once','--limit','1'];
    const denied=Object.assign(new Error('Lost access to proposal'),{status:403});
    let outcome:'interrupted'|'held early answer'|undefined;
    const run:Respond=async (model,prompt,signal,options)=>{
      assert(signal && prompt.includes(text));
      const turn=nativeReply(model,prompt,signal,options);
      d.beforeRead.set(f.post,()=>{
        d.beforeRead.delete(f.post);
        throw denied;
      });
      const answer=await turn.catch(error=>{
        if (signal.aborted && signal.reason===denied) outcome='interrupted';
        throw error;
      });
      assert(!signal.aborted,'Native harness returned a late success');
      await pause(8000,signal);
      if (signal.reason===denied) outcome='held early answer';
      return answer;
    };
    d.reads.clear();
    await assert.rejects(forumCommand(await d.open(alice),args,run),error=>error===denied);
    assert(outcome);
    const messages=d.posts.get(f.task)!.messages;
    const claim=messages.at(-1)!;
    assert(claim.content.startsWith('!claim '));
    const retry=(writes:number)=>joinProcess(d,f.task,[f.post,f.plan],{actor:alice,args,writes});
    assert.equal((await retry(1)).events[0].count,1);
    const result=await d.run(alice,'show',f.task);
    assert.equal(result.state,'done');
    const log=d.posts.get(f.task)!.messages;
    assert.deepEqual(log.filter(m=>m.content.startsWith('!claim ')).map(m=>m.id),[claim.id]);
    assert(log.at(-1)?.content.includes('248\n249\n250'));
    await retry(0);
    assert(!d.reads.has(neighbor));
    return {harness,outcome,claims:1,recovered:1,replayWrites:0,unrelatedReads:0};
  } finally { d.cleanup(); }
}

console.log(JSON.stringify({discord:'simulated',workers:[await exercise('codex'),await exercise('claude')]}));
