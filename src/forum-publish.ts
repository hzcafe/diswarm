import { observedHead, type ObservePlan } from './forum-idle.js';
import { setTimeout as sleep } from 'node:timers/promises';
import { ForumAgent, type Discussion } from './forum-agent.js';
import type { Source } from './forum-assembly.js';
import { getMessage, type ForumThread, type Transport } from './forum-api.js';
import { draftPlan, type Planner } from './forum-draft.js';
import { missing } from './forum-discussion.js';
import { compareIds } from './forum-task.js';
import { planStarter } from './session-post.js';
import { verifyLocalBase } from './forum-project.js';
import { projectBaseLine } from './forum-publication.js';
import { releasePlan } from './forum-plan.js';
import { changed, planRequest, proposal, released, type Route } from './forum-proposal.js';

export type PublishOptions = Route & { observe?:ObservePlan; expand?:boolean; report?: boolean; source?: Source; post?: string; seconds: number; planner?: Planner; signal?: AbortSignal };
export { planRequest };
export { sameRelease } from './forum-proposal.js';
export type Confirmed = ReturnType<typeof planRequest> & { confirmation: string };

async function verifiedPin(request:Confirmed, source?:Source) {
  if (!request.pin) return undefined;
  if (!source || source.project!==request.project) throw new Error('Use serve publish with the trusted project, base commit and repository.');
  await verifyLocalBase(source);
  return source.commit;
}

async function deliver(agent: ForumAgent, rest: Transport, route: PublishOptions, request: Confirmed) {
  const { source, confirmation } = request;
  const projectBase = await verifiedPin(request,route.source);
  const plan = projectBase ? request.bind(projectBase) : request.plan;
  function check(view: Discussion) {
    const fresh = planRequest(view, route);
    if (fresh.digest !== request.digest || fresh.confirmation !== confirmation) throw new Error(changed);
    return fresh;
  }
  const guarded: Transport = {
    get: (path, options) => rest.get(path, options),
    post: async (path, options) => {
      if (check(await agent.discussion(source)).result) throw new Error(changed);
      return rest.post(path, options);
    }
  };
  const worker = await ForumAgent.connect(guarded, agent.forum, agent.now);
  if (worker.me !== request.publisher || worker.guild !== agent.guild) throw new Error(changed);
  const result = await releasePlan(worker, guarded, plan);
  const content = released + 'https://discord.com/channels/' + agent.guild + '/' + result.plan + '/' + result.release + projectBaseLine(projectBase);
  const receipt = await agent.answer(source, confirmation, content, view => { check(view); });
  return { source, confirmation, plan:result.plan, release:result.release, receipt:receipt.id, ...projectBase && {projectBase} };
}

function confirmed(view: Discussion, route: Route, bot: string) {
  try {
    const request = proposal(view, route);
    if (request.publisher !== bot || !request.confirmation) return undefined;
    if (!('plan' in request) && (request.cancelled || request.declined)) return undefined;
    return { ...request, confirmation:request.confirmation, sourceHead:observedHead(view) };
  } catch {
    // Older proposals may still be drafts when a later one is confirmed.
  }
  return undefined;
}

async function candidate(agent: ForumAgent, rest: Transport, id: string, route: Discovery) {
  try {
    const root = await getMessage(rest, id, id);
    if (!planStarter(root.content)) return undefined;
    return confirmed(await agent.discussion(id), route, route.publisher ?? agent.me);
  } catch (error) {
    if (missing(error)) return undefined;
    if (route.unavailable) { route.unavailable(id,error); return undefined; }
    throw error;
  }
}

export function planTitle(title: string) {
  return /^plan\b/i.test(title.trimStart());
}

function discoverable(thread: ForumThread, options: Discovery) {
  if (thread.owner_id !== options.from || thread.thread_metadata?.locked) return false;
  if (options.after && compareIds(thread.id, options.after) <= 0) return false;
  if (options.skip?.(thread)) return false;
  return !!options.post || (planTitle(thread.name) && thread.last_message_id !== thread.id);
}

export type Discovery = Route & { publisher?: string; post?: string; after?: string; signal?: AbortSignal; reconcile?:(threads:ForumThread[])=>void; skip?: (thread: ForumThread) => boolean; unavailable?: (id:string,error:unknown) => void };
export type Request = NonNullable<ReturnType<typeof confirmed>>;

export async function* requests(agent: ForumAgent, rest: Transport, options: Discovery) {
  const threads = await agent.threads(false, options.post);
  options.reconcile?.(threads);
  for (const thread of threads) {
    options.signal?.throwIfAborted();
    if (!discoverable(thread,options)) continue;
    const request = await candidate(agent, rest, thread.id, options);
    if (request) yield request;
  }
}

export async function* proposals(agent: ForumAgent, rest: Transport, options: PublishOptions) {
  for await (const request of requests(agent, rest, options))
    {if ('plan' in request) yield request;}
}

async function pending(agent: ForumAgent, rest: Transport, options: PublishOptions) {
  for await (const request of requests(agent, rest, options)) {
    if (request.pin && !options.source && !options.post) continue;
    if ('plan' in request) {
      if (!request.result || options.post) return { release:request };
    } else if (options.planner) return { draft:request, planner:options.planner };
  }
  return undefined;
}

export async function publishRequest(agent: ForumAgent, rest: Transport, options: PublishOptions) {
  const { from, via } = options;
  if (new Set([agent.me, from, via]).size !== 3) throw new Error('Use distinct publisher, member and bridge IDs.');
  if (options.expand && options.post) {
    const request = confirmed(await agent.discussion(options.post),options,agent.me);
    if (!request || !('plan' in request) || !request.result || !request.additions) throw new Error(changed);
    const { addRequested } = await import('./forum-follow-up.js');
    const result = await addRequested(agent, rest, { ...request,result:request.result },options.signal);
    if (result) return result;
  }
  if (options.report) {
    const { reportOutcome } = await import('./forum-report.js');
    return reportOutcome(agent, rest, options);
  }
  return waitForRequest(agent, rest, options);
}

async function waitForRequest(agent: ForumAgent, rest: Transport, options: PublishOptions) {
  const end = Date.now() + options.seconds * 1000;
  for (;;) {
    options.signal?.throwIfAborted();
    const next = await pending(agent, rest, options);
    if (next?.draft) return draftPlan(agent, next.draft, next.planner, options.signal);
    const request = next?.release;
    if (request?.result) return { source:request.source, confirmation:request.confirmation, ...request.result };
    if (request) return deliver(agent, rest, options, request);
    if (Date.now() >= end) return { published:false };
    await sleep(Math.min(5000, end - Date.now()), undefined, { signal:options.signal });
  }
}
