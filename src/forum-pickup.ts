import type { ObservePlan } from './forum-idle.js';
import { canWork } from './forum-team.js';
import { setTimeout as sleep } from 'node:timers/promises';
import { nextDeadline } from './forum-deadline.js';
import { sha256Json } from './digest.js';
import { summary, type ForumAgent, type RecordView } from './forum-agent.js';
import type { Plan } from './forum-plan.js';
import { planProgress, readPlan } from './forum-plan-scope.js';
import { finishedPost, nextClaim, requestKeys, type Rounds } from './forum-rounds.js';
import { canPick } from './forum-project.js';
import { ClaimTaken } from './forum-claims.js';

type Pickup = Wait & { reviewer?:string; from: string[]; lease: number; request?: string; text?: boolean; commit?: string; project?: string };

function unavailable(view:RecordView) {
  return view.thread.thread_metadata?.archived || view.waitingFor.length || view.task.pickup?.paused;
}

function candidates(views: RecordView[], actor: string) {
  const assigned = []; const available = [];
  let deadline = Infinity;
  for (const view of views) {
    if (unavailable(view)) continue;
    const { task } = view;
    if (task.lease) deadline = Math.min(deadline, task.lease.expiresAt);
    if (task.state !== 'ready') continue;
    if (!task.assignee) available.push(view);
    else if (task.assignee === actor) assigned.push(view);
  }
  return { queue: [...assigned, ...available], deadline };
}

async function acquire(agent: ForumAgent, visible: RecordView[], options: Pickup, content: string) {
  const matching = visible.filter(view => canPick(view, options) && canWork(view.task.team,agent.me,options.reviewer));
  const { queue, deadline } = candidates(matching, agent.me);
  for (const view of queue) {
    // A synchronized pool can otherwise fill every post with losing claims before the winner is visible.
    if (options.direct && !view.task.assignee) await sleep(Math.random()*1000,undefined,{signal:options.signal});
    try {
      const result = await agent.change(view.thread.id, content, { owner: view.thread.owner_id, expected: view.task.revision,
        check: fresh => {
          options.signal?.throwIfAborted();
          if (!matchesDirect(fresh,options)) throw new ClaimTaken('Assignment changed.');
          if (fresh.task.pickup?.paused) throw new ClaimTaken('Pickup paused.');
          if (!canWork(fresh.task.team,agent.me,options.reviewer)) throw new Error('The plan team changed.');
          if (!canPick(fresh, options) || fresh.task.commit !== view.task.commit) throw new Error('The task commit changed before pickup.');
        } });
      return { result, deadline };
    } catch (error) {
      if (!(error instanceof ClaimTaken)) throw error;
    }
  }
  return { result: undefined, deadline };
}

export type QueueScope = {
  only?:string; visible?:(thread:RecordView['thread'])=>boolean; direct?:(view:RecordView)=>boolean;
  plan?:string; release?:string; expected?:Plan; observe?:ObservePlan;
};
export function matchesDirect(view:RecordView, {direct}:Pick<QueueScope,'direct'>) {
  return !direct || direct(view);
}

type Wait = QueueScope & { seconds: number; archived?: boolean; signal?: AbortSignal };
type Attempt<T> = (views: Array<RecordView | null | undefined>, closed: boolean) => Promise<{ result?: T; deadline?: number }>;

async function poll(agent: ForumAgent, options: Wait, trusted: Set<string>, previous?: string) {
  if (options.plan) {
    const plan = await readPlan(agent, options.plan, trusted, { release:options.release, expected:options.expected });
    options.observe?.(plan);
    return { views:plan.views, closed:planProgress(plan).terminal };
  }
  const threads = await agent.threads(!!options.archived, options.only);
  if (options.visible && !threads.some(options.visible)) return undefined;
  const version = sha256Json(threads.map(t => [t.id, t.last_message_id, t.owner_id, t.thread_metadata?.archived]));
  if (version === previous) return undefined;
  const { views } = await agent.collect(threads.filter(t => trusted.has(t.owner_id)));
  if (views[0] && !matchesDirect(views[0],options)) return undefined;
  return { version, views, closed:!!options.only && views.every(finishedPost) };
}

export async function waitForReady<T>(agent: ForumAgent, options: Wait, trusted: Set<string>, attempt: Attempt<T>): Promise<T | undefined> {
  const end = Date.now() + options.seconds * 1000;
  let heads: string | undefined; let recheck = 0;
  for (;;) {
    options.signal?.throwIfAborted();
    const page = await poll(agent, options, trusted, Date.now() >= recheck ? undefined : heads);
    options.signal?.throwIfAborted();
    if (page) {
      const { result, deadline = Infinity } = await attempt(page.views, page.closed);
      if (result !== undefined) return result;
      heads = page.version;
      const wake = page.views.reduce((at,v) => v ? Math.min(at,nextDeadline(v.task)) : at, deadline);
      recheck = Math.min(end, Date.now() + Math.min(30000, wake - agent.now()));
    }
    if (Date.now() >= end) return undefined;
    await sleep(Math.min(recheck - Date.now(), 5000, options.seconds * 500), undefined, { signal: options.signal });
  }
}

function trustedOwners(agent: ForumAgent, options: Pickup) {
  return new Set(options.commit || options.text ? options.from : [agent.me, ...options.from]);
}

export async function nextReady(agent: ForumAgent, options: Pickup, rounds?: Rounds) {
  const trusted = trustedOwners(agent, options);
  const keys = options.request ? requestKeys(agent, options.request, rounds?.limit ?? 1, options.plan) : [];
  const command = '!claim ' + options.lease + (options.project ? ' in ' + options.project + ' at ' + options.commit : '');
  let index = rounds?.completed ?? 0;
  const waiting = { ...options, archived: !!options.request && !options.only };
  const selected = await waitForReady<ReturnType<typeof summary> | null>(agent, waiting, trusted, async (views, closed) => {
    options.signal?.throwIfAborted();
    if (keys.length && views.includes(undefined)) throw new Error('Cannot check prior pickup receipts while a trusted post is unavailable.');
    const visible = views.filter((v): v is RecordView => !!v);
    const plan = nextClaim(visible, agent.me, keys, { command, rounds, plan:options.plan });
    index = plan.index;
    if (!('content' in plan)) return plan.held ? { result: summary(plan.held) } : { deadline: plan.waitUntil };
    if (!plan.content || closed) return { result: null };
    return acquire(agent, visible, options, plan.content);
  });
  return { selected, index };
}

export async function takeReady(agent: ForumAgent, options: Pickup) {
  const { selected } = await nextReady(agent, options);
  if (!selected) throw new Error('No ready task for this agent among trusted authors.');
  return selected;
}
