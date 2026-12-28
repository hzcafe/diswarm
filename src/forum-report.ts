import { setTimeout as sleep } from 'node:timers/promises';
import { sha256Json } from './digest.js';
import type { Discussion, ForumAgent, RecordView } from './forum-agent.js';
import type { Transport } from './forum-api.js';
import { assemble, outcomeEvidence, type Source } from './forum-assembly.js';
import { planChecks, type PlanCheck } from './forum-checks.js';
import { scratch } from './forum-review.js';
import { PatchConflict } from './swarm-provider.js';
import { downloadPatch, verifyResult } from './forum-evidence.js';
import { taskKind } from './forum-publication.js';
import { planProgress, readPlan } from './forum-plan-scope.js';
import { matchesProposal } from './forum-project.js';
import { planRequest, proposals, sameRelease, type Confirmed, type PublishOptions } from './forum-publish.js';

type Released = Confirmed & { result: NonNullable<Confirmed['result']> };
type Progress = ReturnType<typeof planProgress>;
const changed = 'The proposal, release or outcome changed. Check the original posts before retrying.';

type Checked = { combined?: string; conflict?: string };
type Inspection = { plan: Awaited<ReturnType<typeof readPlan>>; progress: Progress };

function outcome({phase,done,total,deadline}:Progress, checked:Checked) {
  const label = checked.conflict ? 'needs integration' : phase === 'timedOut' ? 'timed out' : phase;
  const lines = ['**Plan ' + label + '** · ' + done + '/' + total + ' done'];
  if (deadline) lines.push('Deadline <t:' + Math.floor(deadline / 1000) + ':f>');
  return lines;
}

function body(agent: ForumAgent, request: Released, { plan:{ views, mixed }, progress }: Inspection, checked: Checked) {
  const { result, digest, confirmation } = request;
  const { cancelled, approved } = progress;
  const root = 'https://discord.com/channels/' + agent.guild + '/';
  const lines = outcome(progress,checked);
  if (cancelled) lines.push(cancelled + ' cancelled');
  if (approved) lines.push('Verified patch downloads · ' + approved);
  if (checked.combined) lines.push('Combined commit `' + checked.combined + '` · tests not run');
  if (checked.conflict) lines.push('Git conflict at <#' + checked.conflict + '>');
  const release = root + result.plan + '/' + result.release;
  const proof = sha256Json([digest, confirmation, result, views.map(outcomeEvidence), ...Object.keys(checked).length ? [checked] : []]);
  const links = views.flatMap(({ task, thread }, i) => {
    const kind = task.approved ? 'Patch' : mixed && task.state === 'done' ? 'Text' : undefined;
    const message = task.approved?.message ?? task.revision;
    return kind ? ['[' + kind + ' ' + (i + 1) + '](' + root + thread.id + '/' + message + ')'] : [];
  });
  const evidence = links.length && links.join(' · ').length < 1500 ? '\n' + links.join(' · ') : '';
  return lines.join(' · ') + '\n[Open plan](' + release + ')' + evidence + '\n-# Outcome SHA-256 ' + proof;
}

export type ReportReceipt = Checked & { message:string; checks?:PlanCheck[] } | { invalid:true };

function details(text: string): Checked {
  const combined = /Combined commit `([a-f0-9]{40}|[a-f0-9]{64})` · tests not run/.exec(text)?.[1];
  const conflict = /Git conflict at <#(\d+)>/.exec(text)?.[1];
  if (combined) return { combined };
  if (conflict) return { conflict };
  return {};
}

function consistent(checked: Checked, progress: Progress, views: RecordView[]) {
  if (!checked.combined && !checked.conflict) return true;
  const code = views.filter(v => taskKind(v.task) === 'code');
  if (progress.phase !== 'completed' || !code.length || progress.approved !== code.length) return false;
  return !checked.conflict || code.some(v => v.thread.id === checked.conflict);
}

export function reportReceipt(agent: ForumAgent, request: ReturnType<typeof planRequest>, plan: Inspection['plan']): ReportReceipt | undefined {
  const { result, confirmation } = request;
  if (!confirmation || !result) return undefined;
  try {
    const reply = request.report();
    if (!reply) return undefined;
    const checked = details(reply.content);
    const progress = planProgress(plan);
    if (!progress.terminal || !consistent(checked, progress, plan.views)) return { invalid:true };
    const content = body(agent, { ...request, result, confirmation }, { plan, progress }, checked);
    if (reply.content !== content) return { invalid:true };
    const checks = checked.combined ? planChecks(plan.views,{combined:checked.combined,message:reply.id},request.replies(reply.id)) : [];
    return { message:reply.id, ...checked, ...checks.length && {checks} };
  } catch {
    return { invalid:true };
  }
}

async function inspect(agent: ForumAgent, request: Released) {
  const { plan, release } = request.result;
  const snapshot = await readPlan(agent, plan, new Set([agent.me]), { release, expected:request.plan });
  return { plan:snapshot, progress:planProgress(snapshot) };
}

async function checkPatches({ plan, progress }: Inspection, source?: Source): Promise<Checked> {
  if (source && progress.phase === 'completed') {
    try {
      const { combined } = await scratch(cwd => assemble(cwd, plan, source));
      return { combined };
    } catch (error) {
      if (!(error instanceof PatchConflict)) throw error;
      // An earlier conflict can prevent Git from reaching later downloads.
      await verify(plan.views);
      return { conflict:error.task };
    }
  }
  await verify(plan.views);
  return {};
}

async function verify(views: RecordView[]) {
  for (const view of views) {
    const patch = view.task.approved;
    if (patch) await downloadPatch(view, patch.message, patch.hash);
    else await verifyResult(view);
  }
}

function current(view: Discussion, route: PublishOptions, request: Released) {
  const fresh = planRequest(view, route);
  if (fresh.digest !== request.digest || fresh.confirmation !== request.confirmation ||
      !sameRelease(fresh.result,request.result)) throw new Error(changed);
  return fresh.report();
}

async function prepare(agent: ForumAgent, route: PublishOptions, request: Released) {
  const { source, result } = request;
  const original = await inspect(agent, request);
  const { progress } = original;
  if (!progress.terminal) route.observe?.(original.plan);
  const prior = request.report();
  const status = { source, plan:result.plan, release:result.release, ...progress };
  if (!progress.terminal) {
    if (prior) throw new Error(changed);
    return { status };
  }
  const checked = await checkPatches(original, route.source);
  const content = body(agent, request, original, checked);
  if (prior && prior.content !== content) throw new Error(changed);
  if (body(agent, request, await inspect(agent, request), checked) !== content) throw new Error(changed);
  const send = async () => {
    const reply = await agent.answer(source, source, content, view => {
      const existing = current(view, route, request);
      if (existing && existing.content !== content) throw new Error(changed);
      if (prior && prior.id !== existing?.id) throw new Error(changed);
    });
    const saved = current(await agent.discussion(source), route, request);
    if (saved?.id !== reply.id || saved.content !== content) throw new Error(changed);
    return reply.id;
  };
  return { status:{ ...status, ...checked }, send };
}

function matches(request: Confirmed, { source, post }: PublishOptions): request is Released {
  if (!request.result) return false;
  if (source ? matchesProposal(request,source) : !request.pin) return true;
  if (post) throw new Error('Check the proposal’s project and base commit.');
  return false;
}

async function next(agent: ForumAgent, rest: Transport, options: PublishOptions) {
  const unavailable = [];
  for await (const request of proposals(agent, rest, options)) {
    if (!matches(request, options)) continue;
    let prepared;
    try {
      if (!options.post && request.report()) continue;
      prepared = await prepare(agent, options, request);
    } catch (error) {
      if (options.post) throw error;
      unavailable.push(request.source);
      continue;
    }
    if (prepared.send) return { ...prepared.status, report:await prepared.send(), unavailable };
    if (options.post) return { ...prepared.status, unavailable };
  }
  if (options.post) unavailable.push(options.post);
  return { terminal:false, unavailable };
}

export async function reportOutcome(agent: ForumAgent, rest: Transport, options: PublishOptions) {
  const end = Date.now() + options.seconds * 1000;
  for (;;) {
    const status = await next(agent, rest, options);
    if (status.terminal || status.unavailable.length || Date.now() >= end) return status;
    await sleep(Math.min(5000, end - Date.now()));
  }
}
