import assert from 'node:assert/strict';
import { ForumAgent } from '../src/forum-agent.js';
import { postReceipt } from '../src/forum-api.js';
import { forumCommand } from '../src/forum-cli.js';
import { discord, forum, other, owner } from '../test/fixtures/forum.js';

const d = discord();
const tag = '700000000000000001';
d.tags.push({id:tag,name:'Tasks'});
const after = d.create('Earlier','!task');
const neighbor = d.create('Other member','!task',other);
d.posts.get(neighbor)!.thread.applied_tags = [tag];
d.create('Untagged','!task');
const bots = Array.from({length:40},(_,i)=>String(300000000000000000n+BigInt(i)));
const posts = Array.from({length:25},(_,i)=>{
  const post = d.create('Job '+i,'!task\nSend a result.');
  d.posts.get(post)!.thread.applied_tags = [tag];
  return post;
});
const wait = 20;
const args = ['serve','work','codex','--text','--pool','--direct','--tag',tag,'--from',owner,'--after',after,'--limit','1','--once'];
let turns = 0;
async function worker(bot:string) {
  const api = d.api(bot);
  const get = api.get; const send = api.post;
  api.get = async (path,options)=>{
    const value = await get(path,options);
    await Bun.sleep(wait);
    return value;
  };
  api.post = async (path,options)=>{
    await Bun.sleep(wait);
    const result = await send(path,options);
    const {id} = postReceipt.parse(result);
    const message = d.posts.get(path.split('/')[2]!)!.messages.find(m=>m.id===id)!;
    message.author.bot = true;
    return result;
  };
  const agent = await ForumAgent.connect(api,forum,d.now);
  const output = await forumCommand(agent,args,async ()=>{
    turns++;
    await Bun.sleep(wait);
    return 'Done.';
  });
  assert(output && typeof output==='object' && 'unavailable' in output && 'suspended' in output);
  assert.deepEqual(output.unavailable,[]);
  assert.deepEqual(output.suspended,[]);
}

const started = performance.now();
await Promise.all(bots.map(worker));
const ms = Math.round(performance.now()-started);
assert.equal(turns,posts.length);
let claims = 0;
const winners = new Set<string>();
const read = (await d.open(bots[0]!)).snapshot();
for (const post of posts) {
  const view = await read(post);
  const attempts = view.messages.filter(m=>m.content.startsWith('!claim '));
  claims += attempts.length;
  assert.equal(attempts.filter(m=>view.accepted.has(m.id)).length,1);
  assert.equal(view.messages.filter(m=>m.content.startsWith('!done ')).length,1);
  assert.equal(view.task.state,'done');
  assert(view.task.holder && bots.includes(view.task.holder));
  winners.add(view.task.holder);
}
assert(claims < posts.length*bots.length/2);
const before = JSON.stringify([...d.posts]);
await Promise.all(bots.map(worker));
assert.equal(JSON.stringify([...d.posts]),before);
assert.equal(turns,posts.length);
assert.deepEqual(d.reads,new Set(posts));
console.log(JSON.stringify({discord:'simulated',model:'scripted',workers:bots.length,tasks:posts.length,
  waitMs:wait,claims,turns,winners:winners.size,ms,replayWrites:0,unrelatedReads:0}));
