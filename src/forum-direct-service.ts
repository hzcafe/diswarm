import type { ForumAgent, RecordView } from './forum-agent.js';
import type { ForumThread } from './forum-api.js';
import { humanStarter } from './forum-discussion.js';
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

function route({agent,values}:Input) {
  const scope = serviceScope(values);
  if (values.join!==undefined || values.publisher!==undefined || values.via!==undefined) throw Error(agentUsage);
  const peers = values.by ?? [values.reviewer];
  if (scope.from===agent.me || peers.includes(scope.from)) throw Error('Use a separate member and worker bots.');
  const tag = values.tag && discordId(values.tag[0]);
  return {...scope,tag};
}

function available(thread:ForumThread) {
  return !thread.thread_metadata?.locked && !thread.thread_metadata?.archived;
}

function visible(thread:ForumThread, scope:ReturnType<typeof route>) {
  if (scope.after && compareIds(thread.id,scope.after)<=0) return false;
  if (scope.tag && !thread.applied_tags?.includes(scope.tag)) return false;
  return thread.owner_id===scope.from && available(thread);
}

function opening(view:RecordView, scope:ReturnType<typeof route>) {
  const {thread,messages,accepted,task} = view;
  const root = messages[0];
  if (!root || !humanStarter(thread,root) || task.plan || !visible(thread,scope)) return undefined;
  if (accepted.has(thread.id)) return thread.id;
  if (scope.tag && task.adoption) return task.adoption.message;
  return undefined;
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
    if (!queued && !await agent.taskOpening(thread,!!scope.tag)) {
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
