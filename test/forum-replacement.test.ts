import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { forumCommand } from '../src/forum-cli.js';
import { managementReceipt } from '../src/forum-management.js';
import { alice, bob, carol, inboxBot, other, owner, publisher } from './fixtures/forum.js';
import { phone } from './fixtures/forum-phone.js';
import { reviewFixture } from './fixtures/forum-review.js';

const named = ' workers '+alice+' reviewers '+bob+' '+carol;
const settings = {bot:inboxBot,allowAnswers:true,forumQuestionOwners:{[publisher]:owner},forumPlanPublishers:[publisher]};
const change = 'Change reviewer';
const next = (bot:string) => '!reviewer <@'+bot+'>';
const choices = (n:number) => 'Reviewer '+n;

async function setup(team=named) {
  const d = reviewFixture();
  const source = d.create('Plan test','!plan <@'+publisher+'> at '+d.base+' with controls'+team+'\n'+
    '[{"key":"fix","text":"Change to aqua"},{"text":"Use receipt","needs":["fix"]}]');
  const options = {...settings,channelId:source};
  const ui = phone(d,options);
  const proposal = await ui.interact('plan');
  await ui.interact(proposal.press('Confirm publication'));
  const route = ['--from',owner,'--via',inboxBot,'--post',source];
  await forumCommand(await d.open(publisher),['publish',...route]);
  const [gate,post,child] = [...d.posts.keys()].slice(1);
  if (!gate || !post || !child) throw new Error();
  const menu = async ()=>ui.interact((await ui.interact('plan')).press('Manage 1'));
  const picker = async ()=>ui.interact((await menu()).press(change));
  const preview = async ()=>ui.interact((await picker()).press(choices(1)));
  const show = ()=>d.run(carol,'show',post);
  const snapshot = ()=>JSON.stringify([...d.posts]);
  const submit = async ()=>{
    await d.run(alice,'claim',post);
    const {cwd} = await d.checkout(alice,post);
    const sent = await d.submit(post,d.patch(cwd,'receipt.txt','Aqua\n'));
    if (!sent.review) throw new Error();
    return sent.review;
  };
  return {...d,ui,options,gate,post,child,source,proposal,menu,picker,preview,show,snapshot,submit,
    async [Symbol.asyncDispose]() {await ui[Symbol.asyncDispose]();d.cleanup();} };
}

test('the operator can switch a pending review once without an upload or new author claim',async()=>{
  await using t = await setup();
  expect(t.proposal.content).toContain('change reviewers');
  expect((await t.menu()).buttons.map(b=>b.label)).not.toContain(change);
  const original=t.send(t.post,bob,'One line.');
  const unrelated=t.send(t.post,carol,'Outside the original discussion.');
  const patch = await t.submit();
  const before = t.snapshot();
  const picker = await t.picker();
  expect(picker.content).toContain('1 · <@'+carol+'>');
  const preview = await t.preview();
  expect(preview.content).toContain(patch.hash);
  expect(preview.content).toContain('/'+t.post+'/'+patch.message);
  expect(preview.content).toContain(next(carol));
  expect(before).toBe(t.snapshot());
  const confirm = preview.press('Confirm change');
  const [a,b] = await Promise.all([t.ui.interact(confirm),t.ui.interact(confirm)]);
  expect(a.content).toContain('View receipt');
  expect(a.content).toBe(b.content);
  const view = await t.show();
  expect(view).toMatchObject({state:'review',holder:alice,review:{...patch,reviewer:carol,originalReviewer:bob}});
  expect(view.messages.filter(m=>m.text.includes(next(carol)))).toHaveLength(1);
  expect(view.messages.filter(m=>m.files.length)).toHaveLength(1);
  expect((await t.run(alice,'show',t.child)).state).toBe('waiting');
  const status = await t.run(alice,'plan',t.gate);
  expect(status.workers.participants.find(p=>p.id===carol)?.awaiting).toBe(1);
  await expect(t.accept(t.post,view.revision)).rejects.toThrow('stale');
  await expect(t.run(carol,'accept',t.post,patch.message,...t.repo)).rejects.toThrow('stale');
  unrelated.content='Edited by the incoming reviewer.';
  await t.run(carol,'accept',t.post,view.revision,'Verified','--repo',t.second);
  expect((await t.show()).approved).toEqual({...patch,reviewer:carol});
  expect((await t.ui.interact(confirm)).content).toBe(a.content);
  const result = await t.checkout(alice,t.child);
  expect(result.prerequisites).toContainEqual({task:t.post,message:patch.message,sha256:patch.hash});
  expect(await Bun.file(join(result.cwd,'receipt.txt')).text()).toBe('Aqua\n');
  original.content='Two lines.';
  await expect(t.checkout(alice,t.child)).rejects.toThrow('guidance differs');
});

test('the unanswered question keeps its author, evidence and exact reply after replacement',async()=>{
  await using t = await setup();
  const patch = await t.submit();
  const asked = await t.run(bob,'ask',t.post,patch.message,'Which colour?','--source',patch.message,'--option','Aqua','--option','Pink');
  const answer = async ()=>{
    const list = await t.ui.interact('forum');
    expect(list.content).toContain('Review · <@'+bob+'>');
    const detail = await t.ui.interact(list.press('Answer 1'));
    expect(detail.embeds?.[0]?.description).toContain(patch.hash.slice(0,12));
    return (await t.ui.interact(...detail.select('Aqua'))).press('Post answer');
  };
  const stale = await answer();
  await t.ui.interact((await t.preview()).press('Confirm change'));
  const changed = await t.show();
  expect(changed).toMatchObject({state:'blocked',questionId:asked.revision,review:{reviewer:carol}});
  expect((await t.ui.interact(stale)).content).toContain('unavailable');
  await expect(t.run(carol,'accept',t.post,changed.revision,...t.repo)).rejects.toThrow();
  expect((await t.ui.interact(await answer())).content).toContain('Answer posted');
  const ready = await t.show();
  expect(ready.messages.at(-1)?.replyTo).toBe(asked.revision);
  const ctx = await t.checkout(carol,t.post);
  expect(ctx.discussion.map(item=>item.author)).toEqual([bob,inboxBot]);
  const args = ['review','codex',t.post,ready.revision,'--repo',t.second];
  await forumCommand(await t.open(carol),args,async (_,prompt)=>{
    expect(prompt).toContain('Which colour?');
    expect(prompt).toContain('memberClarification');
    expect(prompt).toContain(patch.hash);
    return 'APPROVE\nMatches Aqua.';
  });
  expect((await t.show()).approved?.reviewer).toBe(carol);
});

test('an in-flight verdict loses authority, including a fresh reply against the replacement receipt',async()=>{
  await using t = await setup();
  const patch = await t.submit();
  const confirm = (await t.preview()).press('Confirm change');
  const args = ['review','claude',t.post,patch.message,...t.repo];
  const late = forumCommand(await t.open(bob),args,async ()=>{
    await t.ui.interact(confirm);
    return 'APPROVE\nWas reviewing.';
  });
  await expect(late).rejects.toThrow('stale');
  const current = await t.show();
  expect(current.messages.some(m=>m.text.startsWith('!accept'))).toBe(false);
  const revision = current.revision;
  for (const cmd of ['!ask Late?','!accept '+revision+' '+patch.hash,'!reject '+revision+' Late'])
    {t.send(t.post,bob,cmd,{message_reference:{message_id:revision}});}
  expect((await t.show()).revision).toBe(revision);
  await t.run(carol,'reject',t.post,revision,'Not quite');
  expect(await t.show()).toMatchObject({state:'claimed',holder:alice});
});

test('a replacement takes precedence over a malformed verdict from the previous reviewer',async()=>{
  await using t = await setup();
  const patch = await t.submit();
  const confirm = (await t.preview()).press('Confirm change');
  let calls = 0;
  const args = ['review','codex',t.post,patch.message,...t.repo];
  await expect(forumCommand(await t.open(bob),args,async ()=>{
    calls++;
    await t.ui.interact(confirm);
    return 'APPROVE';
  })).rejects.toThrow('stale');
  expect(calls).toBe(1);
  expect((await t.show()).review?.reviewer).toBe(carol);
});

test('a reviewer change is bound to the confirmed team, bridge, candidate and current message',async()=>{
  await using t = await setup();
  const patch = await t.submit();
  const {thread,task} = await (await t.open(bob)).snapshot()(t.post);
  for (const id of [owner,publisher,inboxBot,other,alice,bob])
    {expect(managementReceipt(task,thread,next(id))).toBeUndefined();}
  const command = managementReceipt(task,thread,next(carol));
  if (!command) throw new Error();
  const message_reference = {message_id:patch.message};
  t.send(t.post,publisher,next(carol),{message_reference});
  t.send(t.post,owner,command,{message_reference});
  t.send(t.post,inboxBot,command,{message_reference,webhook_id:alice});
  t.send(t.post,inboxBot,command,{message_reference,edited_timestamp:new Date().toISOString()});
  t.send(t.post,inboxBot,command,{message_reference:{message_id:thread.id}});
  t.send(t.post,inboxBot,command.replace(carol,other),{message_reference});
  const forged = managementReceipt({...task,review:{...patch,hash:'a'.repeat(64)}},thread,next(carol));
  if (!forged) throw new Error();
  t.send(t.post,inboxBot,forged,{message_reference});
  expect((await t.show()).revision).toBe(patch.message);
  const token = (await t.preview()).press('Confirm change');
  const before = t.snapshot();
  await t.ui.interact(token,other);
  await t.ui.interact(token,owner,false);
  expect(t.snapshot()).toEqual(before);
  await t.accept(t.post,patch.message);
  expect((await t.ui.interact(token)).content).not.toContain('View receipt');
  expect((await t.show()).approved?.reviewer).toBe(bob);
});

test('without a team the operator names a distinct bot, and can switch back without reviving the first approval',async()=>{
  await using t = await setup('');
  const patch = await t.submit();
  const screen = await t.picker();
  if (!screen.modal) throw new Error();
  for (const target of [alice,owner,publisher,inboxBot,bob,'typo']) {
    const error = await t.ui.interact(screen.modal,owner,true,target);
    expect(error.buttons.map(b=>b.label)).not.toContain('Confirm change');
    expect((await t.ui.interact(error.press('Edit'))).modal).toBeDefined();
  }
  const token = (await t.ui.interact(screen.modal,owner,true,carol)).press('Confirm change');
  await t.ui.interact(token);
  const mid = await t.show();
  expect(mid.review?.reviewer).toBe(carol);
  const content = '!accept '+mid.revision+' '+patch.hash;
  const message_reference = {message_id:mid.revision};
  t.send(t.post,carol,content,{author:{id:carol,bot:false},message_reference});
  expect((await t.show()).state).toBe('review');
  const again = await t.picker();
  const back = await t.ui.interact(again.modal,owner,true,bob);
  await t.ui.interact(back.press('Confirm change'));
  const fresh = await t.show();
  expect(fresh.review?.reviewer).toBe(bob);
  expect(fresh.review?.message).toBe(patch.message);
  await expect(t.accept(t.post,patch.message)).rejects.toThrow('stale');
  await t.accept(t.post,fresh.revision);
});

test('a single listed reviewer leaves no replacement action',async()=>{
  await using t = await setup(' workers '+alice+' reviewers '+bob);
  await t.submit();
  expect((await t.menu()).buttons.map(b=>b.label)).not.toContain(change);
  const {task,thread} = await (await t.open(carol)).snapshot()(t.post);
  expect(managementReceipt(task,thread,next(carol))).toBeUndefined();
});

test('the reviewer picker pages through only the remaining bots and rejects a competing selection',async()=>{
  const ids = Array.from({length:8},(_,i)=>String(400000000000000000n+BigInt(i)));
  await using t = await setup(named+' '+ids.join(' '));
  await t.submit();
  const pick = await t.picker();
  const first = (await t.preview()).press('Confirm change');
  const page = await t.ui.interact(pick.press('Next'));
  expect(page.content).toContain('5 · <@'+ids[3]+'>');
  expect((await t.ui.interact(page.press('Previous'))).content).toEqual(pick.content);
  const last = await t.ui.interact(page.press('Next'));
  const final = await t.ui.interact(last.press(choices(9)));
  expect(final.content).toContain(next(ids[7]!));
  await t.ui.interact(first);
  const before = t.snapshot();
  expect((await t.ui.interact(final.press('Confirm change'))).content).not.toContain('View receipt');
  expect(t.snapshot()).toEqual(before);
});

test('a new bridge process with the same private store can retry a lost reviewer confirmation',async()=>{
  await using t = await setup();
  await t.submit();
  const options = {...t.options,path:join(t.dir,'receipt.db')};
  let token:string;
  {
    await using ui = phone(t,options);
    const menu = await ui.interact((await ui.interact('plan')).press('Manage 1'));
    const picker = await ui.interact(menu.press(change));
    const preview = await ui.interact(picker.press(choices(1)));
    token = preview.press('Confirm change');
    const post = ui.rest.post;
    ui.rest.post = async (...args)=>{await post(...args);throw new Error('Lost confirmation');};
    expect((await ui.interact(token)).content).toContain('View receipt');
  }
  const before = t.snapshot();
  await using restart = phone(t,options);
  expect((await restart.interact(token)).content).toContain('View receipt');
  expect(t.snapshot()).toBe(before);
  expect((await t.show()).review?.reviewer).toBe(carol);
});

test('a transferred review preserves the original attached brief and detects a changed download',async()=>{
  await using t = await setup();
  const id = '400000000000000095';
  const bytes = Buffer.from('Customer requested Aqua.');
  const url = 'https://cdn.discordapp.com/attachments/'+t.post+'/'+id+'/spec.md';
  t.files.set(id,bytes);
  t.send(t.post,bob,'Use this brief',{attachments:[{id,filename:'spec.md',url,size:bytes.length}]});
  t.send(t.post,carol,'Unrelated old comment');
  const check = (prompt:string)=>{
    expect(prompt).toContain(bytes.toString());
    expect(prompt).not.toContain('Unrelated old comment');
  };
  const args = ['work','claude','--ready','--post',t.post,'--request','run','--from',publisher,'--base',t.base,
    '--path','receipt.txt','--reviewer',bob,...t.repo];
  await forumCommand(await t.open(alice),args,async (_,prompt)=>{
    check(prompt);
    return JSON.stringify({files:[{path:'receipt.txt',text:'Aqua\n'}]});
  });
  await t.ui.interact((await t.preview()).press('Confirm change'));
  const review = ['review','codex',t.post,(await t.show()).revision,'--repo',t.second];
  const tryReview = async ()=>forumCommand(await t.open(carol),review,async (_,prompt)=>{
    check(prompt);
    return 'APPROVE\nMatches the brief.';
  });
  t.files.set(id,Buffer.from('Customer requested Pink.'));
  await expect(tryReview()).rejects.toThrow('attached brief differs');
  t.files.set(id,bytes);
  await tryReview();
  expect((await t.show()).approved?.reviewer).toBe(carol);
});

test('the replacement checks the submitted bytes again before accepting',async()=>{
  await using t = await setup();
  const patch = await t.submit();
  await t.ui.interact((await t.preview()).press('Confirm change'));
  const id = t.files.keys().next().value;
  if (!id) throw new Error();
  const bytes = t.files.get(id)!;
  const view = await t.show();
  const run = async ()=>t.run(carol,'accept',t.post,view.revision,...t.repo);
  t.files.set(id,Buffer.alloc(bytes.length));
  await expect(run()).rejects.toThrow('patch digest mismatch');
  expect((await t.show()).state).toBe('review');
  t.files.set(id,bytes);
  await run();
  expect((await t.show()).approved?.hash).toBe(patch.hash);
});
