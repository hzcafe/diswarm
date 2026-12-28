import {expect,test} from 'bun:test';
import {join} from 'node:path';
import {Routes} from 'discord.js';
import {ForumAgent} from '../src/forum-agent.js';
import {forumCommand} from '../src/forum-cli.js';
import type {inspectJoin} from '../src/forum-join.js';
import type {Respond} from '../src/forum-native.js';
import {alice,bob,carol,discord,forum,inboxBot,other,owner,publisher} from './fixtures/forum.js';
import {phone} from './fixtures/forum-phone.js';
import {git,reviewFixture} from './fixtures/forum-review.js';

type Published = {events:Array<{action:string;plan:string;release:string;message:string;task?:string}>;unavailable:string[]};
const settings = {bot:inboxBot,allowAnswers:true,forumQuestionOwners:{[publisher]:owner},forumPlanPublishers:[publisher]};
const never:Respond = async ()=>{throw new Error('Unexpected inference');};
const rows = [{text:'Edit A',for:alice},{text:'Edit B',for:carol}];
const header = '!plan <@'+publisher+'> in sample with follow-ups and controls and pin';

async function setup(body=JSON.stringify(rows)) {
  const d = reviewFixture({'a.txt':'seed\n','b.txt':'seed\n'});
  const neighbor = d.create('Other work','Unrelated',other);
  await Bun.write(join(d.second,'README.md'),'Other revision\n');
  git(d.second,'add','README.md');
  git(d.second,'-c','user.name=Fixture','-c','user.email=test@example.invalid','commit','-qm','Other base');
  const otherBase = git(d.second,'rev-parse','HEAD').toString().trim();
  const post = d.create('Plan changes',header+'\n'+body);
  const ui = phone(d,{...settings,channelId:post});
  const route = ['--via',inboxBot,'--from',owner,'--post',post];
  const local = ['--project','sample','--base',d.base];
  const args = ['serve','publish',...route,...local,...d.repo,'--once'];
  const scan = async (cmd=args,respond=never)=>await forumCommand(await d.open(publisher),cmd,respond) as Published;
  const publish = async ()=>{
    const event = (await scan()).events[0]!;
    expect(event.action).toBe('published');
    return event;
  };
  const panel = ()=>ui.interact('plan');
  const confirm = async ()=>{
    const preview = await panel();
    expect(preview.content).toContain('pin one Git commit');
    await ui.interact(preview.press('Confirm publication'));
    expect(d.posts.get(post)!.messages.at(-1)!.content).toContain('Publisher pins one project commit');
  };
  const invitation = async ()=>{
    const card = await ui.interact((await panel()).press('Join plan'));
    return card.content.split('\n').find(line=>line.startsWith('diswarm agent join '))!.split(' ').slice(2);
  };
  const inspect = async (cmd:string[],actor=alice)=>await forumCommand(await d.open(actor),cmd,never) as Awaited<ReturnType<typeof inspectJoin>>;
  const snapshot=()=>JSON.stringify([...d.posts]);
  d.reads.clear();
  return {...d,post,neighbor,route,local,args,ui,otherBase,scan,publish,panel,confirm,invitation,inspect,snapshot,
    async [Symbol.asyncDispose](){await ui[Symbol.asyncDispose]();d.cleanup();}};
}

test('a pinned project keeps two independent workers on one commit before either claim, through review and report',async()=>{
  await using t = await setup();
  await t.confirm();
  const event = await t.publish();
  const {plan,release} = event;
  const home = await t.panel();
  expect(home.content).toContain(t.base);
  const args = await t.invitation();
  const joined = await t.inspect(args);
  expect(joined.base).toBe(t.base);
  expect(joined.commands).toHaveLength(2);
  for(const cmd of joined.commands) expect(cmd).toContain('--project sample --base '+t.base);
  const status = await t.run(alice,'plan',plan);
  expect(status.projectBase).toBe(t.base);
  const [a,b] = status.tasks.map(item=>item.id);
  for (const id of [a!,b!]) expect(await t.run(bob,'show',id)).toMatchObject({project:'sample',commit:t.base,state:'ready'});
  const work = (base:string,path:string)=>['serve','work','codex','--publisher',publisher,...t.route,
    '--project','sample','--base',base,'--repo',t.second,'--path',path,'--reviewer',bob,'--limit','1','--once'];
  const start = async (actor:string,path:string)=>forumCommand(await t.open(actor),work(t.base,path),async ()=>
    JSON.stringify({files:[{path,text:path+'\n'}]}));
  const wrong = work(t.otherBase,'b.txt');
  const saved = t.snapshot();
  expect(await forumCommand(await t.open(carol),wrong,never)).toMatchObject({events:[],unavailable:[]});
  await expect(forumCommand(await t.open(carol),['serve','work','codex','--join',...args.slice(1),...wrong.slice(wrong.indexOf('--project'))],never)).rejects.toThrow('source');
  const direct = ['work','codex','--ready','--from',publisher,'--post',b!,'--request','stale',...wrong.slice(wrong.indexOf('--project'),-1)];
  expect(await forumCommand(await t.open(carol),direct,never)).toMatchObject({receipts:[]});
  expect(t.snapshot()).toBe(saved);
  await Promise.all([start(alice,'a.txt'),start(carol,'b.txt')]);
  for (const id of [a!,b!]) {
    const view = await t.run(bob,'show',id);
    expect(view.review?.base).toBe(t.base);
    await t.accept(id,view.revision);
  }
  const finished=t.snapshot();
  await expect(t.run(publisher,'report',...t.route)).rejects.toThrow('project and base');
  expect((await t.scan(['serve','publish',...t.route,'--once'])).events).toEqual([]);
  expect(t.snapshot()).toBe(finished);
  expect((await t.scan()).events[0]?.action).toBe('reported');
  const report = t.posts.get(t.post)!.messages.at(-1)!.content;
  const expected = /Combined commit `([a-f0-9]+)`/.exec(report)![1]!;
  const result = await forumCommand(await t.open(bob),['checkout','--plan',plan,'--after',release,'--from',publisher,
    ...t.local,'--repo',t.second,'--version',expected,'--output',t.output]) as {cwd:string};
  for(const file of ['a.txt','b.txt']) expect(await Bun.file(join(result.cwd,file)).text()).toBe(file+'\n');
  expect(git(result.cwd,'rev-parse','HEAD').toString().trim()).toBe(expected);
  expect(git(result.cwd,'status','--porcelain').length).toBe(0);
  expect(t.reads.has(t.neighbor)).toBeFalse();
});

test('pinning requires a verified local commit before creating anything, and preserves it through lost publication',async()=>{
  await using t = await setup();
  await t.confirm();
  const before = t.snapshot();
  expect(await t.scan(t.args.map(v=>v===t.base?t.otherBase:v))).toMatchObject({unavailable:[t.post]});
  await expect(t.run(publisher,'publish',...t.route)).rejects.toThrow('serve publish');
  expect(t.snapshot()).toBe(before);
  const api=t.api(publisher); const send=api.post;
  let lost=false;
  api.post=async (path,options)=>{
    if (!lost && path===Routes.channelMessages(t.post)) {
      lost=true;
      throw new Error('Lost publication');
    }
    return send(path,options);
  };
  expect(await forumCommand(await ForumAgent.connect(api,forum,t.now),t.args,never)).toMatchObject({unavailable:[t.post]});
  expect(lost).toBeTrue();
  const interrupted=t.snapshot();
  const changed=t.args.map(v=>v===t.base?t.otherBase:v===t.seed?t.second:v);
  expect(await t.scan(changed)).toMatchObject({unavailable:[t.post]});
  expect(t.snapshot()).toBe(interrupted);
  const event=await t.publish();
  expect((await t.run(alice,'plan',event.plan)).projectBase).toBe(t.base);
  const saved=t.snapshot();
  expect((await t.scan()).events).toEqual([]);
  expect(t.snapshot()).toBe(saved);
});

test('a planned follow-up inherits the pin and written tasks remain independent of Git',async()=>{
  await using t = await setup(JSON.stringify([{kind:'text',text:'Design'},...rows]));
  await t.confirm();
  const {plan} = await t.publish();
  const initial=await t.run(alice,'plan',plan);
  const text=initial.tasks[0]!.id;
  expect((await t.run(alice,'show',text)).commit).toBeUndefined();
  await t.run(alice,'claim',text);
  await t.run(alice,'done',text,'Use blue');
  const modal=await t.ui.interact((await t.panel()).press('Add task'));
  const choice=await t.ui.interact(modal.modal,owner,true,{fields:{brief:'Independent change',kind:'code'}});
  await t.ui.interact(choice.press('Confirm task'));
  const follow=(await t.scan()).events[0]!;
  expect(follow.action).toBe('added');
  expect(await t.run(carol,'show',follow.task!)).toMatchObject({project:'sample',commit:t.base,state:'ready'});
});

test.each(['different','missing','edited','gate','appended'])('pin mismatch (%s) cannot substitute a locally available revision',async change=>{
  await using t = await setup();
  await t.confirm();
  const {plan} = await t.publish();
  const args=await t.invitation();
  const receipt=t.posts.get(t.post)!.messages.at(-1)!;
  if (change==='different') receipt.content=receipt.content.replace(t.base,t.otherBase);
  if (change==='missing') receipt.content=receipt.content.split('\n')[0]!;
  if (change==='edited') receipt.edited_timestamp=new Date().toISOString();
  if (change==='gate') {
    const gate=t.posts.get(plan)!.messages[0]!;
    gate.content=gate.content.replace(t.base,t.otherBase);
  }
  if (change==='appended') receipt.content+='\n-# Project base · `'+t.otherBase+'`';
  const saved=t.snapshot();
  await expect(t.inspect(args)).rejects.toThrow();
  expect((await t.panel()).content).not.toContain('Project base');
  expect(t.snapshot()).toBe(saved);
});

test('pinning without a project or with a duplicate option cannot be confirmed',async()=>{
  const d=discord();
  for(const suffix of [' with pin',' at '+'a'.repeat(40)+' with pin',' in sample with pin and pin']){
    const post=d.create('Plan invalid','!plan <@'+publisher+'>'+suffix+'\n'+JSON.stringify(rows));
    await using ui=phone(d,{...settings,channelId:post});
    expect((await ui.interact('plan')).buttons.map(b=>b.label)).not.toContain('Confirm publication');
    expect(d.posts.get(post)!.messages).toHaveLength(1);
  }
});

test('a draft delegates the pin at confirmation, and unconfigured publication keeps scanning',async()=>{
  await using t = await setup('Change a.txt');
  await t.ui.interact((await t.panel()).press('Request draft'));
  const draft=await t.scan([...t.args,'--planner','codex'],async ()=>JSON.stringify([{key:'fix',text:'Update the file'}]));
  expect(draft.events[0]?.action).toBe('drafted');
  await t.confirm();
  const saved=t.snapshot();
  expect(await forumCommand(await t.open(publisher),['publish','--ready','--via',inboxBot,'--from',owner])).toEqual({published:false});
  expect(t.snapshot()).toBe(saved);
  const {plan}=await t.publish();
  expect((await t.run(alice,'plan',plan)).projectBase).toBe(t.base);
  const info=await t.inspect(await t.invitation());
  expect(info.base).toBe(t.base);
});

test('direct Discord claims cannot replace the pin, even across lease expiration',async()=>{
  await using t = await setup();
  await t.confirm();
  const {plan}=await t.publish();
  const task=(await t.run(bob,'plan',plan)).tasks[0]!.id;
  const record=async (base:string)=>{
    const revision=(await t.run(bob,'show',task)).revision;
    const m=t.send(task,alice,'!claim 60 in sample at '+base+' '+'a'.repeat(64),{message_reference:{message_id:revision}});
    const view=await (await t.open(alice)).snapshot()(task);
    expect(view.task.commit).toBe(t.base);
    return view.accepted.has(m.id);
  };
  expect(await record(t.otherBase)).toBeFalse();
  expect(await record(t.base)).toBeTrue();
  t.advance(60001);
  expect(await record(t.otherBase)).toBeFalse();
  expect((await t.run(bob,'show',task)).state).toBe('ready');
});
