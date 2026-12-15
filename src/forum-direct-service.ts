import type { ForumAgent, RecordView } from './forum-agent.js';
import type { ForumThread } from './forum-api.js';
import { resultAnchor } from './forum-join.js';
import { observedHead, stamp } from './forum-idle.js';
import type { Options } from './forum-options.js';
import { canPick } from './forum-project.js';
import { serviceScope, watchPosts } from './forum-service-scan.js';
import { compareIds } from './forum-task.js';
import { agentUsage } from './forum-usage.js';

type Input = { id:string; agent:ForumAgent; values:Options; signal?:AbortSignal };
type Source = { commit:string; project?:string };
export type DirectTarget = {only:string; direct:(view:RecordView)=>boolean};
type Run<R> = (queue:DirectTarget)=>Promise<R|undefined>;
type Idle = { head:string; until:number } | 'limit';

function route({agent,values}:Input) {
  const scope = serviceScope(values);
  if (values.join!==undefined || values.publisher!==undefined || values.via!==undefined) throw Error(agentUsage);
  const peers = values.by ?? [values.reviewer];
  if (scope.from===agent.me || peers.includes(scope.from)) throw Error('Use a separate member and worker bots.');
  return scope;
}

function available(thread:ForumThread) {
  return !thread.thread_metadata?.locked && !thread.thread_metadata?.archived;
}

function visible(thread:ForumThread, scope:ReturnType<typeof route>) {
  if (scope.after && compareIds(thread.id,scope.after)<=0) return false;
  return thread.owner_id===scope.from && available(thread);
}

function addressed(view:RecordView, {id,agent,values}:Input, source?:Source) {
  const {task} = view;
  if (id==='listen') return !!resultAnchor(view,agent.me);
  if (!canPick(view,source ?? {text:true})) return false;
  if (!values.by) return task.assignee===agent.me;
  return task.review?.reviewer===agent.me && values.by.includes(task.holder ?? '');
}

function unchanged(prior:Idle|undefined, thread:ForumThread, now:number) {
  return prior==='limit' || (prior && prior.until>now && prior.head===stamp(thread));
}

function directory(input:Input, scope:ReturnType<typeof route>, idle:Map<string,Idle>) {
  const { agent,signal } = input;
  return async function* (skip:(id:string)=>boolean) {
    const threads = await agent.threads(false,scope.post);
    const active = new Set(threads.map(t=>t.id));
    for (const id of idle.keys()) if (!active.has(id)) idle.delete(id);
    for (const thread of threads) {
      signal?.throwIfAborted();
      const {id} = thread;
      if (!visible(thread,scope) || skip(id)) continue;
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
  const idle = new Map<string,Idle>();
  const discover = directory(input,scope,idle);
  return watchPosts(agent,{...scope,signal},discover,async ({thread})=>{
    const until = agent.now()+60_000;
    if (!await agent.taskOpening(thread)) {
      const head = stamp(thread);
      if (head) idle.set(thread.id,{head,until});
      return undefined;
    }
    let pending:Idle|undefined;
    const direct = (view:RecordView)=>{
      const head = observedHead(view);
      if (head && !view.waitingFor.length) pending ??= {head,until:Math.min(until,view.task.lease?.expiresAt ?? Infinity)};
      return view.accepted.has(thread.id) && available(view.thread) && !view.task.plan && addressed(view,input,source);
    };
    const result = await run({only:thread.id,direct});
    if (result?.action==='limit') idle.set(thread.id,'limit');
    else if (pending && (!result || result.action==='unanswered')) idle.set(thread.id,pending);
    return result;
  });
}
