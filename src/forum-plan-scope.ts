import { summary, type ForumAgent, type RecordView } from './forum-agent.js';
import { draftBrief, releasedIds, unavailable } from './forum-publication.js';

export function originalPlan({ messages, task }: RecordView) {
  const opening = messages.find(m => m.id === task.adoption?.message);
  if (!messages[0] || !draftBrief(messages[0]) || !opening) throw Error(unavailable);
  return task.plan ?? opening.content.match(/ after <#(\d+)>/)?.[1];
}

type Audience = { origin: string; allow: (ids: string[]) => Promise<void>; beforeRead: (id: string) => Promise<void> };
type ReadOptions = { audience?: Audience; release?: string };

function memberIds(gate: RecordView, release?: string, origin?: string) {
  if (release !== undefined && gate.task.revision !== release) throw Error('Use this plan’s release ID for --after.');
  const ids = releasedIds(gate);
  if (origin && origin !== gate.thread.id && !ids.includes(origin)) throw Error(unavailable);
  return ids;
}

export async function readPlan(agent: ForumAgent, plan: string, trusted?: Set<string>, { audience, release }: ReadOptions = {}) {
  const [thread] = await agent.threads(true, plan);
  if (!thread || (trusted && !trusted.has(thread.owner_id))) throw Error('Choose a trusted plan publisher with --from.');
  const read = agent.snapshot(undefined, audience?.beforeRead, release !== undefined);
  const gate = await read(plan, thread);
  const ids = memberIds(gate, release, audience?.origin);
  await audience?.allow(ids);
  const views = await Promise.all(ids.map(id => read(id)));
  if (!views.every(view => view.thread.owner_id === thread.owner_id && originalPlan(view) === plan)) throw Error(unavailable);
  if (views.some(view => !!view.task.plan !== !!gate.task.operator)) throw Error(unavailable);
  const { operator, stopped } = gate.task;
  return { publisher: thread.owner_id, release: gate.task.revision, operator, stopped, views };
}

export async function planStatus(agent: ForumAgent, plan: string) {
  const { publisher, release, views, operator, stopped } = await readPlan(agent, plan);
  const counts: Record<string, number> = {};
  const tasks = views.map(view => {
    const { id, title, state, url, assignee, holder, review, waitingFor, archived, revision } = summary(view);
    counts[state] = (counts[state] ?? 0) + 1;
    return { id, title, state, url, assignee, holder, reviewer: review?.reviewer, waitingFor, archived, revision };
  });
  return { plan, publisher, release, ...operator && { operator }, ...stopped && { stopped }, counts, tasks };
}

export async function stopPlan(agent: ForumAgent, plan: string, release: string) {
  const gate = await agent.snapshot()(plan);
  if (gate.thread.owner_id !== agent.me || !gate.task.operator || gate.task.revision !== release)
    throw Error('Choose your own plan with a stop operator and its release ID.');
  const { stopped } = gate.task.stopped ? gate.task : await agent.change(plan, '!stop-plan', { expected:release, owner:agent.me });
  if (!stopped) throw Error('Unconfirmed plan stop. Check the release.');
  return { plan, release, stopped };
}
