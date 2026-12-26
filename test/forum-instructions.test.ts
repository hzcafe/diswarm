import { expect, test } from 'bun:test';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { alice, bob, other, owner } from './fixtures/forum.js';
import { briefFixture } from './fixtures/forum-brief.js';

const patch = JSON.stringify({ files:[{ path:'receipt.txt', text:'Aqua\n' }] });
const never = async () => { throw new Error('Unexpected review turn'); };
const stale = 'guidance differs';

test('review follows the original instructions and title while later clarifications remain visible', async () => {
  using d = briefFixture();
  const first = d.send(d.post,owner,'Only write Aqua.');
  const note = d.send(d.post,bob,'One line.');
  const ignored = d.send(d.post,other,'Outside');
  const spoof = d.send(d.post,owner,'Fake',{webhook_id:other});
  await d.work(async (_,prompt)=>{
    expect(prompt).toContain(first.content);
    expect(prompt).toContain(note.content);
    expect(prompt).not.toMatch(/Outside|Fake/);
    return patch;
  });
  const submission=d.messages.at(-1)!;
  expect(submission.content).toMatch(/\n-# Guidance SHA-256 v2 `[a-f0-9]{64}`$/);
  expect(submission.content).not.toContain(first.content);
  const saved=submission.content;
  first.content='Only write Red.';
  await expect(d.review(never)).rejects.toThrow(stale);
  await expect(d.accept(d.post,submission.id)).rejects.toThrow(stale);
  first.content='Only write Aqua.';
  first.edited_timestamp=new Date().toISOString();
  await expect(d.checkout(bob,d.post)).rejects.toThrow(stale);
  delete first.edited_timestamp;
  const index=d.messages.indexOf(note);
  d.messages.splice(index,1);
  await expect(d.review(never)).rejects.toThrow(stale);
  d.messages.splice(index,0,note);
  const {thread}=d.posts.get(d.post)!;
  const name=thread.name;
  thread.name='Revised task';
  await expect(d.review(never)).rejects.toThrow(stale);
  thread.name=name;
  for (const suffix of ['x',saved.slice(saved.indexOf('\n'))]) {
    submission.content=saved+suffix;
    await expect(d.accept(d.post,submission.id)).rejects.toThrow(stale);
  }
  submission.content=saved;
  ignored.content=spoof.content='Still outside';
  d.send(d.post,owner,'Confirm that the case matches.');
  await d.review(async (_,prompt)=>{
    expect(prompt).toContain(first.content);
    expect(prompt).toContain('Confirm that the case matches.');
    expect(prompt).not.toContain('Still outside');
    return 'APPROVE\nExact case.';
  });
  expect((await d.run(bob,'show',d.post)).approved?.message).toBe(submission.id);
});

test('a changed instruction blocks approved and dependent checkouts, including a change during download', async () => {
  using d = briefFixture();
  const note=d.send(d.post,owner,'Only write Aqua.');
  await d.work(async ()=>patch);
  const id=d.messages.at(-1)!.id;
  await d.accept(d.post,id);
  const child=await d.code(d.post);
  let reads=0;
  d.beforeRead.set(d.post,()=>{
    if (++reads===2) note.content='Only write Red.';
  });
  await expect(d.checkout(bob,child)).rejects.toThrow('evidence changed');
  d.beforeRead.clear();
  await expect(d.checkout(bob,d.post)).rejects.toThrow(stale);
  await expect(d.checkout(bob,child)).rejects.toThrow(stale);
  expect(readdirSync(d.output)).toEqual([]);
  note.content='Only write Aqua.';
  const result=await d.checkout(bob,child);
  expect(await Bun.file(join(result.cwd,'receipt.txt')).text()).toBe('Aqua\n');
  expect(result.prerequisites[0]?.message).toBe(id);
});

test('manual submission rechecks before sending and a stale candidate can be rejected and replaced',async()=>{
  using d=briefFixture();
  const note=d.send(d.post,owner,'Use Aqua');
  await d.run(alice,'claim',d.post);
  const {cwd}=await d.checkout(alice,d.post);
  const file=d.patch(cwd,'receipt.txt','Aqua\n');
  let reads=0;
  d.beforeRead.set(d.post,()=>{ if (++reads===2) note.content='Use Red'; });
  await expect(d.submit(d.post,file)).rejects.toThrow('instructions changed');
  d.beforeRead.clear();
  expect(d.files.size).toBe(0);
  note.content='Use Aqua';
  const sent=await d.submit(d.post,file);
  note.content='Use Red';
  await expect(d.accept(d.post,sent.revision)).rejects.toThrow(stale);
  await d.run(bob,'reject',d.post,sent.revision,'Instructions changed');
  const fresh=await d.submit(d.post,d.patch(cwd,'receipt.txt','Red\n'));
  await d.accept(d.post,fresh.revision);
  const verified=await d.checkout(bob,d.post);
  expect(await Bun.file(join(verified.cwd,'receipt.txt')).text()).toBe('Red\n');
});
