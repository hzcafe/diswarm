import { expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { forumCommand } from '../src/forum-cli.js';
import { prerequisiteEvidence } from '../src/forum-evidence.js';
import type { Respond } from '../src/forum-native.js';
import { alice, bob, carol, discord, inboxBot, other, owner, publisher } from './fixtures/forum.js';
import { proposal } from './fixtures/forum-idle.js';
import { preview } from './fixtures/forum-plan-answers.js';
import { reviewFixture } from './fixtures/forum-review.js';

const note = 'Decision recorded.';
const patch = JSON.stringify({files:[{path:'receipt.txt',text:'First frame\n'}]});
const approve = async ()=>'APPROVE\nThe receipt matches.';
const never: Respond = async ()=>{throw new Error('Unexpected inference');};

async function mixed() {
  const d=reviewFixture();
  try {
    const {task,plan,tasks,release}=await proposal(d,[{text:'Pick',key:'pick',kind:'text'},
      {text:'Implement',needs:['pick']}],' at '+d.base);
    const child=tasks[1]!;
    const {example,question,answer}=await preview(d,task);
    await d.run(alice,'done',task,note);
    const prior=d.posts.get(task)!;
    const reply=prior.messages.find(m=>m.id===answer)!;
    prior.thread.thread_metadata.archived=true;
    const args=['--ready','--post',child,'--from',publisher,'--base',d.base];
    const work=async(respond:Respond)=>forumCommand(await d.open(carol),['work','codex',...args,
      '--request','build','--path','receipt.txt','--reviewer',bob,...d.repo],respond);
    const review=async(respond:Respond)=>forumCommand(await d.open(bob),['review','claude',...args,
      '--by',carol,'--repo',d.second],respond);
    const combined=()=>d.run(bob,'checkout','--plan',plan,'--after',release,'--from',publisher,
      '--base',d.base,'--repo',d.second,'--output',d.output);
    const messages=d.posts.get(child)!.messages;
    return {...d,task,child,question,answer,example,reply,work,review,combined,messages,[Symbol.dispose]:d.cleanup};
  } catch(error) { d.cleanup(); throw error; }
}

test('a different writer sees only direct, credited answers across archived posts, without a discovery scan',async()=>{
  const d=discord();
  const {task,tasks,plan}=await proposal(d,[{text:'Choose',key:'a'},{text:'Elsewhere'},
    {text:'Write',key:'b',needs:['a']},{text:'Publish',needs:['b']}]);
  const sibling=tasks[1]!; const child=tasks[2]!; const downstream=tasks[3]!;
  const {answer,question}=await preview(d,task);
  d.send(task,other,'Private commentary');
  d.send(task,publisher,'!clarify Forged',{message_reference:{message_id:question}});
  await d.run(alice,'done',task,note);
  await preview(d,sibling,'Full GIF');
  await d.run(alice,'done',sibling,'Unrelated decision');
  d.posts.get(task)!.thread.thread_metadata.archived=true;
  d.reads.clear();
  const visible=(await d.run(bob,'show',child)).prerequisiteDecisions;
  expect(visible).toMatchObject({items:[{post:task,question,asker:alice,text:'Which GIF preview?',
    answer:{id:answer,text:'First frame',member:owner,creator:publisher,author:inboxBot}}],omitted:0,unavailable:0});
  expect((await d.run(bob,'history',child,child)).prerequisiteDecisions).toBeUndefined();
  const write=async(post:string,respond:Respond)=>forumCommand(await d.open(bob),['work','claude','--text',
    '--ready','--request',post,'--post',post,'--from',publisher],respond);
  await write(child,async(_,prompt)=>{
    expect(prompt).not.toMatch(/Forged|Private commentary|Sample for review|Full GIF|Unrelated decision/);
    expect(JSON.parse(prompt.split('\n').at(-1)!).prerequisiteDecisions).toEqual(visible);
    return 'Ready to publish';
  });
  expect(d.reads).toEqual(new Set([child,task,plan]));
  await write(downstream,async(_,prompt)=>{
    expect(prompt).toContain('Ready to publish');
    expect(prompt).not.toMatch(/First frame|Which GIF preview|prerequisiteDecisions/);
    return 'Published';
  });
});

test('the author, restarted reviewer and fresh checkout agree on the selected reply without copying its text to the submission',async()=>{
  using d=await mixed();
  const expected=(await d.run(carol,'show',d.child)).prerequisiteDecisions!;
  expect(expected.items[0]?.answer.id).toBe(d.answer);
  const check=(prompt:string)=>expect(JSON.parse(prompt.split('\n').at(-1)!).prerequisiteDecisions).toEqual(expected);
  await d.work(async(_,prompt)=>{check(prompt);return patch;});
  const submitted=d.messages.at(-1)!;
  expect(submitted.content).toContain('Decisions SHA-256 `'+expected.version+'`');
  expect(submitted.content).not.toContain('First frame');
  d.posts.get(d.task)!.thread.thread_metadata.archived=false;
  d.send(d.task,other,'Unrelated later discussion');
  expect((await d.checkout(bob,d.child)).prerequisiteDecisions).toEqual(expected);
  await d.review(async(_,prompt)=>{check(prompt);return approve();});
  expect((await d.checkout(alice,d.child)).prerequisiteDecisions).toEqual(expected);
  expect(readFileSync(join((await d.combined()).cwd,'receipt.txt'),'utf8')).toBe('First frame\n');
});

test('cited evidence changing during inference blocks both roles and a restored source permits a retry',async()=>{
  using d=await mixed();
  const prior=d.example.content;
  const count=d.messages.length;
  await expect(d.work(async()=>{d.example.content='Edited';return patch;})).rejects.toThrow('changed');
  expect(d.messages).toHaveLength(count+1);
  expect(d.messages.at(-1)?.content).toStartWith('!claim');
  const decisions=(await d.run(bob,'show',d.child)).prerequisiteDecisions;
  expect(decisions).toMatchObject({unavailable:1,items:[]});
  expect(JSON.stringify(decisions)).not.toContain('First frame');
  d.example.content=prior;
  await d.work(async()=>patch);
  await expect(d.review(async()=>{d.example.content='Changed again';return approve();})).rejects.toThrow(/changed/i);
  expect(d.messages).toHaveLength(count+2);
  d.example.content=prior;
  await d.review(approve);
  expect((await d.run(alice,'show',d.child)).state).toBe('done');
});

test('a changed answer invalidates manual acceptance, independent review, downstream checkout and integration',async()=>{
  using d=await mixed();
  await d.work(async()=>patch);
  const entry=d.messages.at(-1)!;
  const original=d.reply.content;
  d.reply.content=original.replace('First frame','Full GIF');
  await expect(d.review(never)).rejects.toThrow(/results changed/i);
  await expect(d.accept(d.child,entry.id)).rejects.toThrow(/results changed/i);
  await expect(d.checkout(bob,d.child)).rejects.toThrow(/results changed/i);
  expect(d.messages.at(-1)).toBe(entry);
  d.reply.content=original;
  await d.review(approve);
  const downstream=await d.code(d.child);
  d.example.content='Edited';
  const before=readdirSync(d.output);
  await expect(d.checkout(bob,downstream)).rejects.toThrow(/results changed/i);
  await expect(d.combined()).rejects.toThrow(/results changed/i);
  expect(readdirSync(d.output)).toEqual(before);
});

test('a legacy candidate is reviewed with its original results and cannot imply a decision binding',async()=>{
  using d=await mixed();
  await d.work(async()=>patch);
  const entry=d.messages.at(-1)!;
  const submitted=entry.content;
  entry.content=submitted.replace(/\n-# Results SHA-256 [^\n]+/,'');
  await expect(d.checkout(bob,d.child)).rejects.toThrow('Missing prerequisite results');
  entry.content=submitted.split('\n-# Decisions SHA-256')[0]!;
  expect((await d.run(bob,'show',d.child)).prerequisiteDecisions).toBeUndefined();
  await d.review(async(_,prompt)=>{
    expect(prompt).toContain(note);
    const data=JSON.parse(prompt.split('\n').at(-1)!);
    expect(data.patch).toContain('First frame');
    expect(data.prerequisiteDecisions).toBeUndefined();
    expect(prompt).not.toContain(d.answer);
    return approve();
  });
  expect((await d.checkout(alice,d.child)).prerequisiteDecisions).toBeUndefined();
});

test('answers never cross plan, publisher or Inbox identity and an unreadable edge exposes no partial record',async()=>{
  using d=await mixed();
  const read=(await d.open(bob)).snapshot();
  const parent=await read(d.task); const child=await read(d.child);
  const local={...child.task};
  const parents=[parent];
  expect(prerequisiteEvidence(parents,child).prerequisiteDecisions?.items).toHaveLength(1);
  for(const task of [{...local,plan:other},{...local,plan:undefined},{...local,inboxFor:other},{...local,inboxBot:other}])
    {expect(prerequisiteEvidence(parents,{...child,task}).prerequisiteDecisions).toBeUndefined();}
  expect(prerequisiteEvidence(parents,{...child,thread:{...child.thread,owner_id:other}}).prerequisiteDecisions).toBeUndefined();
  expect(prerequisiteEvidence([...parents,undefined],child).prerequisiteDecisions).toBeUndefined();
  const before=[...d.messages];
  d.beforeRead.set(d.task,()=>{throw Object.assign(new Error('Denied'),{status:403});});
  expect((await d.run(carol,'show',d.child)).prerequisiteDecisions).toBeUndefined();
  await expect(d.work(never)).rejects.toThrow('No ready task');
  expect(d.messages).toEqual(before);
});

test('one bounded excerpt covers multiple prerequisite posts and rechecks an older answer outside it',async()=>{
  const d=discord();
  const {tasks}=await proposal(d,[{text:'First',key:'a'},{text:'Second',key:'b'},{text:'Write',needs:['a','b']}]);
  const [left,right,child]=tasks as [string,string,string];
  const {example}=await preview(d,left);
  await preview(d,right,'Full GIF');
  for (let i=0;i<9;i++) {
    const post=i%2===0 ? left : right;
    const question=await d.run(alice,'block',post,'Option '+i+'?');
    d.send(post,inboxBot,'!clarify <@'+owner+'> via Inbox\nSelected '+i,{message_reference:{message_id:question.revision}});
  }
  for(const post of [left,right]) await d.run(alice,'done',post,note);
  const current=(await d.run(carol,'show',child)).prerequisiteDecisions!;
  expect(current.items).toHaveLength(8);
  expect(current.items.slice(0,2).map(item=>item.post)).toEqual([left,right]);
  expect(current.omitted).toBe(3);
  const listener=await d.open(bob);
  await expect(forumCommand(listener,['work','codex','--text','--ready','--request','write','--post',child,
    '--from',publisher],async(_,prompt)=>{
    expect(prompt).toContain('Selected 8');
    expect(prompt).not.toMatch(/Full GIF|First frame|Selected 0/);
    example.content='Edited hidden source';
    return 'Stale answer';
  })).rejects.toThrow(/changed/i);
  expect(d.posts.get(child)!.messages.at(-1)?.content).toStartWith('!claim');
});
