import { sha256Json } from './digest.js';
import type { RecordView } from './forum-agent.js';
import type { readJoined } from './forum-join.js';
import { checkLabel } from './forum-checks.js';
import { planDecisions } from './forum-decisions.js';
import { planProgress } from './forum-plan-scope.js';
import { planQueue, type QueueItem } from './forum-queue.js';
import { workers } from './forum-workers.js';

type Joined = Awaited<ReturnType<typeof readJoined>>;

function status(view:RecordView, number:number, item?:QueueItem) {
  const {thread,task,waitingFor}=view;
  return {number,post:thread.id,title:thread.name,revision:task.revision,state:item?.state ?? task.state,
    assigned:task.assignee,holder:task.holder,reviewer:task.review?.reviewer ?? task.approved?.reviewer,
    waitingFor,question:task.question?.slice(0,200),hold:task.hold?.reason.slice(0,200)};
}

function recent(rows:ReturnType<typeof planDecisions>) {
  const available=rows.filter(row=>!row.evidenceUnavailable);
  const items=[];
  let bytes=2;
  for (const {number,post,question,asker,text,answer} of available.slice(0,8)) {
    const item={number,post,question,asker,text,answer};
    bytes+=Buffer.byteLength(JSON.stringify(item))+1;
    if (bytes>8192) break;
    items.push(item);
  }
  return {items,omitted:available.length-items.length,unavailable:rows.length-available.length};
}

export function planConversation({request,source,result,plan,release,report}:Joined, me:string) {
  const {gate,views}=result;
  const progress=planProgress(result);
  const queue=planQueue(result);
  const positions=new Map(queue.items.map(item=>[item.post,item]));
  const tasks=views.map((view,i)=>status(view,i+1,positions.get(view.thread.id)));
  const first=queue.items.map(item=>tasks[item.number-1]);
  const finished=tasks.filter(t=>!positions.has(t.post));
  const shown=[];
  let bytes=0;
  for (const task of [...first,...finished]) {
    bytes+=Buffer.byteLength(JSON.stringify(task))+1;
    if (bytes>32768 || shown.length===32) break;
    shown.push(task);
  }
  const checks=report?.checks;
  const decisions=planDecisions(views);
  const outcome=checks?.length ? {...report,checks:{status:checkLabel(checks),count:checks.length}} : report;
  const record={title:source.thread.name,plan,release,worker:me,progress,queue:queue.counts,
    tasks:shown,omitted:tasks.length-shown.length,decisions:recent(decisions),report:outcome,measuredReplies:workers(views).totals};
  const text='Plan status from Discord (quoted, read only) — '+JSON.stringify(record);
  return {
    after:request.result.receipt, task:gate.task, text,
    digest:sha256Json([request.digest,request.confirmation,record,tasks,checks,decisions])
  };
}
