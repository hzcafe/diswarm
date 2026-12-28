import { setTimeout as sleep } from 'node:timers/promises';
import { sha256Json } from './digest.js';
import type { ForumAgent, RecordView } from './forum-agent.js';
import { attachmentVersion } from './forum-api.js';
import { ReplyStopped, addressedContext } from './forum-chat.js';
import { taskHistory } from './forum-discussion.js';
import { beforeDeadline, elapsed } from './forum-deadline.js';
import type { DirectTarget } from './forum-direct-service.js';
import { checkoutEvidence, downloadPatch, verifyResult } from './forum-evidence.js';
import { pickupGuidance } from './forum-guidance.js';
import { idleConversation, type ObservePlan } from './forum-idle.js';
import { whileCurrent } from './forum-inference.js';
import { joinScope, readJoined, resultAnchor, type JoinScope } from './forum-join.js';
import { nativeReply, type Harness, type Respond } from './forum-native.js';
import type { Options } from './forum-options.js';
import { planConversation } from './forum-plan-chat.js';
import { chatPrompt } from './forum-prompt.js';
import { draftBrief } from './forum-publication.js';
import { decisions } from './forum-question.js';
import { compareIds, controlText, discordId, replyTo, textLimit } from './forum-task.js';
import { agentUsage } from './forum-usage.js';

type Runner = { harness:Harness; limit:number; seconds:number; respond?:Respond; signal?:AbortSignal };
type Snapshot = { views:RecordView[]; release?:string; closed:boolean; conversation?:ReturnType<typeof planConversation>;
  replies?:Delivery[]; idle?:()=>Promise<boolean> };
type Source = { read:()=>Promise<Snapshot>; owner:string; me:string; actors:Set<string>; bot:false };
type Delivery = { post:string; input:string; reply:string };
type Prompt = ReturnType<typeof chatPrompt>;

async function memberTask(agent:ForumAgent, post:string, owner:string) {
  const [thread] = await agent.threads(true,post);
  if (thread?.owner_id!==owner) throw new Error('Choose a task created by the trusted member.');
  const view = await agent.snapshot()(post,thread);
  if (view.task.plan || view.messages[0]?.author.bot) throw new Error('Use --join for a published plan.');
  return view;
}

function direct(agent:ForumAgent, values:Options, owner:string) {
  if (values.publisher!==undefined || values.via!==undefined) throw new Error(agentUsage);
  const post = discordId(values.result);
  return async () => {
    const view = await memberTask(agent,post,owner);
    return {views:[view], closed:elapsed(view.task,agent.now()) || ['discussion','cancelled'].includes(view.task.state)};
  };
}

function joinedChat(agent:ForumAgent, url:string, values:Options) {
  const scope = joinScope(agent,url,values);
  return async () => {
    const verified = await readJoined(agent,scope);
    const {result,release} = verified;
    const closed = !!result.stopped || elapsed(result.gate.task,agent.now());
    if (values['plan-chat']) {return {views:[verified.source],closed,conversation:planConversation(verified,agent.me),
      idle:idleConversation(agent,verified.source,result.gate)};}
    return {views:result.views,release,closed};
  };
}

function ownerFor(values:Options) {
  if (values.post!==undefined || values.after!==undefined || values['from-bot']!==undefined ||
      values.from?.length!==1 || (values.join!==undefined && values.result!==undefined)) throw new Error(agentUsage);
  return discordId(values.from[0]);
}

function audience(agent:ForumAgent, values:Options, owner:string) {
  const actors = new Set([owner,...(values.by ?? []).map(discordId)]);
  if (actors.has(agent.me)) throw new Error('Choose a different sender from the worker bot.');
  return {owner,me:agent.me,actors,bot:false} as const;
}

function sourceFor(agent:ForumAgent, values:Options):Source {
  const owner = ownerFor(values);
  const read = values.join===undefined ? direct(agent,values,owner) : joinedChat(agent,values.join,values);
  return {read,...audience(agent,values,owner)};
}

function completed(view:RecordView, me:string, release?:string) {
  const message = resultAnchor(view,me);
  if (!message) return undefined;
  const { task,thread,messages,accepted } = view;
  const controls = messages.filter(m=>m.id===thread.id || accepted.has(m.id)).map(attachmentVersion);
  const digest = sha256Json([release,thread.name,thread.owner_id,task,controls,checkoutEvidence(view)]);
  return {task,after:task.revision,message,digest};
}

function pending(view:RecordView, source:Source, snapshot:Snapshot, target?:string) {
  const conversation = snapshot.conversation?.post===view.thread.id ? snapshot.conversation : undefined;
  const topic = conversation ?? completed(view,source.me,snapshot.release);
  if (!topic) return undefined;
  const turn = addressedContext(view,source,{...topic,owner:source.owner},target);
  if (!turn) return undefined;
  const prior = snapshot.replies?.filter(r=>r.input!==turn.input.id);
  const digest = sha256Json([topic.digest,turn.digest,prior]);
  return {view,turn,digest,post:view.thread.id,task:topic.task,status:conversation?.text};
}
type Pending = NonNullable<ReturnType<typeof pending>>;

async function evidence(view:RecordView) {
  const {task,thread} = view;
  const [root, adoption] = taskHistory(view);
  if (!root || root.edited_timestamp || root.webhook_id) throw new Error('Task starter is unavailable.');
  const result = await verifyResult(view);
  const patch = task.approved && await patchText(view,task.approved);
  const record = {title:thread.name,request:draftBrief(root) ?? root.content,
    ...task.adoption && !task.plan && !draftBrief(root) && { adoption:adoption?.content }, author:task.holder,approved:task.approved,
    guidance:pickupGuidance(view), ...decisions(view), result,patch};
  return 'Completed task evidence (quoted, read only) — '+JSON.stringify(record);
}

async function patchText(view:RecordView, patch:NonNullable<RecordView['task']['approved']>) {
  const {data} = await downloadPatch(view,patch.message,patch.hash);
  if (data.length>textLimit || data.includes(0) || data.includes('GIT binary patch'))
    {throw new Error('Use checkout for binary or large patches.');}
  return new TextDecoder('utf-8',{fatal:true}).decode(data);
}

function answered(snapshot:Snapshot, selected:Pending) {
  return snapshot.replies?.some(r=>r.input===selected.turn.input.id);
}

function guard(source:Source, selected:Pending, signal?:AbortSignal) {
  return async (confirming=false)=>{
    signal?.throwIfAborted();
    const current = await source.read();
    const view = current.views.find(v=>v.thread.id===selected.post);
    if (current.closed || !view) throw new ReplyStopped();
    if (!confirming && answered(current,selected)) throw new ReplyStopped();
    const fresh = pending(view,source,current,selected.turn.input.id);
    if (!fresh || fresh.digest!==selected.digest) throw new Error('The task or discussion changed before delivery.');
    signal?.throwIfAborted();
    return view;
  };
}

async function deliver(agent:ForumAgent, selected:Pending, prompt:Awaited<ReturnType<Prompt>>, options:Runner & {source:Source}) {
  const {signal,harness,respond=nativeReply} = options;
  const current = guard(options.source,selected,signal);
  const check = async ()=>{await current();};
  await check();
  const reply = await whileCurrent(signal,check,parent=>beforeDeadline(selected.task,agent.now,parent,active=>
    respond(harness,prompt.text,active,{pngs:prompt.pngs})));
  const input = selected.turn.input.id;
  const sent = await agent.answer(selected.post,input,reply.trim(),async ()=>{
    const fresh = await current(true);
    if (!selected.status) {
      await evidence(fresh);
      if (fresh.task.approved || checkoutEvidence(fresh).resultFile) await current(true);
    }
    signal?.throwIfAborted();
  });
  return {post:selected.post,input,reply:sent.id};
}

function ordered(source:Source, snapshot:Snapshot) {
  const turns = snapshot.views.flatMap(view=>pending(view,source,snapshot) ?? []);
  return turns.toSorted((a,b)=>compareIds(a.turn.input.id,b.turn.input.id));
}

async function waitForChange(end:number, signal?:AbortSignal, idle?:Snapshot['idle']) {
  for (;;) {
    const remaining = end-Date.now();
    if (remaining<=0) return false;
    await sleep(Math.min(remaining,3000),undefined,{signal});
    if (!await idle?.()) return true;
  }
}

function discussion(agent:ForumAgent, values:Options, runner:Runner, source:Source) {
  const prepare = chatPrompt(values.images);
  const failed = new Map<string,string>();
  async function next(snapshot:Snapshot) {
    for (const item of ordered(source,snapshot)) {
      let prompt;
      try { prompt = await prepare(item.turn.history,agent.me,item.status ?? await evidence(item.view)); }
      catch (error) {
        if (values.result!==undefined) throw error;
        failed.set(item.post,item.turn.input.id);
        continue;
      }
      failed.delete(item.post);
      try { return await deliver(agent,item,prompt,{...runner,source}); }
      catch (error) { if (!(error instanceof ReplyStopped)) throw error; }
    }
    return undefined;
  }
  const unanswered = () => [...failed].map(([post,input])=>({post,input,reason:'prompt'}));
  return {next,unanswered};
}

export async function listenResults(agent:ForumAgent, values:Options, runner:Runner) {
  const source = sourceFor(agent,values);
  const receipts:Delivery[] = []; const chat = discussion(agent,values,runner,source);
  const duration = runner.seconds*1000;
  let end = Date.now()+duration;
  while (receipts.length<runner.limit) {
    runner.signal?.throwIfAborted();
    const snapshot = await source.read();
    if (snapshot.closed) break;
    const receipt = await chat.next(snapshot);
    if (receipt) {
      receipts.push(receipt);
      end = Date.now()+duration;
      continue;
    }
    if (!await waitForChange(end,runner.signal,chat.unanswered().length ? undefined : snapshot.idle)) break;
  }
  const unanswered = chat.unanswered();
  return {me:agent.me,harness:runner.harness,receipts,...unanswered.length && {unanswered}};
}

function retained({thread,messages}:RecordView, me:string, after:string) {
  const authors = new Map(messages.map(m=>[m.id,m.author]));
  const replies:Delivery[] = [];
  for (const message of messages) {
    if (message.author.id!==me || message.webhook_id || compareIds(message.id,after)<=0 || controlText(message.content)) continue;
    const input = replyTo(message,thread);
    if (input && !authors.get(input)?.bot) replies.push({post:thread.id,input,reply:message.id});
  }
  return replies;
}

async function followSnapshot(agent:ForumAgent, scope:JoinScope) {
  const joined = await readJoined(agent,scope);
  const {result,source,release,plan} = joined;
  const views = [source,...result.views];
  const conversation = planConversation(joined,agent.me);
  const closed = !!result.stopped || elapsed(result.gate.task,agent.now());
  const replies = views.flatMap(view=>retained(view,agent.me,view===source ? scope.receipt : release));
  return {source,views,conversation,closed,replies,plan,release,result};
}

type FollowSnapshot = Snapshot & { replies:Delivery[]; plan?:string };

async function followEvent(snapshot:FollowSnapshot, chat:ReturnType<typeof discussion>, limit:number) {
  const {plan,release,replies} = snapshot;
  const event = {...plan && {plan,release},count:0,used:replies.length};
  if (snapshot.closed) return {...event,action:'closed'};
  if (event.used>=limit) return {...event,action:'limit'};
  const answer = await chat.next(snapshot);
  const unanswered = chat.unanswered();
  if (!answer) return unanswered.length ? {...event,action:'unanswered',unanswered} : undefined;
  const used = event.used+1;
  return {...event,action:used>=limit ? 'limit' : 'listen',count:1,used,answer,...unanswered.length && {unanswered}};
}

export function followUps(agent:ForumAgent, values:Options, runner:Runner, owner:string) {
  const participants = audience(agent,values,owner);
  let idle:Snapshot['idle'];
  return async (scope:JoinScope, observe?:ObservePlan) => {
    if (await idle?.()) return undefined;
    idle = undefined;
    const read = ()=>followSnapshot(agent,scope);
    const snapshot = await read();
    const chat = discussion(agent,values,runner,{...participants,read});
    const event = await followEvent(snapshot,chat,runner.limit);
    if (event) return event;
    const {result} = snapshot;
    observe?.(result);
    if (values.join || values.post) idle = idleConversation(agent,snapshot.source,result.gate,result.views);
    return undefined;
  };
}

export function followDirect(agent:ForumAgent, values:Options, runner:Runner, owner:string) {
  const participants = audience(agent,values,values.inbox ?? owner);
  return async ({only,visible,direct:eligible}:DirectTarget)=>{
    const read = async ()=>{
      const [thread] = await agent.threads(true,only);
      if (!thread || !visible(thread)) return {views:[],closed:true,replies:[]};
      const view = await agent.snapshot()(only,thread);
      const closed = elapsed(view.task,agent.now()) || !eligible(view);
      return {views:[view],closed,replies:retained(view,agent.me,view.task.adoption?.message ?? only)};
    };
    const snapshot = await read();
    if (snapshot.closed) return undefined;
    const chat = discussion(agent,values,runner,{...participants,read});
    return followEvent(snapshot,chat,runner.limit);
  };
}
