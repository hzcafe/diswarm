import { setTimeout as sleep } from 'node:timers/promises';
import { sha256Json } from './digest.js';
import type { ForumAgent, RecordView } from './forum-agent.js';
import { attachmentVersion } from './forum-api.js';
import { ReplyStopped, resultContext } from './forum-chat.js';
import { beforeDeadline, elapsed } from './forum-deadline.js';
import { checkoutEvidence, downloadPatch, verifyResult } from './forum-evidence.js';
import { pickupGuidance } from './forum-guidance.js';
import { whileCurrent } from './forum-inference.js';
import { joinScope, readJoined, resultAnchor } from './forum-join.js';
import { nativeReply, type Harness, type Respond } from './forum-native.js';
import type { Options } from './forum-options.js';
import { chatPrompt } from './forum-prompt.js';
import { draftBrief } from './forum-publication.js';
import { decisions } from './forum-question.js';
import { compareIds, discordId, textLimit } from './forum-task.js';
import { agentUsage } from './forum-usage.js';

type Runner = { harness:Harness; limit:number; seconds:number; respond?:Respond; signal?:AbortSignal };
type Snapshot = { views:RecordView[]; release?:string; closed:boolean };
type Source = { read:()=>Promise<Snapshot>; owner:string; me:string; actors:Set<string>; bot:false };
type Delivery = { post:string; input:string; reply:string };
type Prompt = ReturnType<typeof chatPrompt>;

function direct(agent:ForumAgent, values:Options, owner:string) {
  if (values.publisher!==undefined || values.via!==undefined) throw Error(agentUsage);
  const post = discordId(values.result);
  return async () => {
    const [thread] = await agent.threads(true,post);
    if (thread?.owner_id!==owner) throw Error('Choose a task created by the trusted member.');
    const view = await agent.snapshot()(post,thread);
    if (view.task.plan || view.messages[0]?.author.bot) throw Error('Use --join for a published plan.');
    return {views:[view], closed:['discussion','cancelled'].includes(view.task.state)};
  };
}

function joined(agent:ForumAgent, url:string, values:Options) {
  const scope = joinScope(agent,url,values);
  return async () => {
    const {result,release} = await readJoined(agent,scope);
    return { views:result.views, release, closed:!!result.stopped || elapsed(result.gate.task,agent.now()) };
  };
}

function ownerFor(values:Options) {
  if (values.post!==undefined || values.after!==undefined || values['from-bot']!==undefined ||
      values.from?.length!==1 || (values.join!==undefined && values.result!==undefined)) throw Error(agentUsage);
  return discordId(values.from[0]);
}

function sourceFor(agent:ForumAgent, values:Options):Source {
  const owner = ownerFor(values);
  const actors = new Set([owner,...(values.by ?? []).map(discordId)]);
  if (actors.has(agent.me)) throw Error('Choose a different sender from the worker bot.');
  const read = values.join===undefined ? direct(agent,values,owner) : joined(agent,values.join,values);
  return {read,owner,me:agent.me,actors,bot:false};
}

function pending(view:RecordView, source:Source, release?:string, target?:string) {
  const message = resultAnchor(view,source.me);
  if (!message) return undefined;
  const { task,thread,messages,accepted } = view;
  const turn = resultContext(view,source,{completion:task.revision,message,owner:source.owner},target);
  if (!turn) return undefined;
  const controls = messages.filter(m=>m.id===thread.id || accepted.has(m.id)).map(attachmentVersion);
  const digest = sha256Json([release,thread.name,thread.owner_id,task,controls,checkoutEvidence(view),turn.digest]);
  return {view,turn,digest,post:thread.id};
}
type Pending = NonNullable<ReturnType<typeof pending>>;

async function evidence(view:RecordView) {
  const {task,thread,messages} = view;
  const root = messages[0];
  if (!root || root.edited_timestamp || root.webhook_id) throw Error('Task starter is unavailable.');
  const result = await verifyResult(view);
  const patch = task.approved && await patchText(view,task.approved);
  const record = {title:thread.name,request:draftBrief(root) ?? root.content,author:task.holder,approved:task.approved,
    guidance:pickupGuidance(view), ...decisions(view), result,patch};
  return 'Completed task evidence (quoted, read only) — '+JSON.stringify(record);
}

async function patchText(view:RecordView, patch:NonNullable<RecordView['task']['approved']>) {
  const {data} = await downloadPatch(view,patch.message,patch.hash);
  if (data.length>textLimit || data.includes(0) || data.includes('GIT binary patch'))
    throw Error('Use checkout for binary or large patches.');
  return new TextDecoder('utf-8',{fatal:true}).decode(data);
}

function guard(source:Source, selected:Pending, signal?:AbortSignal) {
  return async ()=>{
    signal?.throwIfAborted();
    const {views,release,closed} = await source.read();
    const view = views.find(v=>v.thread.id===selected.post);
    if (closed || !view) throw new ReplyStopped();
    const fresh = pending(view,source,release,selected.turn.input.id);
    if (!fresh || fresh.digest!==selected.digest) throw Error('The task or discussion changed before delivery.');
    signal?.throwIfAborted();
    return view;
  };
}

async function deliver(agent:ForumAgent, selected:Pending, prompt:Awaited<ReturnType<Prompt>>, options:Runner & {source:Source}) {
  const {signal,harness,respond=nativeReply} = options;
  const current = guard(options.source,selected,signal);
  const check = async ()=>{await current();};
  await check();
  const reply = await whileCurrent(signal,check,parent=>beforeDeadline(selected.view.task,agent.now,parent,active=>
    respond(harness,prompt.text,active,{pngs:prompt.pngs})));
  const input = selected.turn.input.id;
  const sent = await agent.answer(selected.post,input,reply.trim(),async ()=>{
    const fresh = await current();
    await evidence(fresh);
    if (fresh.task.approved || checkoutEvidence(fresh).resultFile) await check();
    signal?.throwIfAborted();
  });
  return {post:selected.post,input,reply:sent.id};
}

function ordered(source:Source, snapshot:Snapshot) {
  const turns = snapshot.views.flatMap(view=>pending(view,source,snapshot.release) ?? []);
  return turns.toSorted((a,b)=>compareIds(a.turn.input.id,b.turn.input.id));
}

export async function listenResults(agent:ForumAgent, values:Options, runner:Runner) {
  const source = sourceFor(agent,values);
  const receipts:Delivery[] = [], prepare = chatPrompt(values.images);
  const failed = new Map<string,string>();
  async function next(snapshot:Snapshot) {
    for (const item of ordered(source,snapshot)) {
      let prompt;
      try { prompt = await prepare(item.turn.history,agent.me,await evidence(item.view)); }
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
  const duration = runner.seconds*1000;
  let end = Date.now()+duration;
  while (receipts.length<runner.limit) {
    runner.signal?.throwIfAborted();
    const snapshot = await source.read();
    if (snapshot.closed) break;
    const receipt = await next(snapshot);
    if (receipt) {
      receipts.push(receipt);
      end = Date.now()+duration;
      continue;
    }
    if (Date.now()>=end) break;
    await sleep(Math.min(end-Date.now(),3000),undefined,{signal:runner.signal});
  }
  const unanswered = [...failed].map(([post,input])=>({post,input,reason:'prompt'}));
  return {me:agent.me,harness:runner.harness,receipts,...unanswered.length && {unanswered}};
}
