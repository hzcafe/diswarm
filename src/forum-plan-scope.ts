import { workers } from './forum-workers.js';
import { summary, type ForumAgent, type RecordView } from './forum-agent.js';
import { verifyOpening, verifyPublished, type Plan } from './forum-plan.js';
import { checkKinds, draftBrief, releasedIds, taskKind, unavailable } from './forum-publication.js';

export function originalPlan({ messages, task }: RecordView) {
  const opening = messages.find(m => m.id === task.adoption?.message);
  if (!messages[0] || !draftBrief(messages[0]) || !opening) throw Error(unavailable);
  return task.plan ?? opening.content.match(/ after <#(\d+)>/)?.[1];
}

export type Audience = { origin: string; allow: (ids: string[]) => Promise<void>; beforeRead: (id: string) => Promise<void> };
type ReadOptions = { audience?: Audience; release?: string; expected?: Plan; internal?: boolean };

function memberIds(gate: RecordView, release?: string, origin?: string) {
  if (release !== undefined && gate.task.revision !== release) throw Error('Use this plan’s release ID for --after.');
  const ids = releasedIds(gate);
  if (origin && origin !== gate.thread.id && !ids.includes(origin)) throw Error(unavailable);
  return ids;
}

function verifyMembers(views: RecordView[], gate: RecordView, expected?: Plan) {
  const { thread } = gate;
  const plan = thread.id;
  if (!views.every(view => view.thread.owner_id === thread.owner_id && originalPlan(view) === plan)) throw Error(unavailable);
  if (views.some(view => !!view.task.plan !== !!gate.task.operator)) throw Error(unavailable);
  if (expected) verifyPublished(expected, gate, views);
}

export async function readPlan(agent: ForumAgent, plan: string, trusted?: Set<string>, { audience, release, expected, internal }: ReadOptions = {}) {
  const [thread] = await agent.threads(true, plan);
  if (!thread || (trusted && !trusted.has(thread.owner_id))) throw Error('Choose a trusted plan publisher with --from.');
  const scope = new Set([plan]);
  const read = agent.snapshot(undefined, async id => {
    if ((expected || internal) && !scope.has(id)) throw Error(unavailable);
    await audience?.beforeRead(id);
  }, release !== undefined);
  const gate = await read(plan, thread);
  if (expected) verifyOpening(gate, expected.gate);
  const ids = memberIds(gate, release, audience?.origin);
  await audience?.allow(ids);
  for (const id of ids) scope.add(id);
  const views = await Promise.all(ids.map(id => read(id)));
  verifyMembers(views, gate, expected);
  const mixed = checkKinds(gate, views);
  const { operator, stopped } = gate.task;
  return { publisher: thread.owner_id, release: gate.task.revision, operator, stopped, views, gate, mixed };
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

export function planProgress(views: RecordView[]) {
  const open = views.filter(v => !['done','cancelled'].includes(v.task.state));
  const done = views.filter(v => v.task.state === 'done').length;
  const approved = views.filter(v => v.task.approved).length;
  const total = views.length;
  const cancelled = total - done - open.length;
  const terminal = total > 0 && open.length === 0;
  const stopped = views.some(v => v.task.stopped);
  const deadline = views[0]?.task.deadline;
  const timedOut = views.some(v => v.task.timedOut);
  const phase = !terminal ? activeState(open) : stopped ? 'stopped' : timedOut ? 'timedOut' : cancelled ? 'cancelled' : 'completed';
  return { phase, terminal, done, cancelled, approved, total, ...deadline && { deadline } } as const;
}

export async function planStatus(agent: ForumAgent, plan: string) {
  const { publisher, release, views, operator, stopped, mixed } = await readPlan(agent, plan);
  const counts: Record<string, number> = {};
  const tasks = views.map(view => {
    const { id, title, state, url, assignee, holder, review, waitingFor, archived, revision } = summary(view);
    counts[state] = (counts[state] ?? 0) + 1;
    return { id, title, ...mixed && { kind:taskKind(view.task) }, state, url, assignee, holder, reviewer: review?.reviewer, waitingFor, archived, revision };
  });
  return { plan, publisher, release, ...planProgress(views), ...operator && { operator }, ...stopped && { stopped }, counts, tasks, workers:workers(views) };
}

export async function stopPlan(agent: ForumAgent, plan: string, release: string) {
  const gate = await agent.snapshot()(plan);
  if (gate.thread.owner_id !== agent.me || !gate.task.operator || gate.task.revision !== release)
    throw Error('Choose your own plan with a stop operator and its release ID.');
  const { stopped } = gate.task.stopped ? gate.task : await agent.change(plan, '!stop-plan', { expected:release, owner:agent.me });
  if (!stopped) throw Error('Unconfirmed plan stop. Check the release.');
  return { plan, release, stopped };
}
