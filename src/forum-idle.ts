import { sha256Json } from './digest.js';
import type { Discussion, ForumAgent, RecordView } from './forum-agent.js';
import type { ForumThread } from './forum-api.js';

type Plan = { gate:RecordView; views:RecordView[] };
export type ObservePlan = (plan:Plan)=>void;
type Proposal = { source:string; sourceHead?:string };
type Heads = Map<string,string | null>;
type Idle = { heads:Heads; until:number };

export function stamp(thread:ForumThread) {
  const {last_message_id,owner_id,name,thread_metadata,applied_tags} = thread;
  if (!last_message_id || !thread_metadata || thread_metadata.archived) return undefined;
  return sha256Json([last_message_id,owner_id,name,thread_metadata,applied_tags]);
}

export function observedHead({thread,messages}:Discussion) {
  if (thread.last_message_id!==messages.at(-1)?.id) return undefined;
  return stamp(thread);
}

function same(heads:Heads, active:ReadonlyMap<string,ForumThread>) {
  for (const [id,head] of heads) {
    const thread = active.get(id);
    if (head===null ? !!thread : !thread || stamp(thread)!==head) return false;
  }
  return true;
}

// Discord's last_message_id can miss edits and deletions. These hints only defer an idle read.
function snapshot({source,sourceHead}:Proposal, {gate,views}:Plan, start:number) {
  if (!sourceHead) return undefined;
  const heads:Heads = new Map([[source,sourceHead]]);
  let until = Math.min(start+60_000,gate.task.deadline ?? Infinity);
  for (const view of [gate,...views]) {
    const head = view.thread.thread_metadata?.archived ? null : observedHead(view);
    if (head===undefined) return undefined;
    heads.set(view.thread.id,head);
    until = Math.min(until,view.task.lease?.expiresAt ?? Infinity);
  }
  return {heads,until};
}

export function idleConversation(agent:ForumAgent, source:Discussion, gate:RecordView, views:RecordView[]=[]) {
  const proposal = {source:source.thread.id,sourceHead:observedHead(source)};
  const idle = snapshot(proposal,{gate,views},agent.now());
  if (!idle) return undefined;
  return async () => {
    if (agent.now()>=idle.until) return false;
    const active = new Map<string,ForumThread>();
    for (const id of idle.heads.keys()) {
      const [thread] = await agent.threads(true,id);
      if (thread && !thread.thread_metadata?.archived) active.set(id,thread);
    }
    return agent.now()<idle.until && same(idle.heads,active);
  };
}

export function idlePlans(now:()=>number) {
  const entries = new Map<string,Idle>();
  function reconcile(threads:ForumThread[]) {
    if (!entries.size) return;
    const active = new Map(threads.map(thread=>[thread.id,thread]));
    const time = now();
    for (const [id,entry] of entries)
      {if (time>=entry.until || !same(entry.heads,active)) entries.delete(id);}
  }

  function skip(id:string) {
    const entry = entries.get(id);
    if (!entry) return false;
    if (now()<entry.until) return true;
    entries.delete(id);
    return false;
  }

  async function scan<T>(request:Proposal, run:(observe:ObservePlan)=>Promise<T>) {
    const start = now();
    let pending:Idle | undefined;
    const result = await run(plan=>{pending=snapshot(request,plan,start);});
    if (!result && pending && pending.until>now()) entries.set(request.source,pending);
    return result;
  }

  return {skip,scan,reconcile};
}
