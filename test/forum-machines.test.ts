import { expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Routes } from 'discord.js';
import { alice, bob, carol, inboxBot, other, owner, publisher } from './fixtures/forum.js';
import { forumLab, machine, once } from './fixtures/forum-lab.js';
import { git, reviewFixture } from './fixtures/forum-review.js';

test('separate CLI checkouts carry approved bytes through Discord after the author dies during submission', async () => {
  const d = reviewFixture();
  try {
    await using lab = forumLab(d);
    const neighbor = d.create('Unrelated', '!task', other);
    const make = (name:string, actor:string) => machine(lab, join(d.dir, name), actor, {source:d.seed});
    const origin = make('publisher', publisher); const author = make('author', alice); const reviewer = make('reviewer', bob);
    const { id:post } = await once(origin, ['create', 'Fix', 'Update receipt.txt', '--base', d.base, '--for', alice]);
    await once(author, ['claim', post]);
    const { cwd } = await once(author, ['checkout', post, '--output', author.dir, '--repo', author.repo]);
    const file = d.patch(cwd, 'receipt.txt', Buffer.from('accepted\n'));
    lab.faults.set(alice, '!submit');
    await using lost = author.run(['submit', post, bob, '--file', file, '--repo', author.repo]);
    const exit = await lost.result;
    expect(exit.code,exit.err).toBe(77);
    expect(exit.out).toBe('');
    const replacement = make('replacement',alice);
    const pending = await once(replacement,['show',post]);
    expect(pending.state).toBe('review');
    const fileId = pending.messages.at(-1).files[0].id;
    const checkout = ['checkout',post,'--repo',reviewer.repo,'--output',reviewer.dir];
    lab.corrupt.add(fileId);
    await using refused = reviewer.run(checkout);
    const denial = await refused.result;
    expect(denial.code).not.toBe(0);
    expect(denial.out).toBe('');
    expect(denial.err).toContain('Discord patch digest mismatch');
    expect(lab.downloads.at(-1)).toEqual({actor:bob,post,file:fileId});
    expect((await once(replacement,['show',post])).state).toBe('review');
    lab.corrupt.clear();
    const inspected = await once(reviewer,checkout);
    expect(inspected.sha256).toBe(pending.review.hash);
    expect(await Bun.file(join(inspected.cwd,'receipt.txt')).text()).toBe('accepted\n');
    const decision = ['accept',post,inspected.reviewId,'Verified the file','--repo',reviewer.repo];
    await once(reviewer,decision);
    const {id:next} = await once(origin, ['create', 'Follow up', 'Check receipt.txt', '--base', d.base, '--needs', post, '--for', carol]);
    const dependent = make('dependent',carol);
    await once(dependent,['claim',next]);
    const checked = await once(dependent,['checkout',next,'--repo',dependent.repo,'--output',dependent.dir]);
    expect(checked.prerequisites).toEqual([{task:post,message:pending.review.message,sha256:pending.review.hash}]);
    expect(await Bun.file(join(checked.cwd,'receipt.txt')).text()).toBe('accepted\n');
    expect(git(dependent.repo,'status','--porcelain').length).toBe(0);
    expect(lab.writes.filter(w => w.command === '!submit')).toHaveLength(1);
    expect(lab.writes.filter(w => w.command === '!accept')).toHaveLength(1);
    expect(lab.reads.has(neighbor)).toBe(false);
    expect(lab.errors).toEqual([]);
  } finally { d.cleanup(); }
}, 90_000);

test('a worker provisioned with another bot’s token cannot claim an assigned task', async () => {
  const d = reviewFixture();
  try {
    await using lab = forumLab(d);
    const host = machine(lab, join(d.dir,'misconfigured'), alice, {source:d.seed});
    writeFileSync(join(host.dir,'bot'),lab.token(bob));
    const {id} = await d.run(publisher,'create','Fix','Update receipt.txt','--base',d.base,'--for',alice);
    await using attempt = host.run(['claim',id]);
    const {code,err} = await attempt.result;
    expect(code).not.toBe(0);
    expect(err).toContain('Unexpected worker bot identity');
    expect(lab.reads.size).toBe(0);
    expect(lab.writes).toHaveLength(0);
    expect(lab.errors).toEqual([]);
  } finally { d.cleanup(); }
}, 30_000);

test('only a continuous CLI retries startup reads and a shutdown ends its wait',async()=>{
  const d=reviewFixture();
  try {
    const after=d.create('Before','Private',other);
    let status=503; let attempts=0;
    await using lab=forumLab(d,(_,path)=>{
      if(path!==Routes.user('@me')) return undefined;
      attempts++;
      return status || undefined;
    });
    const host=machine(lab,join(d.dir,'listener'),publisher,{source:d.seed});
    const command=['serve','publish','--after',after,'--from',owner,'--via',inboxBot];
    await using single=host.run([...command,'--once']);
    expect((await single.result).code).not.toBe(0);
    expect(attempts).toBe(1);
    status=403;
    await using denied=host.run(command);
    expect((await denied.result).code).not.toBe(0);
    expect(attempts).toBe(2);
    status=503;
    await using worker=host.run(command);
    const wait=async(until:()=>boolean)=>{
      const end=Date.now()+12000;
      while(!until() && Date.now()<end && worker.child.exitCode===null) await Bun.sleep(25);
      expect(until()).toBeTrue();
    };
    await wait(()=>attempts===3);
    status=0;
    await wait(()=>lab.directories.has(publisher));
    expect(attempts).toBe(4);
    worker.stop();
    const exit=await worker.result;
    expect(exit.code).toBe(143);
    expect(exit.err).toContain('"role":"connect","readFailed":true');
    expect(exit.err).not.toContain('fixture-');
    expect(lab.writes).toHaveLength(0);
    expect(lab.reads.has(after)).toBeFalse();
    expect(lab.errors).toEqual([]);
  } finally {d.cleanup();}
},30000);
