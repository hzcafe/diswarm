import type { Discussion, ForumAgent } from './forum-agent.js';
import { whileCurrent } from './forum-inference.js';
import { nativeReply, type Harness, type Respond } from './forum-native.js';
import { changed, draftReply, draftState, type DraftRequest } from './forum-proposal.js';

export type Planner = { harness: Harness; respond?: Respond };
type Pending = DraftRequest & { confirmation:string };

function prompt({ body, base, project }: Pending) {
  return [
    'Draft the minimum useful work plan for this goal. Keep each assignment self-contained and include how to check it.',
    'Return only a short JSON array under 1400 characters. Each object has key (short word), title, text (full brief), kind, and needs (array of prerequisite keys).',
    base || project ? 'Use kind "code" for changes and "text" for written work. Include a code step. Every patch already gets independent review.' :
      'Use kind "text" only. These workers can provide written answers without a checkout.',
    JSON.stringify({ goal:body, base, project })
  ].join('\n');
}

export async function draftPlan(agent: ForumAgent, request: Pending, planner: Planner, signal?: AbortSignal) {
  const { source, confirmation, digest } = request;
  const check = (view: Discussion, expected?: string) => {
    signal?.throwIfAborted();
    const current = draftState(view, request);
    if (current.digest !== digest || current.confirmation !== confirmation || current.cancelled) throw new Error(changed);
    if (current.draft && current.draft.content !== expected) throw new Error(changed);
    return current.draft;
  };
  const recheck = async () => { check(await agent.discussion(source)); };
  await recheck();
  const text = await whileCurrent(signal, recheck, stop => (planner.respond ?? nativeReply)(planner.harness, prompt(request), stop));
  const { content, tasks } = draftReply(request, text);
  const reply = await agent.answer(source, confirmation, content, view => { check(view, content); });
  const latest = await agent.discussion(source);
  if (check(latest, content)?.id !== reply.id) throw new Error(changed);
  return { published:false, source, request:confirmation, reply:reply.id, drafted:tasks > 0, tasks };
}
