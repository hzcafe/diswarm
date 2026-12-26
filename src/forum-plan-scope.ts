import { additions, type Pending } from './forum-additions.js';
import { elapsed } from './forum-deadline.js';
import { compareIds } from './forum-task.js';
import { planQueue } from './forum-queue.js';
import { workers } from './forum-workers.js';
import { summary, type ForumAgent, type RecordView } from './forum-agent.js';
import { verifyAddition, verifyOpening, verifyPublished, type Plan } from './forum-plan.js';
import { checkKinds, draftBrief, releasedIds, taskKind, unavailable } from './forum-publication.js';

export function originalPlan({ messages, task }: RecordView) {
  const opening = messages.find(m => m.id === task.adoption?.message);
  if (!messages[0] || !draftBrief(messages[0]) || !opening) throw new Error(unavailable);
  return task.plan ?? opening.content.match(/ after <#(\d+)>/)?.[1];
}

export type Audience = { origin: string; allow: (ids: string[]) => Promise<void>; beforeRead: (id: string) => Promise<void> };
type ReadOptions = { audience?: Audience; release?: string; expected?: Plan; internal?: boolean };

function memberIds(gate: RecordView, release?: string, origin?: string) {
  if (release !== undefined && gate.task.revision !== release) throw new Error('Use this plan’s release ID for --after.');
  const initial = releasedIds(gate);
  const extra = gate.task.additions ? additions(gate,initial) : undefined;
  const ids = extra?.ids ?? initial;
  if (origin && origin !== gate.thread.id && !ids.includes(origin)) throw new Error(unavailable);
  return { ids,extra,initial };
}

function verifyMembers(views: RecordView[], gate: RecordView, members:ReturnType<typeof memberIds>, expected?: Plan) {
  const { thread } = gate;
  const plan = thread.id;
  if (!views.every(view => view.thread.owner_id === thread.owner_id && originalPlan(view) === plan)) throw new Error(unavailable);
  if (views.some(view => !!view.task.plan !== !!gate.task.operator)) throw new Error(unavailable);
  const initial = views.slice(0,members.initial.length);
  if (expected) verifyPublished(expected, gate, initial);
  for (const view of views.slice(initial.length)) {
    const added = members.extra?.members.get(view.thread.id);
    if (!added) throw new Error(unavailable);
    verifyAddition({gate,views:initial},view,added);
  }
  return checkKinds(gate,initial);
}

export async function readPlan(agent: ForumAgent, plan: string, trusted?: Set<string>, { audience, release, expected, internal }: ReadOptions = {}) {
  const [thread] = await agent.threads(true, plan);
  if (!thread || (trusted && !trusted.has(thread.owner_id))) throw new Error('Choose a trusted plan publisher with --from.');
  const scope = new Set([plan]);
  const read = agent.snapshot(undefined, async id => {
    if ((expected || internal) && !scope.has(id)) throw new Error(unavailable);
    await audience?.beforeRead(id);
  }, release !== undefined);
  const gate = await read(plan, thread);
  if (expected) verifyOpening(gate, expected.gate);
  const members = memberIds(gate, release, audience?.origin);
  const { ids,extra } = members;
  await audience?.allow(ids);
  for (const id of ids) scope.add(id);
  const views = await Promise.all(ids.map(id => read(id)));
  const mixed = verifyMembers(views, gate, members, expected);
  const { operator, stopped } = gate.task;
  const pending = activeRequest(gate,agent.now(),views,extra?.pending);
  return { extra,pending,publisher: thread.owner_id, release: gate.task.revision, operator, stopped, views, gate, mixed };
}

export function unfinished({task}:RecordView) {
  return task.state!=='done' && task.state!=='cancelled';
}

function activeRequest(gate:RecordView, now:number, views:RecordView[], request?:Pending) {
  if (!request || gate.task.stopped || elapsed(gate.task,now)) return undefined;
  const open = views.some(view=>unfinished(view) || compareIds(view.task.revision,request.id)>0);
  return open ? request : undefined;
}

function activeState(views: RecordView[]) {
  const active = views.filter(view => !view.thread.thread_metadata?.archived);
  if (active.some(v => v.task.state === 'claimed')) return 'running';
  if (active.some(v => v.task.state === 'ready' && !v.waitingFor.length)) return 'ready';
  if (active.some(v => v.task.state === 'review')) return 'review';
  if (views.some(v => v.task.state === 'failed')) return 'failed';
  if (views.some(v => v.thread.thread_metadata?.archived || v.task.state === 'blocked')) return 'blocked';
  return 'waiting';
}

function endState(views:RecordView[], cancelled:number) {
  if (views.some(v=>v.task.stopped)) return 'stopped';
  if (views.some(v=>v.task.timedOut)) return 'timedOut';
  return cancelled ? 'cancelled' : 'completed';
}

type ProgressInput = Pick<Awaited<ReturnType<typeof readPlan>>, 'gate' | 'views' | 'pending'>;

export function planProgress({gate,views,pending}:ProgressInput) {
  const open = views.filter(unfinished);
  const done = views.filter(v => v.task.state === 'done').length;
  const evidenceIssues = views.filter(v => v.evidenceIssue).length;
  const approved = views.filter(v => v.task.approved).length;
  const total = views.length;
  const cancelled = total - done - open.length;
  const terminal = total > 0 && open.length === 0 && !pending;
  const {deadline,pickup} = gate.task;
  const phase = terminal ? endState(views,cancelled) : pickup?.paused ? 'paused' : activeState(open);
  return { ...pickup && { pickup }, ...pending && { pendingTask:pending.id }, phase, terminal, done, cancelled, approved, total, ...evidenceIssues && { evidenceIssues }, ...deadline && { deadline } } as const;
}

export async function planStatus(agent: ForumAgent, plan: string) {
  const snapshot = await readPlan(agent, plan);
  const { gate, publisher, release, views, operator, stopped, mixed } = snapshot;
  const counts: Record<string, number> = {};
  const tasks = views.map(view => {
    const { id, title, state, url, assignee, holder, review, waitingFor, archived, revision } = summary(view);
    counts[state] = (counts[state] ?? 0) + 1;
    return { id, title, ...mixed && { kind:taskKind(view.task) }, state, url, assignee, holder, reviewer: review?.reviewer, waitingFor, ...view.evidenceIssue && { evidenceIssue:view.evidenceIssue }, archived, revision };
  });
  return { plan, publisher, release, ...gate.task.projectBase && { projectBase:gate.task.projectBase }, ...gate.task.team && {team:gate.task.team}, ...planProgress(snapshot), ...operator && { operator }, ...stopped && { stopped }, counts, tasks, workers:workers(views), queue:planQueue(snapshot) };
}

export async function stopPlan(agent: ForumAgent, plan: string, release: string) {
  const gate = await agent.snapshot()(plan);
  if (gate.thread.owner_id !== agent.me || !gate.task.operator || gate.task.revision !== release)
    {throw new Error('Choose your own plan with a stop operator and its release ID.');}
  const { stopped } = gate.task.stopped ? gate.task : await agent.change(plan, '!stop-plan', { expected:release, owner:agent.me });
  if (!stopped) throw new Error('Unconfirmed plan stop. Check the release.');
  return { plan, release, stopped };
}
