import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { MessageFlags } from 'discord.js';
import { forumCommand } from '../src/forum-cli.js';
import { alice, bob, discord, inboxBot, other, owner, publisher } from './fixtures/forum.js';
import { forumLab, machine, once } from './fixtures/forum-lab.js';
import { reviewFixture } from './fixtures/forum-review.js';
import { phone } from './fixtures/forum-phone.js';

const settings={bot:inboxBot,allowAnswers:true,forumQuestionOwners:{[publisher]:owner},forumPlanPublishers:[publisher]};
const publish='Confirm publication';
const heading='!plan <@'+publisher+'> in sample for 30m with guidance and usage and follow-ups and controls and pause and pin workers '+alice+' reviewers '+bob+'\n';
const steps=Array.from({length:32},(_,i)=>({key:'job_'+i,text:'Paint '+i+' '+'🌊'.repeat(8),...i===0 && {for:alice,needs:['job_31']}}));
const source=heading+JSON.stringify(steps);

function repo() {
  const fixture=reviewFixture();
  return {...fixture,[Symbol.dispose]:fixture.cleanup};
}

test('a large plan can be reviewed privately and released once from the Inbox',async()=>{
  expect(source.length).toBeLessThanOrEqual(2000);
  using d=repo();
  const post=d.create('Plan artwork',source);
  const neighbor=d.create('Separate chat','Unrelated',other);
  const messages=d.posts.get(post)!.messages;
  await using ui=phone(d,settings);
  const list=await ui.interact('plans');
  expect(list.deferred).toBe(MessageFlags.Ephemeral);
  const first=await ui.interact(list.press('Plan 1'));
  const next=first.press('Next');
  expect(first.buttons.some(b=>b.label===publish)).toBe(false);
  expect(first.press('Back to plans')).toBeTruthy();
  expect((await ui.interact((await ui.interact(next)).press('Previous'))).content).toBe(first.content);
  let page=first;
  const pages:string[]=[];
  while (pages.length<12) {
    expect(page.content.length).toBeLessThanOrEqual(2000);
    expect(page.content.isWellFormed()).toBe(true);
    expect(page.allowedMentions).toEqual({parse:[]});
    for (const button of page.buttons) expect(button.custom_id?.length ?? 0).toBeLessThanOrEqual(100);
    pages.push(page.content);
    if (!page.buttons.some(b=>b.label==='Next')) break;
    expect(page.buttons.some(b=>b.label===publish)).toBe(false);
    page=await ui.interact(page.press('Next'));
  }
  const preview=pages.join('\n');
  for (const item of steps) expect(preview.split('**'+item.key+'**')).toHaveLength(2);
  expect(preview.indexOf('**job_31**')).toBeLessThan(preview.indexOf('**job_0**'));
  expect(preview).toContain('<@'+alice+'> · after `job_31`');
  expect(preview).toContain('Worker bots');
  expect(preview).toContain('Reviewer bots');
  expect(preview).toContain('public token counts');
  expect(preview).toContain('pause new claims');
  expect(page.content).toContain('<#'+post+'>');
  expect(page.content).toContain('33 forum posts');
  expect(messages).toHaveLength(1);
  const confirm=page.press(publish);
  await ui.interact(confirm);
  await ui.interact(confirm);
  expect(messages).toHaveLength(2);
  expect(d.reads.has(neighbor)).toBe(false);
  const launch=async()=>await forumCommand(await d.open(publisher),['serve','publish','--once','--from',owner,'--via',inboxBot,
    '--post',post,'--project','sample','--base',d.base,...d.repo]) as {events:Array<{plan:string}>;unavailable:string[]};
  const firstRun=await launch();
  expect(firstRun.events).toMatchObject([{post,action:'published'}]);
  expect(d.posts.size).toBe(35);
  const gate=firstRun.events[0]!.plan;
  const tasks=[...d.posts.values()].slice(3);
  const task=tasks.find(t=>t.thread.name.startsWith('Paint 0 '))!;
  const prior=tasks.find(t=>t.thread.name.startsWith('Paint 31 '))!;
  expect(await d.run(alice,'show',task.thread.id)).toMatchObject({state:'waiting',assignee:alice,needs:[gate,prior.thread.id]});
  const before=JSON.stringify([...d.posts]);
  expect((await launch()).unavailable).toEqual([]);
  expect(JSON.stringify([...d.posts])).toBe(before);
});

test('the complete generated briefs and dependency order survive a restart between preview pages',async()=>{
  using d=repo();
  const post=d.create('Plan review',heading+'Choose a sky color and implement it.');
  const options={...settings,channelId:post};
  const messages=d.posts.get(post)!.messages;
  const first='Choose '.repeat(80).trim();
  const second='Sky '.repeat(150).trim();
  const draft=[{key:'code',title:'Apply',text:second,needs:['pick']},{key:'pick',kind:'text',title:'Pick',text:first}];
  const planner=['publish','--post',post,'--from',owner,'--via',inboxBot,'--planner','codex'];
  let next:string;
  {
    await using ui=phone(d,options);
    await ui.interact((await ui.interact('plan')).press('Request draft'));
    await forumCommand(await d.open(publisher),planner,async()=>JSON.stringify(draft));
    const start=await ui.interact('plan');
    expect(start.deferred).toBe(MessageFlags.Ephemeral);
    expect(start.content).toContain(first);
    expect(start.content).toContain(second);
    expect(start.content.indexOf(first)).toBeLessThan(start.content.indexOf(second));
    expect(start.content).toContain('Code · after `pick`');
    expect(start.buttons.some(b=>b.label===publish)).toBe(false);
    next=start.press('Next');
  }
  expect(messages).toHaveLength(3);
  await using fresh=phone(d,options);
  const atEnd=await fresh.interact(next);
  expect(atEnd.content).toContain('Workers can start and spend tokens');
  expect(atEnd.content).toContain('publisher will pin');
  expect(atEnd.content).toContain('edit prerequisites');
  const confirm=atEnd.press(publish);
  expect((await fresh.interact(confirm)).content).toContain('Waiting');
  expect(messages).toHaveLength(4);
  expect(messages[3]?.message_reference?.message_id).toBe(messages[2]?.id);
  expect((await fresh.interact(next)).content).toContain('Waiting');
  expect(messages).toHaveLength(4);
  await using lab=forumLab(d);
  const launch=async (name:string)=>{
    const host=machine(lab,join(d.dir,name),publisher,{source:d.seed});
    return once(host,['serve','publish','--once','--from',owner,'--via',inboxBot,'--post',post,
      '--project','sample','--base',d.base,'--repo',host.repo]);
  };
  const published=await launch('publisher');
  expect(published.events).toMatchObject([{post,action:'published'}]);
  const [proposal,gate,pick,apply]=[...d.posts.keys()];
  expect(proposal).toBe(post);
  expect(d.posts.size).toBe(4);
  expect(d.posts.get(pick!)!.thread.name).toBe('Pick');
  expect(d.posts.get(apply!)!.thread.name).toBe('Apply');
  expect(await d.run(alice,'show',apply!)).toMatchObject({state:'waiting',commit:d.base,needs:[gate,pick]});
  const writes=lab.writes.length;
  expect((await launch('replacement')).unavailable).toEqual([]);
  expect(lab.writes).toHaveLength(writes);
});

test.each(['edited','access','version','archived','wrong user','public','retarget','truncate'])(
  'a private preview prevents navigation or publication after %s',async fault=>{
    const d=discord();
    const post=d.create('Plan changes',source);
    const thread=d.posts.get(post)!;
    await using ui=phone(d,{...settings,channelId:post});
    const first=await ui.interact('plan');
    let next=first.press('Next');
    if (fault==='edited') thread.messages[0]!.content=source.replace('job_4','new_4');
    if (fault==='access') ui.access.member=false;
    if (fault==='version') {
      const access=ui.board.memberAccess;
      await access.confirm(other,(await access.preview(other,owner,true,'Suspend')).panel,'pause');
      await access.confirm(other,(await access.preview(other,owner,false)).panel,'restore');
    }
    if (fault==='archived') thread.thread.thread_metadata.archived=true;
    if (fault==='retarget') next=next.replace(/:1$/,':0');
    if (fault==='truncate') next=next.replace(/:1$/,'');
    const denied=await ui.interact(next,fault==='wrong user'?other:owner,fault!=='public');
    expect(denied.buttons).toEqual([]);
    expect(denied.content).not.toContain('new_4');
    expect(denied.content).not.toContain('Confirm publicly');
    expect(thread.messages).toHaveLength(1);
  });

test('a long goal shows the final instruction before spending tokens on the full original text',async()=>{
  const d=discord();
  const body='A'+'🌊'.repeat(920)+' Use teal only.';
  const post=d.create('Plan waves','!plan <@'+publisher+'>\n'+body);
  await using ui=phone(d,{...settings,channelId:post});
  const start=await ui.interact('plan');
  expect(start.content.isWellFormed()).toBe(true);
  expect(start.buttons.some(b=>b.label==='Request draft')).toBeFalse();
  const last=await ui.interact(start.press('Next'));
  expect(last.content.isWellFormed()).toBe(true);
  expect(start.content+last.content).toContain('Use teal only');
  expect((start.content+last.content).match(/🌊/gu)).toHaveLength(920);
  expect(d.posts.get(post)!.messages).toHaveLength(1);
  await ui.interact(last.press('Request draft'));
  const args=['publish','--post',post,'--from',owner,'--via',inboxBot,'--planner','claude'];
  let seen:string|undefined;
  await forumCommand(await d.open(publisher),args,async(_,prompt)=>{
    seen=JSON.parse(prompt.split('\n').at(-1)!).goal;
    return '[{"key":"output","text":"Write the brief"}]';
  });
  expect(seen).toBe(body);
  expect(d.posts.size).toBe(1);
});

test('a large restricted team stays visible with its disclosure on the last private draft page',async()=>{
  const d=discord();
  const team=Array.from({length:52},(_,i)=>String(BigInt(alice)+100n+BigInt(i)));
  const text='!plan <@'+publisher+'> with usage workers '+team.join(' ')+'\n'+'Paint '.repeat(142);
  expect(text.length).toBeLessThanOrEqual(2000);
  const post=d.create('Plan team',text);
  await using ui=phone(d,{...settings,channelId:post});
  const first=await ui.interact('plan');
  const last=await ui.interact(first.press('Next'));
  for (const bot of team) expect(last.content).toContain('<@'+bot+'>');
  expect(last.content).toContain('public token counts');
  expect(last.allowedMentions).toEqual({parse:[]});
  expect(last.content.length).toBeLessThanOrEqual(2000);
  expect(last.press('Request draft')).toBeTruthy();
  expect(d.posts.get(post)!.messages).toHaveLength(1);
});
