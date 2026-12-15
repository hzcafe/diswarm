import assert from 'node:assert/strict';
import { discord, bob } from '../test/fixtures/forum.js';
import { idleScan, proposal } from '../test/fixtures/forum-idle.js';

const d = discord();
const after = d.create('Anchor','Start');
const tasks = 32;
const rows = Array.from({length:tasks},(_,i)=>({text:'Item '+i,for:bob}));
const plan = await proposal(d,rows);
const empty = {events:[],unavailable:[],suspended:[]};
for (const role of ['work','publish'] as const) {
  const scan = await idleScan(d,{after},undefined,role);
  scan.reset();
  assert.deepEqual(await scan.tick(),empty);
  assert(d.reads.has(plan.task));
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
  console.log(JSON.stringify({role,tasks,seconds:60,cold,directory,posts,reads,repeated,ms}));
}
