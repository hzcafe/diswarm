import { setTimeout as sleep } from 'node:timers/promises';
import { sha256Json } from './digest.js';
import type { Discussion, ForumAgent, RecordView } from './forum-agent.js';
import type { Transport } from './forum-api.js';
import { checkoutEvidence, downloadPatch } from './forum-evidence.js';
import { planProgress, readPlan } from './forum-plan-scope.js';
import { planRequest, proposals, type Confirmed, type PublishOptions } from './forum-publish.js';

type Released = Confirmed & { result: NonNullable<Confirmed['result']> };
type Progress = ReturnType<typeof planProgress>;
const changed = 'The proposal, release or outcome changed. Check the original posts before retrying.';

function evidence(view: RecordView) {
  const { task, thread } = view;
  return [thread.id, task.state, task.revision, task.holder, task.result, task.stopped, task.approved, checkoutEvidence(view)];
}

function body(agent: ForumAgent, request: Released, views: RecordView[], progress: Progress) {
  const { result, digest, confirmation } = request;
  const { phase, done, total, cancelled, approved } = progress;
  const root = 'https://discord.com/channels/' + agent.guild + '/';
  const lines = ['**Plan ' + phase + '** · ' + done + '/' + total + ' done'];
  if (cancelled) lines.push(cancelled + ' cancelled');
  if (approved) lines.push('Verified patch downloads · ' + approved);
  const release = root + result.plan + '/' + result.release;
  const proof = sha256Json([digest, confirmation, result, views.map(evidence)]);
  const links = views.flatMap(({ task, thread }, i) => task.approved ?
    ['[Patch ' + (i + 1) + '](' + root + thread.id + '/' + task.approved.message + ')'] : []);
  const patches = links.length && links.join(' · ').length < 1500 ? '\n' + links.join(' · ') : '';
  return lines.join(' · ') + '\n[Open plan](' + release + ')' + patches + '\n-# Outcome SHA-256 ' + proof;
}

async function inspect(agent: ForumAgent, request: Released) {
  const { plan, release } = request.result;
  const { views } = await readPlan(agent, plan, new Set([agent.me]), { release, expected:request.plan });
  const progress = planProgress(views);
  const content = progress.terminal ? body(agent, request, views, progress) : undefined;
  return { views, progress, content };
}

async function verify(views: RecordView[]) {
  for (const view of views) {
    const patch = view.task.approved;
    if (patch) await downloadPatch(view, patch.message, patch.hash);
  }
}

function current(view: Discussion, route: PublishOptions, request: Released) {
  const fresh = planRequest(view, route);
  if (fresh.digest !== request.digest || fresh.confirmation !== request.confirmation ||
      fresh.result?.receipt !== request.result.receipt || fresh.result.plan !== request.result.plan ||
      fresh.result.release !== request.result.release) throw Error(changed);
  return fresh.report();
}

async function prepare(agent: ForumAgent, route: PublishOptions, request: Released) {
  const { source, result } = request;
  const { views, progress, content } = await inspect(agent, request);
  const prior = request.report();
  if (prior && prior.content !== content) throw Error(changed);
  const status = { source, plan:result.plan, release:result.release, ...progress };
  if (!content) return { status };
  await verify(views);
  if ((await inspect(agent, request)).content !== content) throw Error(changed);
  const send = async () => {
    const reply = await agent.answer(source, source, content, view => {
      const existing = current(view, route, request);
      if (existing && existing.content !== content) throw Error(changed);
      if (prior && prior.id !== existing?.id) throw Error(changed);
    });
    const saved = current(await agent.discussion(source), route, request);
    if (saved?.id !== reply.id || saved.content !== content) throw Error(changed);
    return reply.id;
  };
  return { status, send };
}

async function next(agent: ForumAgent, rest: Transport, options: PublishOptions) {
  const unavailable = [];
  for await (const request of proposals(agent, rest, options)) {
    if (!request.result) continue;
    let prepared;
    try {
      if (!options.post && request.report()) continue;
      prepared = await prepare(agent, options, { ...request, result:request.result });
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
