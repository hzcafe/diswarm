import type { RecordView } from './forum-agent.js';
import { postedAt } from './forum-deadline.js';
import type { readPlan } from './forum-plan-scope.js';

type Plan = Awaited<ReturnType<typeof readPlan>>;
export const filters = ['all','ready','review','claimed','waiting'] as const;
export type QueueFilter = typeof filters[number];
type State = 'evidence'|'ready'|'review'|'claimed'|'question'|'held'|'failed'|'archived'|'prerequisite'|'stranded'|'paused';
type Position = { state:State; since?:number; actor?:string };
export type QueueItem = Position & { post:string; number:number };

export function lane({state}:QueueItem) {
  if (state==='claimed' || state==='review' || state==='ready') return state;
  return 'waiting';
}

function available(view:RecordView, admitted:number, cancelled:Map<string,number>):Position {
  const {task,waitingFor,readyAfter} = view;
  const opened = Math.max(admitted,postedAt(task.revision),task.expired?.at ?? 0);
  if (waitingFor.length) {
    const first = Math.min(...waitingFor.map(id=>cancelled.get(id) ?? Infinity));
    if (first<Infinity) return {state:'stranded',since:Math.max(opened,first),actor:task.assignee};
    return {state:'prerequisite',since:opened,actor:task.assignee};
  }
  const since = Math.max(opened,readyAfter ? postedAt(readyAfter) : 0,task.pickup ? postedAt(task.pickup.id) : 0);
  return {state:task.pickup?.paused?'paused':'ready',since,actor:task.assignee};
}

function position(view:RecordView, admitted:number, cancelled:Map<string,number>):Position | undefined {
  const {task,thread} = view;
  if (view.evidenceIssue) return {state:'evidence'};
  if (task.state==='done' || task.state==='cancelled') return undefined;
  if (thread.thread_metadata?.archived) return {state:'archived'};
  if (task.hold) return {state:'held',since:postedAt(task.hold.id)};
  if (task.questionId) return {state:'question',since:postedAt(task.questionId)};
  if (task.state==='ready') return available(view,admitted,cancelled);
  return active(view);
}

function active({task,reviewSince}:RecordView):Position | undefined {
  if (task.state==='claimed') return {state:'claimed',since:postedAt(task.lease?.id ?? task.revision),actor:task.holder};
  if (task.state==='review') return {state:'review',since:postedAt(reviewSince ?? task.revision),actor:task.review?.reviewer};
  if (task.state==='failed') return {state:'failed',since:postedAt(task.revision)};
  return undefined;
}

export function planQueue({views,gate,extra,pending}:Plan) {
  const cancelled = new Map(views.filter(v=>v.task.state==='cancelled').map(v=>[v.thread.id,postedAt(v.task.revision)]));
  const counts = { all:0, ready:0, review:0, claimed:0, waiting:0 };
  const items:QueueItem[] = [];
  for (const [index,view] of views.entries()) {
    const post = view.thread.id;
    const admitted = extra?.members.get(post)?.receipt ?? gate.task.revision;
    const slot = position(view,postedAt(admitted),cancelled);
    if (!slot) continue;
    const item = {number:index+1, post, ...slot};
    counts[lane(item)]++;
    items.push(item);
  }
  counts.all = items.length;
  items.sort((a,b)=>(a.since ?? Infinity)-(b.since ?? Infinity) || a.number-b.number);
  return {counts,items,...pending && {publishingSince:postedAt(pending.id)}};
}
