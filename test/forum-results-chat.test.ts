import { expect, setSystemTime, test } from 'bun:test';
import { MessageFlags } from 'discord.js';
import { ForumAgent } from '../src/forum-agent.js';
import { pictureChat, swatch } from './fixtures/forum-images.js';
import { forumCommand } from '../src/forum-cli.js';
import type { Respond } from '../src/forum-native.js';
import type { listenResults } from '../src/forum-results-chat.js';
import { alice, bob, carol, discord, forum, inboxBot, other, owner, publisher } from './fixtures/forum.js';
import { publishedPatch, reply } from './fixtures/forum-discussion.js';
import { reviewFixture } from './fixtures/forum-review.js';

const address = '<@'+alice+'> ';
const unexpected:Respond = async ()=>{throw new Error('Unexpected model call');};
const run = async (d:ReturnType<typeof discord>, actor:string,args:string[],respond=unexpected)=>
  await forumCommand(await d.open(actor),args,respond) as Awaited<ReturnType<typeof listenResults>>;

async function textTask() {
  const d = discord();
  const post = d.create('Compare releases','!task\nSelect one.');
  const args = ['listen','claude','--result',post,'--from',owner];
  const ask = (respond=unexpected, extra:string[]=[])=>run(d,alice,[...args,...extra],respond);
  d.send(post,owner,address+'before');
  await d.run(alice,'claim',post);
  expect((await ask()).receipts).toEqual([]);
  const done = await d.run(alice,'done',post,'The teal branch.');
  const send = (text:string,actor=owner)=>d.send(post,actor,text,reply(done.revision));
  const thread = d.posts.get(post)!.thread;
  return {...d,post,args,ask,done,sendToBot:send,thread};
}

test('only addressed questions from trusted people after completion reach the original worker',async ()=>{
  const t = await textTask();
  const {post,done,args} = t;
  const neighbor = t.create('Elsewhere','Unrelated');
  t.send(post,owner,'ignore discussion',{mentions:[{id:alice}]});
  t.sendToBot('ignore friend',other);
  t.sendToBot('ignore bot',bob);
  t.sendToBot('!cancel');
  t.sendToBot('<@'+bob+'> ignore override');
  t.send(post,owner,address+'ignore edit',{edited_timestamp:new Date().toISOString()});
  t.send(post,owner,address+'ignore cross-post',{message_reference:{channel_id:neighbor,message_id:done.revision}});
  t.send(post,owner,address+'ignore hook',{webhook_id:bob});
  t.send(post,owner,'ignore command',reply(post));
  const first = t.sendToBot('Which one?');
  const next = t.send(post,owner,address+'Why?');
  t.reads.clear();
  expect((await run(t,bob,args)).receipts).toEqual([]);
  expect((await run(t,alice,args.map(v=>v==='--result'?'--post':v))).receipts).toEqual([]);
  const result = await t.ask(async(harness,prompt)=>{
    expect(harness).toBe('claude');
    expect(prompt).toContain('Select one.');
    expect(prompt).toContain('The teal branch.');
    expect(prompt).toContain('Which one?');
    expect(prompt).not.toMatch(/ignore|before|Why/);
    return 'Use teal';
  },['--limit','1']);
  expect(result.receipts).toMatchObject([{post,input:first.id}]);
  const older = result.receipts[0]!.reply;
  const more = t.send(post,owner,'Where?',reply(older));
  const prompts:string[]=[];
  expect((await t.ask(async(_,text)=>{prompts.push(text);return 'It passed';})).receipts.map(x=>x.input)).toEqual([next.id,more.id]);
  expect(prompts[0]).toContain('Assistant — Use teal');
  expect(prompts[0]).not.toContain('Where?');
  expect(prompts[1]).toContain('It passed');
  expect((await t.ask()).receipts).toEqual([]);
  expect((await t.run(alice,'show',post)).revision).toBe(done.revision);
  expect(t.reads).toEqual(new Set([post]));
});

test('a private command from a reported plan routes the verified patch to its author and approving reviewer',async ()=>{
  await using t = await publishedPatch('Aqua');
  const {post,source,button,gate,args,home,panel,sent,approved} = t;
  expect(t.before.content).not.toContain(t.command);
  expect(home.deferred).toBe(MessageFlags.Ephemeral);
  expect(panel.allowedMentions).toEqual({parse:[]});
  expect(panel.press('Refresh')).toBe(button);
  expect(t.command).toContain('--from '+owner+' --via '+inboxBot+' --publisher '+publisher+' --wait-seconds 300 --limit 4');
  const workers = await t.ui.interact(panel.press('Workers & usage'));
  expect(workers.press('Discuss results')).toBe(button);
  const join = ['join',...args.slice(3,args.indexOf('--wait-seconds'))];
  expect(await forumCommand(await t.open(alice),join)).toMatchObject({commands:[],discussion:t.command});
  expect(await forumCommand(await t.open(carol),join)).not.toHaveProperty('discussion');
  const first = t.send(post,owner,'Author only',reply(sent.revision));
  const second = t.send(post,other,'Reviewer only',reply(approved.revision));
  t.send(post,owner,'<@'+carol+'> nothing');
  expect((await run(t,carol,args)).receipts).toEqual([]);
  expect((await run(t,bob,args)).receipts).toEqual([]);
  const author = await run(t,alice,args,async(_,prompt)=>{
    expect(prompt).toContain('+Aqua');
    expect(prompt).toContain('Author only');
    expect(prompt).not.toMatch(/Before approval|Reviewer only|nothing/);
    return 'Printed the value.';
  });
  expect(author.receipts).toMatchObject([{post,input:first.id}]);
  const review = await run(t,bob,[...args,'--by',other],async(_,prompt)=>{
    expect(prompt).toContain('+Aqua');
    expect(prompt).toContain('Checked the bytes');
    expect(prompt).toContain('Reviewer only');
    expect(prompt).not.toMatch(/Author only|Printed the value/);
    return 'Checked the line.';
  });
  expect(review.receipts).toMatchObject([{post,input:second.id}]);
  expect((await run(t,alice,args)).receipts).toEqual([]);
  expect(t.reads).toEqual(new Set([source,gate,post]));
  expect((await t.run(alice,'show',post)).approved).toEqual(approved.approved);
});

test('changed patch bytes before inference or while answering never reach Discord as a successful explanation',async ()=>{
  await using t = await publishedPatch('Gold');
  const input = t.send(t.post,owner,'Explain',reply(t.sent.revision));
  const file = t.posts.get(t.post)!.messages.find(m=>m.id===t.sent.revision)!.attachments[0]!;
  const bytes = t.files.get(file.id)!;
  t.files.set(file.id,Buffer.alloc(bytes.length));
  expect(await run(t,alice,t.args)).toMatchObject({receipts:[],unanswered:[{post:t.post,input:input.id}]});
  t.files.set(file.id,bytes);
  await expect(run(t,alice,t.args,async()=>{
    t.files.set(file.id,Buffer.alloc(bytes.length));
    return 'Stale';
  })).rejects.toThrow('digest mismatch');
  expect(t.posts.get(t.post)!.messages.at(-1)?.id).toBe(input.id);
});

test('only a question sender or the operator can withdraw a pending question and in-flight changes suppress delivery',async ()=>{
  const t = await textTask();
  const list = ['--by',other];
  const question = t.sendToBot('Keep this');
  t.send(t.post,other,'!stop',reply(question.id));
  expect((await t.ask(async()=>'Kept',list)).receipts).toMatchObject([{input:question.id}]);
  const withdrawn = t.sendToBot('Withdraw',other);
  t.send(t.post,other,'!stop',reply(withdrawn.id));
  const cancel = t.sendToBot('Cancel',other);
  expect((await t.ask(async(_,prompt)=>{
    expect(prompt).not.toContain('Withdraw');
    t.send(t.post,owner,'!stop',reply(cancel.id));
    return 'Too late';
  },list)).receipts).toEqual([]);
  expect((await t.ask(unexpected,list)).receipts).toEqual([]);
  const stale = t.sendToBot('Edit');
  await expect(t.ask(async()=>{
    stale.content='Different';
    return 'Stale';
  })).rejects.toThrow('changed');
  expect(t.posts.get(t.post)!.messages.at(-1)?.id).toBe(stale.id);
});

test('mixed scopes, invalid publishers and altered publication evidence fail closed',async ()=>{
  await using t = await publishedPatch('Green');
  const {args,post,source} = t;
  t.send(post,owner,address+'Test');
  const saved = JSON.stringify([...t.posts]);
  for (const extra of [['--post',post],['--result',post],['--after',post],['--from-bot',publisher],['--from',other],['--by',alice]])
    {await expect(run(t,alice,[...args,...extra])).rejects.toThrow();}
  await expect(run(t,alice,['listen','codex','--result',post,'--from',publisher])).rejects.toThrow('--join');
  await expect(run(t,alice,args.map(v=>v===owner?other:v))).rejects.toThrow();
  expect(JSON.stringify([...t.posts])).toBe(saved);
  await expect(run(t,alice,args,async()=>{
    t.posts.get(source)!.messages[0]!.edited_timestamp=new Date().toISOString();
    return 'Invalidated';
  })).rejects.toThrow();
  expect(t.posts.get(post)!.messages.at(-1)?.content).toBe(address+'Test');
  expect((await t.ui.interact(t.button)).content).not.toContain(t.command);
});

test('archival or locking and an untrusted owner prevent a new turn',async ()=>{
  const t = await textTask();
  t.sendToBot('Are you there?');
  t.thread.thread_metadata.archived = true;
  expect((await t.ask()).receipts).toEqual([]);
  t.thread.thread_metadata.archived = false;
  t.thread.thread_metadata.locked = true;
  expect((await t.ask()).receipts).toEqual([]);
  await expect(run(t,alice,t.args.map(v=>v===owner?other:v))).rejects.toThrow('trusted');
});

test('long text results and earlier long answers are restored from verified Discord files after a restart',async ()=>{
  const d = reviewFixture();
  try {
    const post = d.create('Report','!task\nWrite a report.');
    const work = ['work','codex','--ready','--request','report','--text','--from',owner];
    const args = ['listen','codex','--result',post,'--from',owner];
    await forumCommand(await d.open(alice),work,async()=>'A'.repeat(3200)+' last result line');
    const done = d.posts.get(post)!.messages.at(-1)!;
    const input = d.send(post,owner,'Read it',reply(done.id));
    const receipt = await run(d,alice,args,async(_,prompt)=>{
      expect(prompt).toContain('last result line');
      return 'B'.repeat(3200)+' last reply line';
    });
    expect(receipt.receipts).toMatchObject([{input:input.id}]);
    const more = d.send(post,owner,'And then?',reply(receipt.receipts[0]!.reply));
    const file = done.attachments[0]!;
    const bytes = d.files.get(file.id)!;
    d.files.set(file.id,Buffer.alloc(bytes.length));
    await expect(run(d,alice,args)).rejects.toThrow(/digest|changed|SHA/);
    d.files.set(file.id,bytes);
    expect((await run(d,alice,args,async(_,prompt)=>{
      expect(prompt).toContain('last result line');
      expect(prompt).toContain('last reply line');
      return 'Both verified';
    })).receipts).toMatchObject([{input:more.id}]);
    expect((await run(d,alice,args)).receipts).toEqual([]);
  } finally {d.cleanup();}
});

test('a release time limit ends discussion even after the report, including during a turn',async ()=>{
  await using t = await publishedPatch('Timed',true);
  const input = t.send(t.post,owner,'Still current?',reply(t.approved.revision));
  await expect(run(t,bob,t.args,async()=>{
    t.advance(300000);
    return 'Late';
  })).rejects.toThrow('time limit');
  expect(t.posts.get(t.post)!.messages.at(-1)?.id).toBe(input.id);
  expect((await run(t,bob,t.args)).receipts).toEqual([]);
  setSystemTime(new Date(t.now()));
  try { expect((await t.ui.interact(t.button)).content).not.toContain(t.command); }
  finally { setSystemTime(); }
});

test('losing the reply acknowledgement and restarting leaves one public answer and an unchanged result',async ()=>{
  const t = await textTask();
  const question = t.sendToBot('Explain this');
  const rest = t.api(alice);
  const send = rest.post;
  let writes = 0;
  rest.post = async (path,options)=>{
    writes++;
    await send(path,options);
    throw new Error('Response lost');
  };
  const worker = await ForumAgent.connect(rest,forum,t.now);
  const response = await forumCommand(worker,t.args,async()=>'Recovered');
  const messages = t.posts.get(t.post)!.messages;
  expect(response).toMatchObject({receipts:[{input:question.id,reply:messages.at(-1)!.id}]});
  expect((await t.ask()).receipts).toEqual([]);
  expect(writes).toBe(1);
  expect(messages.filter(m=>m.content==='Recovered')).toHaveLength(1);
  expect((await t.run(bob,'show',t.post)).revision).toBe(t.done.revision);
});

test('a phone image is opt-in and a withdrawal during download suppresses the model call',async ()=>{
  let withdraw: (()=>void) | undefined;
  using t = pictureChat(()=>withdraw?.());
  const post = t.create('Colors','!task\nWhich color?');
  await t.run(alice,'claim',post);
  const done = await t.run(alice,'done',post,'Blue');
  const image = t.attachment(post,'phone.png',await swatch('blue'));
  const question = t.send(post,owner,'',{...reply(done.revision),attachments:[image]});
  const args = ['listen','codex','--from',owner,'--result',post];
  await expect(run(t,alice,args)).rejects.toThrow('--images');
  expect(t.requests).toEqual([]);
  withdraw = ()=>{ t.send(post,owner,'!stop',reply(question.id)); };
  args.push('--images');
  expect((await run(t,alice,args)).receipts).toEqual([]);
  expect(t.requests).toEqual([image.id]);
  withdraw = undefined;
  const next = t.send(post,owner,'Check this',{...reply(done.revision),attachments:[image]});
  const response = await run(t,alice,args,async(_,prompt,_signal,extras)=>{
    expect(prompt).toContain('Blue');
    expect(prompt).not.toContain('fixture-secret');
    expect(extras?.pngs).toHaveLength(1);
    return 'Matches';
  });
  expect(response.receipts).toMatchObject([{input:next.id}]);
});
