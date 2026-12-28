import assert from 'node:assert/strict';
import { expect, test } from 'bun:test';
import { Routes } from 'discord.js';
import { ForumAgent } from '../src/forum-agent.js';
import { forumCommand } from '../src/forum-cli.js';
import type { Respond } from '../src/forum-native.js';
import { alice, bob, carol, discord, forum, inboxBot, other, owner, publisher } from './fixtures/forum.js';
import { proposal } from './fixtures/forum-idle.js';
import { invite } from './fixtures/forum-plan-answers.js';
import { reviewFixture } from './fixtures/forum-review.js';

test('losing the proposal interrupts both joined roles and discards late replies even after access returns',async()=>{
  const d=reviewFixture();
  try {
    const neighbor=d.create('Unrelated','!task',other);
    const f=await proposal(d,[
      {text:'Write a note',kind:'text',for:carol},{text:'Change receipt',for:alice}
    ],' at '+d.base);
    const code=f.tasks[1]!;
    await d.run(alice,'claim',code);
    const {cwd}=await d.checkout(alice,code);
    const candidate=await d.submit(code,d.patch(cwd,'receipt.txt','Aqua\n'));
    const args=['--join',...invite(f),'--once','--limit','1'];
    const work=['serve','work','codex','--text',...args];
    const review=['serve','review','claude','--base',d.base,'--by',alice,'--repo',d.second,...args];
    const turns:AbortSignal[]=[];
    const late=Promise.withResolvers<void>();
    const run:Respond=async (model,_text,signal)=>{
      assert(signal);
      turns.push(signal);
      signal.addEventListener('abort',()=>{
        if (turns.length===2 && turns.every(s=>s.aborted)) {
          d.beforeRead.delete(f.post);
          late.resolve();
        }
      });
      if (turns.length===2) {d.beforeRead.set(f.post,()=>{
        throw Object.assign(new Error('Permission lost'),{status:403});
      });}
      await late.promise;
      return model==='codex' ? 'Stale answer' : 'APPROVE\nStale verdict';
    };
    d.reads.clear();
    const [worker,reviewer]=await Promise.all([d.open(carol),d.open(bob)]);
    const ended=await Promise.allSettled([forumCommand(worker,work,run),forumCommand(reviewer,review,run)]);
    expect(ended.map(r=>r.status)).toEqual(['rejected','rejected']);
    expect(turns.map(s=>s.aborted)).toEqual([true,true]);
    const task=d.posts.get(f.task)!.messages;
    expect(task.at(-1)?.content).toStartWith('!claim ');
    expect(d.posts.get(code)!.messages.at(-1)?.id).toBe(candidate.revision);
    expect(JSON.stringify([...d.posts])).not.toContain('Stale');
    await forumCommand(await d.open(carol),work,async ()=>'Fresh note');
    await forumCommand(await d.open(bob),review,async ()=>'APPROVE\nFresh verdict');
    expect(task.filter(m=>m.content.startsWith('!claim '))).toHaveLength(1);
    expect(task.at(-1)?.content).toContain('Fresh note');
    expect((await d.run(bob,'show',code)).approved?.message).toBe(candidate.revision);
    expect(d.reads.has(neighbor)).toBe(false);
  } finally { d.cleanup(); }
},20000);

test('a confirmation edit observed by an unfinished source read wins a race with a returning answer',async()=>{
  const d=discord();
  const f=await proposal(d,[{text:'Write a note',kind:'text'}]);
  const api=d.api(alice);
  const worker=await ForumAgent.connect(api,forum,d.now);
  const get=api.get;
  const answer=Promise.withResolvers<string>();
  let active:AbortSignal|undefined;
  api.get=async (path,options)=>{
    if (active && path===Routes.channelMessages(f.post)) {
      const confirmation=d.posts.get(f.post)!.messages[1]!;
      confirmation.edited_timestamp=new Date().toISOString();
      const history=structuredClone(await get(path,options));
      delete confirmation.edited_timestamp;
      answer.resolve('Late note');
      await Bun.sleep(50);
      return history;
    }
    return get(path,options);
  };
  const result=await forumCommand(worker,['serve','work','claude','--text','--limit','1','--once',
    '--post',f.post,'--from',owner,'--via',inboxBot,'--publisher',publisher],async (_model,_prompt,signal)=>{
    active=signal;
    return answer.promise;
  });
  expect(active?.aborted).toBe(true);
  expect(result).toEqual({events:[],unavailable:[f.post],suspended:[]});
  expect(d.posts.get(f.task)!.messages.at(-1)?.content).toStartWith('!claim ');
},15000);
