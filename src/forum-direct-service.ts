import type { ForumAgent, RecordView } from './forum-agent.js';
import type { ForumThread } from './forum-api.js';
import { humanStarter } from './forum-discussion.js';
import { leadOpening, type Lead } from './forum-lead.js';
import { resultAnchor } from './forum-join.js';
import { observedHead, stamp } from './forum-idle.js';
import type { Options } from './forum-options.js';
import { canPick } from './forum-project.js';
import { Deferred, serviceScope, watchPosts } from './forum-service-scan.js';
import { compareIds, discordId } from './forum-task.js';
import { agentUsage } from './forum-usage.js';

type Input = { id:string; agent:ForumAgent; values:Options; signal?:AbortSignal };
type Source = { commit:string; project?:string };
export type DirectTarget = {only:string; visible:(thread:ForumThread)=>boolean; direct:(view:RecordView)=>boolean};
type Run<R> = (queue:DirectTarget)=>Promise<R|undefined>;
type Idle = { head:string; until:number } | 'limit';

function delegation(values:Options):Lead|undefined {
  if (values['from-bot']===undefined) {
    if (values.inbox!==undefined || values.via!==undefined) throw new Error(agentUsage);
    return undefined;
  }
  if (values.from!==undefined || !values.tag) throw new Error(agentUsage);
  const bot = discordId(values['from-bot']); const member = discordId(values.inbox); const bridge = discordId(values.via);
  if (new Set([bot,member,bridge]).size!==3) throw new Error('Use distinct lead, member and bridge identities.');
  return {bot,member,bridge};
}

function route(input:Input) {
  const {agent,values} = input;
  if (values.join!==undefined || values.publisher!==undefined) throw new Error(agentUsage);
  const lead = delegation(values);
  const scope = serviceScope(lead ? {...values,from:[lead.bot]} : values);
  const reserved = lead ? [lead.member,lead.bridge,lead.bot] : [scope.from];
  const peers = values.by ?? [values.reviewer];
  if (reserved.some(id=>id===agent.me || peers.includes(id))) throw new Error('Use separate member and worker identities.');
  const tag = values.tag && discordId(values.tag[0]);
  return {...scope,tag,lead};
}

function available(thread:ForumThread) {
  return !thread.thread_metadata?.locked && !thread.thread_metadata?.archived;
}

function visible(thread:ForumThread, scope:ReturnType<typeof route>) {
  if (scope.after && compareIds(thread.id,scope.after)<=0) return false;
  if (scope.tag && !thread.applied_tags?.includes(scope.tag)) return false;
  return thread.owner_id===scope.from && available(thread);
}

function memberOpening({thread,messages,accepted,task}:RecordView, tag?:string) {
  const root = messages[0];
  if (!root || !humanStarter(thread,root)) return undefined;
  if (accepted.has(thread.id)) return thread.id;
  return tag ? task.adoption?.message : undefined;
}

function opening(view:RecordView, scope:ReturnType<typeof route>) {
  if (view.task.plan || !visible(view.thread,scope)) return undefined;
  if (!scope.lead) return memberOpening(view,scope.tag);
  if (view.task.inboxFor!==scope.lead.member || view.task.inboxBot!==scope.lead.bridge) return undefined;
  const id = leadOpening(view.thread,view.messages,scope.lead);
  return id && view.accepted.has(id) ? id : undefined;
}

function addressed(view:RecordView, {id,agent,values}:Input, source?:Source) {
  const {task} = view;
  if (id==='listen') return !!resultAnchor(view,agent.me);
  if (!canPick(view,source ?? {text:true})) return false;
  if (!values.by) return task.assignee===agent.me || (!!values.pool && !task.assignee);
  return task.review?.reviewer===agent.me && values.by.includes(task.holder ?? '');
}

function unchanged(prior:Idle|undefined, thread:ForumThread, now:number) {
  return prior==='limit' || (prior && prior.until>now && prior.head===stamp(thread));
}

type Entry = {source:string;thread:ForumThread;opening?:string};

function canDefer({task,waitingFor}:RecordView) {
  return !task.assignee && task.state==='ready' && !waitingFor.length;
}

function observed(view:RecordView, head:string|undefined, until:number) {
  if (!head || view.waitingFor.length || head!==observedHead(view)) return undefined;
  return {head,until:Math.min(until,view.task.lease?.expiresAt ?? Infinity)};
}

function directory(input:Input, scope:ReturnType<typeof route>, idle:Map<string,Idle>) {
  const { agent,signal } = input;
  return async function* (skip:(id:string)=>boolean):AsyncGenerator<Entry> {
    const threads = await agent.threads(false,scope.post);
    const active = new Set(threads.filter(t=>visible(t,scope)).map(t=>t.id));
    for (const id of idle.keys()) if (!active.has(id)) idle.delete(id);
    for (const thread of threads) {
      signal?.throwIfAborted();
      const {id} = thread;
      if (!active.has(id) || skip(id)) continue;
      if (unchanged(idle.get(id),thread,agent.now())) continue;
      idle.delete(id);
      yield {source:id,thread};
    }
  };
}

export function directScan<R extends {action:string}>(input:Input, prepare:(owner:string)=>Run<R>, source?:Source) {
  const {agent,signal} = input;
  const scope = route(input);
  const run = prepare(scope.from);
  const selected = (thread:ForumThread)=>visible(thread,scope);
  const idle = new Map<string,Idle>();
  const discover = directory(input,scope,idle);
  return watchPosts(agent,{...scope,signal},discover,async entry=>{
    const {thread,opening:queued} = entry;
    const until = agent.now()+60_000;
    const head = stamp(thread);
    if (!queued && !await agent.taskOpening(thread,!!scope.tag,scope.lead)) {
      if (head) idle.set(thread.id,{head,until});
      return undefined;
    }
    let later:Deferred<Entry>|undefined;
    let pending:Idle|undefined;
    let start = queued;
    const direct = (view:RecordView)=>{
      pending = observed(view,head,until);
      const current = opening(view,scope);
      if (!current || !addressed(view,input,source)) return false;
      if (!start && input.values.pool && canDefer(view)) {
        later = new Deferred({...entry,opening:current});
        return false;
      }
      start ??= current;
      return start===current;
    };
    const result = await run({only:thread.id,visible:selected,direct});
    if (later) return later;
    if (result?.action==='limit') idle.set(thread.id,'limit');
    else if (pending && (!result || result.action==='unanswered')) idle.set(thread.id,pending);
    return result;
  });
}
