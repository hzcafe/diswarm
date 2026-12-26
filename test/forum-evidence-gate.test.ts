import { expect, test } from 'bun:test';
import { forumCommand } from '../src/forum-cli.js';
import { alice, bob, carol, discord, inboxBot, other, owner, publisher } from './fixtures/forum.js';
import { briefFixture } from './fixtures/forum-brief.js';
import { proposal } from './fixtures/forum-idle.js';
import { phone } from './fixtures/forum-phone.js';
import { invite, settings } from './fixtures/forum-plan-answers.js';
import { reviewFixture } from './fixtures/forum-review.js';

const direct = {scope:'patch',reason:'instructions'} as const;
const inherited = {scope:'dependency',reason:'instructions'} as const;
const patch = async () => JSON.stringify({files:[{path:'receipt.txt',text:'Aqua\n'}]});

test('changed instructions stop new work even through a completed text task, without rewriting receipts',async()=>{
  using d = briefFixture();
  const note = d.send(d.post,owner,'Write only Aqua.');
  await d.work(patch);
  const receipt = await d.accept(d.post,d.messages.at(-1)!.id);
  const middle = d.create('Read it','!task after <#'+d.post+'>\nRead the patch.');
  await d.run(carol,'claim',middle);
  const read = await d.run(carol,'done',middle,'Aqua');
  const child = d.create('Announce','!task after <#'+middle+'>\nAnnounce the reviewed patch.');
  const neighbor = d.create('Unrelated','Private',other);
  const args = ['work','codex','--text','--ready','--post',child,'--from',owner,'--request','announce','--limit','1'];
  let calls = 0;
  const work = async()=>forumCommand(await d.open(carol),args,async()=>{calls++;return 'Shipped.';});
  expect((await d.run(carol,'show',child)).state).toBe('ready');
  const original = note.content;
  note.content = 'Write Red.';
  const snapshot = JSON.stringify([...d.posts]);
  expect(await d.run(bob,'show',d.post)).toMatchObject({state:'done',revision:receipt.revision,evidenceIssue:direct});
  expect(await d.run(bob,'show',middle)).toMatchObject({state:'done',revision:read.revision,evidenceIssue:inherited});
  expect(await d.run(bob,'show',child)).toMatchObject({state:'waiting',waitingFor:[middle],evidenceIssue:inherited});
  expect(await work()).toMatchObject({receipts:[],reason:'idle',used:0});
  expect(calls).toBe(0);
  expect(JSON.stringify([...d.posts])).toBe(snapshot);
  note.content = original;
  expect(await work()).toMatchObject({receipts:[{post:child,state:'done'}],used:1});
  expect(await work()).toMatchObject({receipts:[],used:1});
  expect(calls).toBe(1);
  expect(d.reads.has(neighbor)).toBeFalse();
});

test('a worker can release a stale lease and the creator can redirect the task to a verified prerequisite',async()=>{
  using d = briefFixture();
  const note = d.send(d.post,owner,'Write only Aqua.');
  await d.work(patch);
  await d.accept(d.post,d.messages.at(-1)!.id);
  const replacement = d.create('Replacement','!task\nConfirm the colour.');
  await d.run(bob,'claim',replacement);
  await d.run(bob,'done',replacement,'Aqua');
  const child = d.create('Send','!task after <#'+d.post+'>\nAnnounce it.');
  const held = await d.run(carol,'claim',child,'--lease-seconds','120');
  const claim = ['--claim',held.lease!.id];
  note.content = 'Red';
  for (const [command,...args] of [['done',child,'Shipped'],['renew',child],['block',child,'Okay?']] as const)
    {await expect(d.run(carol,command,...args,...claim)).rejects.toThrow('guidance differs');}
  expect(d.posts.get(child)!.messages).toHaveLength(2);
  await d.run(carol,'release',child,...claim);
  await expect(d.run(carol,'claim',child)).rejects.toThrow('guidance differs');
  await d.run(owner,'needs',child,'--needs',replacement);
  expect((await d.run(carol,'claim',child)).state).toBe('claimed');
  expect((await d.run(carol,'done',child,'Shipped')).state).toBe('done');
});

test('a stale patch does not starve a second review and can still be rejected and resubmitted',async()=>{
  using d = briefFixture();
  const note = d.send(d.post,owner,'Write only Aqua.');
  await d.work(patch);
  const stale = d.messages.at(-1)!.id;
  note.content = 'Write Red.';
  const otherPost = d.create('Another','!task at '+d.base+'\nWrite Aqua.');
  await d.run(alice,'claim',otherPost);
  const {cwd} = await d.checkout(alice,otherPost);
  await d.submit(otherPost,d.patch(cwd,'receipt.txt','Aqua\n'));
  const args = ['review','claude','--ready','--from',owner,'--base',d.base,'--by',alice,'--repo',d.second,'--limit','2'];
  let calls = 0;
  const reviewed = await forumCommand(await d.open(bob),args,async()=>{calls++;return 'APPROVE\nChecked the patch.';});
  expect(reviewed).toMatchObject({reason:'idle',receipts:[{post:otherPost,state:'done'}]});
  expect(calls).toBe(1);
  expect(d.messages.at(-1)!.id).toBe(stale);
  await d.run(bob,'reject',d.post,stale,'Please update the patch.');
  const current = await d.run(alice,'show',d.post);
  expect(current.evidenceIssue).toBeUndefined();
  expect(current.state).toBe('ready');
  await d.run(alice,'claim',d.post);
  const next = await d.checkout(alice,d.post);
  const revised = await d.submit(d.post,d.patch(next.cwd,'receipt.txt','Red\n'));
  expect((await d.accept(d.post,revised.revision)).state).toBe('done');
});

async function approve(d: ReturnType<typeof reviewFixture>, task:string) {
  const note = d.send(task,publisher,'Write only Aqua.');
  await d.run(alice,'claim',task);
  const {cwd} = await d.checkout(alice,task);
  const submission = await d.submit(task,d.patch(cwd,'receipt.txt','Aqua\n'));
  await d.accept(task,submission.revision);
  return {note,submission};
}

test('a phone highlights the affected patch and its waiting child while separate work stays ready',async()=>{
  const d = reviewFixture();
  try {
    const neighbor = d.create('Unrelated','Hidden',other);
    const plan = await proposal(d,[{text:'Implement',key:'code'},{text:'Announce',kind:'text',needs:['code']},
      {text:'Independent',kind:'text'}],' at '+d.base+' with controls');
    const {task,post} = plan;
    const {note,submission} = await approve(d,task);
    const original = note.content;
    note.content = 'Red';
    const snapshot = JSON.stringify([...d.posts]);
    const status = await d.run(bob,'plan',plan.plan);
    expect(status).toMatchObject({done:1,approved:1,evidenceIssues:2,queue:{counts:{ready:1,waiting:2,review:0}}});
    expect(status.tasks.map(t=>t.evidenceIssue)).toEqual([direct,inherited,undefined]);
    const child = status.tasks[1]!.id;
    const joined = await d.run(bob,'join',...invite(plan));
    expect(joined).toMatchObject({tasks:[{evidenceIssue:direct},{post:child,evidenceIssue:inherited},{post:status.tasks[2]!.id}]});
    await using ui = phone(d,{...settings,channelId:post});
    const page = await ui.interact('plan');
    const focus = await ui.interact(page.press('Needs attention'));
    expect(focus.content).toContain('Instructions changed');
    expect(focus.content).toContain('Approved by');
    expect(focus.content).toContain('Restore evidence or replan');
    expect(focus.content).toContain('Waiting for #1');
    expect(focus.content).not.toContain('Independent');
    expect(focus.buttons.find(b=>b.label==='Open 1')?.url).toEndWith('/'+task+'/'+submission.revision);
    const queue = await ui.interact(page.press('Work queue'));
    const waiting = await ui.interact(queue.press('Waiting 2'));
    expect(waiting.content).toContain('Check evidence');
    expect(waiting.content).toContain('Check prerequisite');
    expect(waiting.content).not.toContain('Independent');
    expect(JSON.stringify([...d.posts])).toBe(snapshot);
    note.content = original;
    const refreshed = await ui.interact(focus.press('Refresh'));
    expect(refreshed.content).toContain('Nothing needs attention');
    expect(d.reads.has(neighbor)).toBeFalse();
    expect((await d.run(carol,'claim',child)).state).toBe('claimed');
  } finally {d.cleanup();}
});

test('the phone retires an unverifiable report until the original evidence is readable again',async()=>{
  const d = reviewFixture();
  try {
    const {task,post} = await proposal(d,[{text:'Implement'}],' at '+d.base);
    const {note} = await approve(d,task);
    const args = ['report','--post',post,'--from',owner,'--via',inboxBot,'--base',d.base,...d.repo];
    const report = async()=>forumCommand(await d.open(publisher),args);
    const original = await report();
    await using ui = phone(d,{...settings,channelId:post});
    const page = await ui.interact('plan');
    const link = page.buttons.find(b=>b.label==='View report')?.url;
    expect(link).toBeTruthy();
    const before = JSON.stringify([...d.posts]);
    const messages = d.posts.get(task)!.messages;
    const index = messages.indexOf(note);
    messages.splice(index,1);
    const stale = await ui.interact(page.press('Refresh'));
    expect(stale.content).toContain('Could not verify');
    expect(stale.content).toContain('Check evidence');
    expect(stale.buttons.map(b=>b.label)).not.toContain('View report');
    expect(stale.buttons.map(b=>b.label)).not.toContain('Discuss results');
    await expect(report()).rejects.toThrow();
    messages.splice(index,0,note);
    expect(await report()).toEqual(original);
    const restored = await ui.interact(stale.press('Refresh'));
    expect(restored.buttons.find(b=>b.label==='View report')?.url).toBe(link);
    expect(JSON.stringify([...d.posts])).toBe(before);
  } finally {d.cleanup();}
});

test('acknowledged activity flags lost and restored evidence once even for the original approver',async()=>{
  using d = briefFixture();
  const note = d.send(d.post,owner,'Write only Aqua.');
  await d.work(patch);
  const approval = await d.accept(d.post,d.messages.at(-1)!.id);
  for (const actor of [owner,bob]) {
    const state = ['--state',d.dir+'/'+actor+'.sqlite'];
    const read = async()=>{
      const page = await d.run(actor,'activity',...state);
      if (page.receipt) await d.run(actor,'ack',page.receipt,...state);
      return page.items.filter(item=>item.reason==='task');
    };
    const original = note.content;
    await read();
    expect(await read()).toEqual([]);
    note.content = 'Write Red.';
    expect(await read()).toMatchObject([{post:d.post,id:approval.revision,task:{state:'done',evidenceIssue:direct}}]);
    expect(await read()).toEqual([]);
    note.content = original;
    const restored = await read();
    expect(restored).toMatchObject([{post:d.post,id:approval.revision,task:{state:'done'}}]);
    expect(restored[0]!.task!.evidenceIssue).toBeUndefined();
    expect(await read()).toEqual([]);
  }
});

test('a lost writing instruction retires its report and the phone links back to the completed answer',async()=>{
  const d=discord();
  const plan=await proposal(d,[{text:'Choose a colour'}]);
  const {post,task}=plan;
  const note=d.send(task,publisher,'Choose Aqua.');
  const args=['work','codex','--text','--ready','--from',publisher,'--post',task,'--request','first'];
  await forumCommand(await d.open(alice),args,async()=>'Aqua');
  const reply=d.posts.get(task)!.messages.at(-1)!;
  const report=()=>d.run(publisher,'report','--post',post,'--from',owner,'--via',inboxBot);
  const original=await report();
  const join=()=>d.run(bob,'join',...invite(plan));
  const joined=await join();
  await using ui=phone(d,{...settings,channelId:post});
  const page=await ui.interact('plan');
  expect(page.buttons.some(b=>b.label==='View report')).toBeTrue();
  const history=d.posts.get(task)!.messages;
  const index=history.indexOf(note);
  history.splice(index,1);
  const before=JSON.stringify([...d.posts]);
  await expect(report()).rejects.toThrow('inputs to the written answer changed');
  await expect(join()).rejects.toThrow('Plan published message link');
  expect(await d.run(bob,'show',task)).toMatchObject({state:'done',evidenceIssue:{scope:'writing',reason:'inputs'}});
  const stale=await ui.interact(page.press('Refresh'));
  expect(stale.buttons.map(b=>b.label)).not.toContain('View report');
  expect(stale.buttons.map(b=>b.label)).not.toContain('Discuss results');
  const focus=await ui.interact(stale.press('Needs attention'));
  expect(focus.content).toContain('Answer inputs changed');
  expect(focus.buttons.find(b=>b.label==='Open 1')?.url).toEndWith('/'+task+'/'+reply.id);
  expect(JSON.stringify([...d.posts])).toBe(before);
  history.splice(index,0,note);
  expect(await report()).toEqual(original);
  expect(await join()).toEqual(joined);
});
