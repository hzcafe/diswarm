import assert from 'node:assert/strict';
import { discord, alice, bob, owner, publisher, inboxBot } from '../test/fixtures/forum.js';
import { idleScan, proposal } from '../test/fixtures/forum-idle.js';

const d = discord();
const after = d.create('Anchor','Start');
const tasks = 32;
const rows = Array.from({length:tasks},(_,i)=>({text:'Item '+i,for:bob}));
const plan = await proposal(d,rows);
const empty = {events:[],unavailable:[],suspended:[]};

async function measure(role:string, scan:Awaited<ReturnType<typeof idleScan>>, example:string) {
  scan.reset();
  assert.deepEqual(await scan.tick(),empty);
  assert(d.reads.has(example));
  const cold = scan.cost();
  scan.reset();
  const started = performance.now();
  for (let i=0;i<12;i++) {
    d.advance(5000);
    assert.deepEqual(await scan.tick(),empty);
  }
  const ms = Math.round(performance.now()-started);
  const {directory,posts} = scan.cost();
  const reads = directory+posts;
  const repeated = (cold.directory+cold.posts)*12;
  assert.equal(directory,12);
  assert.equal(posts,cold.posts);
  assert(reads*10<=repeated);
  return {role,tasks,seconds:60,cold,directory,posts,reads,repeated,ms};
}

for (const role of ['work','publish'] as const) {
  const scan = await idleScan(d,{after},undefined,role);
  console.log(JSON.stringify(await measure(role,scan,plan.task)));
}

const boundary = d.create('Direct','Start');
const posts = rows.map(row=>d.create(row.text,'!task <@'+bob+'>'));
const worker = await idleScan(d,{after:boundary,direct:true,via:undefined,publisher:undefined},async ()=>'Finished');
const selected = posts[9]!;
const result = await measure('direct',worker,selected);
worker.reset();
d.send(selected,owner,'!assign <@'+alice+'>');
assert.deepEqual(await worker.tick(),{...empty,events:[{action:'work',post:selected,used:1,count:1}]});
assert.deepEqual([...d.reads],[selected]);
console.log(JSON.stringify({...result,wakePosts:d.reads.size}));

const tag = '700000000000000001';
d.tags.push({id:tag,name:'Work'});
const start = d.create('Lead','Start');
const delegated:string[] = [];
for (const row of rows) {
  const item = await d.run(publisher,'create',row.text,'Select a color.','--request','job-'+delegated.length,
    '--tag',tag,'--inbox',owner,'--via',inboxBot,'--for',row.for);
  delegated.push(item.id);
}
const lead = await idleScan(d,{after:start,direct:true,from:undefined,publisher:undefined,tag:[tag],
  'from-bot':publisher,inbox:owner,via:inboxBot},async ()=>'Aqua');
const post = delegated[9]!;
const idle = await measure('lead',lead,post);
await d.run(publisher,'assign',post,alice);
lead.reset();
assert.deepEqual(await lead.tick(),{...empty,events:[{action:'work',post,used:1,count:1}]});
assert.deepEqual([...d.reads],[post]);
console.log(JSON.stringify({...idle,wakePosts:d.reads.size}));
