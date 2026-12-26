import { checkTeam, teamLine, type Team } from './forum-team.js';
import { resolve } from 'node:path';
import { z } from 'zod';
import { readSharedFile } from './artifacts.js';
import { sha256Json } from './digest.js';
import type { ForumAgent, RecordView } from './forum-agent.js';
import { deadlineLine } from './forum-deadline.js';
import { pauseLine, stopRelay } from './forum-delegation.js';
import type { Transport } from './forum-api.js';
import { checkDraft, drafts, planEntry, publishDraft, requestFor, requestKey } from './forum-create.js';
import type { Added, Pending } from './forum-additions.js';
import { type Management, controlLine, taskKind, checkPages, mixedDigest, projectBaseLine, publication, stagePages, starterLine } from './forum-publication.js';
import { discordId } from './forum-task.js';
import { dependencyOrder } from './task-dependencies.js';

export type PlanOptions = { operator?: string; inbox?: string; via?: string; request: string; tag?: string[]; project?: string; base?: string; preview?: boolean };
const rows = z.array(z.strictObject({
  key: z.string().regex(/^[a-zA-Z_][\w.-]{0,99}$/).optional(),
  title: z.string().trim().min(1).max(100).optional(),
  text: z.string().trim().min(1).max(2000),
  kind: z.enum(['code','text']).optional(),
  for: z.string().optional(),
  needs: z.array(z.string()).max(20).default([])
})).min(1);
const conflict = 'The plan changed or is incomplete. Check the original posts.';
type Index = Awaited<ReturnType<typeof drafts>>;
type Request = ReturnType<typeof requestFor>;
type Item = { id: string; key?: string };
export type Plan = ReturnType<typeof prepare>;

function parse(document: unknown) {
  const steps = rows.parse(document).map(row => ({
    ...row, title: row.title ?? Array.from(row.text.split('\n', 1)[0] ?? '').slice(0, 50).join(''),
    needs: [...new Set(row.needs)]
  }));
  const positions = new Map<string, number>();
  for (const [i, row] of steps.entries()) {
    if (!row.key) continue;
    if (positions.has(row.key)) throw new Error('Duplicate plan key.');
    positions.set(row.key, i);
  }
  const local = steps.map(row => row.needs.map(ref => positions.get(ref) ?? discordId(ref)));
  const order = dependencyOrder(local.entries(), needs => needs.filter(ref => typeof ref === 'number'), 'Plan dependency cycle.');
  const external = new Set(local.flat().filter(ref => typeof ref === 'string'));
  return { steps, order, local, external };
}

function planKinds(steps: ReturnType<typeof parse>['steps'], { base, project }: PlanOptions) {
  const hasSource = base !== undefined || project !== undefined;
  const kinds = steps.map(row => row.kind ?? (hasSource ? 'code' : 'text'));
  if (kinds.includes('code') !== hasSource) throw new Error('Choose a Git commit or project only for plans containing code tasks.');
  const mixed = mixedDigest(kinds);
  const kindsLine = mixed ? '\n-# Task kinds SHA-256 ' + mixed : '';
  return { kinds, mixed, kindsLine };
}

type Preparation = PlanOptions & { projectBase?:string; team?:Team; pausable?:boolean; stopVia?:string; manage?:Management; additions?:boolean; guidance?:boolean; usage?:boolean; minutes?:number };

const usageLine = (usage?:boolean) => usage ? '\n-# Usage · public worker tokens' : '';

const followLine = (allowed?:boolean) => allowed ? '\n-# Follow-ups · operator' : '';

function relayLine(publisher: string, operator: string | undefined, { inbox, via, stopVia, guidance, usage, minutes, additions, manage, pausable, team }: Preparation) {
  if (stopVia && (inbox !== operator || via !== stopVia)) throw new Error('Use the same operator and bridge for questions.');
  if ([team,pausable,manage,additions,guidance,usage,minutes].some(Boolean) && !stopVia) throw new Error('Choose a confirmed operator and bridge.');
  const relay = stopRelay(publisher, operator, stopVia && discordId(stopVia));
  return relay + (guidance ? '\n-# Guidance · next pickup' : '') + deadlineLine(minutes) + usageLine(usage) + followLine(additions) + controlLine(manage) + pauseLine(pausable) + teamLine(team);
}

function grant(operator:string,{stopVia,guidance,minutes,usage,additions,manage,pausable,team}:Preparation) {
  return {operator,stopVia,...guidance && { guidance:true },...minutes && { minutes },...usage && { usage:true },...additions && { additions:true },...manage && { manage },...pausable && { pausable:true },...team && { team }};
}

function pinLine({project,projectBase,stopVia}:Preparation) {
  if (projectBase!==undefined && (!project || !stopVia)) throw new Error(conflict);
  return projectBaseLine(projectBase);
}

export function prepare(agent: Pick<ForumAgent, 'me' | 'forum'>, document: unknown, options: Preparation) {
  const { steps, order, local, external } = parse(document);
  const { base, project, inbox, via } = options;
  const { kinds, mixed, kindsLine } = planKinds(steps, options);
  checkTeam(options.team,steps,kinds.includes('code'));
  const operator = options.operator === undefined ? undefined : discordId(options.operator);
  const access = operator ? '\n-# Stop access · <@' + operator + '>' : '';
  const relay = relayLine(agent.me, operator, options) + pinLine(options);
  const tags = [...new Set((options.tag ?? []).map(discordId))].toSorted();
  if (tags.length > 5) throw new Error('Choose up to five tags.');
  const digest = sha256Json([steps, options.projectBase ?? base, project, tags, ...inbox ? [inbox, via] : [], ...operator ? [grant(operator,options)] : []]);
  const name = 'plan/' + requestKey(options.request) + '/';
  const gate = requestFor(agent, {
    title: 'Publish plan · ' + digest.slice(0, 12),
    brief: 'Preparing ' + steps.length + ' tasks. Publication releases them together.\n-# Plan SHA-256 ' + digest + access + kindsLine + relay,
    options: { for: agent.me }
  }, tags, name + 'release');
  const markers = new Map([[gate.marker, gate.title]]);
  const request = (i: number, needs: string[]) => {
    const row = steps[i];
    if (!row) throw new Error(conflict);
    const source = kinds[i] === 'code' ? { base, project } : {};
    const opening = { for: row.for, ...source, needs, inbox, via, governed:!!operator };
    return requestFor(agent, { title: row.title, brief: row.text, options:opening }, tags, name + i);
  };
  for (const [i, row] of steps.entries()) {
    markers.set(request(i, []).marker, row.title);
  }
  return { steps, kinds, mixed, order, local, external, digest, gate, markers, request, operator };
}

type Scope = { gate:RecordView; views:RecordView[] };

export function followUp({ gate,views }:Scope, addition:Pending) {
  const { text,assignee,needs,id,kind } = addition;
  const task = views.find(view=>taskKind(view.task)===kind)?.task;
  if (!task) throw new Error(conflict);
  const source = task.project ? { project:task.project } : { base:task.commit };
  const title = text.split('\n')[0]?.trim().slice(0,80).toWellFormed() || 'Follow-up task';
  const options = { ...source, request:'follow-up.'+gate.task.revision+'.'+id, governed:true,
    inbox:gate.task.operator, via:gate.task.stopVia, for:assignee, needs:[gate.thread.id,...needs] };
  return { title, brief:text, options, draftAfter:id };
}

export function verifyAddition(scope:Scope, view:RecordView, added:Added) {
  const { thread } = scope.gate;
  const draft = followUp(scope,added.request);
  const site = { me:thread.owner_id,forum:discordId(thread.parent_id ?? undefined) };
  verifyOpening(view,requestFor(site,draft,[],draft.options.request));
  if (view.task.adoption?.message!==added.opening || view.task.adoption.version!==added.version) throw new Error(conflict);
}

async function checkExternal(agent: ForumAgent, plan: Plan) {
  const read = agent.snapshot();
  for (const id of plan.external) {
    const { task } = await read(id);
    if (task.state === 'cancelled' || task.state === 'discussion') throw new Error('Choose an existing, uncancelled prerequisite.');
  }
}

function member(plan: Plan, i: number, gate: string, items: Item[]) {
  const refs = plan.local[i];
  if (!refs) throw new Error(conflict);
  const needs = refs.map(ref => typeof ref === 'string' ? ref : discordId(items[ref]?.id));
  return plan.request(i, [gate, ...needs]);
}

function sameOpening(view: RecordView, request: Request, index: Index) {
  const entry = index.get(request.marker);
  if (!entry || entry.thread.id !== view.thread.id) throw new Error(conflict);
  verifyOpening(view, request);
}

export function verifyOpening(view: RecordView, request: Request) {
  const root = view.messages[0];
  if (!root) throw new Error(conflict);
  const { version } = checkDraft(request, { thread: view.thread, root });
  const opening = view.task.adoption;
  if (!opening || opening.version !== version ||
      !view.messages.some(m => m.id === opening.message && m.content === request.header + starterLine(version))) throw new Error(conflict);
}

export function verifyPublished(plan: Plan, gate: RecordView, views: RecordView[]) {
  const tasks = views.map((view, i) => ({ key:plan.steps[i]?.key, id:view.thread.id }));
  if (tasks.length !== plan.steps.length || gate.task.result !== publication(plan.digest, tasks).result) throw new Error(conflict);
  for (const [i, view] of views.entries()) verifyOpening(view, member(plan, i, gate.thread.id, tasks));
}

async function verifyMembers({ agent, plan, index }: Context, gate: string, released: boolean) {
  const read = agent.snapshot();
  const tasks: Item[] = [];
  for (const i of plan.order) {
    const request = member(plan, i, gate, tasks);
    const entry = index.get(request.marker);
    if (!entry) throw new Error(conflict);
    const post = entry.thread.id;
    const view = await read(post);
    sameOpening(view, request, index);
    if (!released && (view.task.revision !== view.task.adoption?.message || view.thread.thread_metadata?.archived ||
        !view.waitingFor.includes(gate))) throw new Error(conflict);
    tasks[i] = { key: plan.steps[i]?.key, id: post };
  }
  return tasks;
}

function pending(gate: Awaited<ReturnType<typeof planEntry>>, actor: string) {
  return gate.state === 'claimed' && gate.holder === actor && !gate.lease &&
    gate.messages.some(m => m.id === gate.revision && m.replyTo === gate.adoption?.message && m.text === '!claim');
}

async function stage(agent: ForumAgent, rest: Transport, plan: Plan, index: Index) {
  const existing = index.get(plan.gate.marker);
  if (!existing && index.size) throw new Error(conflict);
  const gate = await planEntry(agent, rest, plan.gate, existing);
  if (gate.state === 'done') return gate;
  if (gate.archived || gate.assignee !== agent.me) throw new Error(conflict);
  if (gate.state === 'ready' && gate.adoption?.message === gate.revision)
    {return agent.change(gate.id, '!claim', { owner: agent.me, expected: gate.revision });}
  if (!pending(gate, agent.me)) throw new Error(conflict);
  return gate;
}

type Context = { agent: ForumAgent; rest: Transport; plan: Plan; index: Index };
// A slower publisher can wake after a different client released this same plan. A new
// draft is harmless then, but activating it against the completed prerequisite would duplicate work.
async function reserve({ agent, rest, plan, index }: Context, gate: string) {
  const tasks: Item[] = [];
  for (const i of plan.order) {
    const request = member(plan, i, gate, tasks);
    const prior = index.get(request.marker);
    const id = prior ? checkDraft(request, prior).post : await publishDraft(agent, rest, request);
    tasks[i] = { key: plan.steps[i]?.key, id };
  }
  return tasks;
}

function receipt(plan: Plan, gate: string, tasks: Item[], task: Pick<RecordView['task'], 'operator' | 'revision' | 'stopped' | 'deadline'>) {
  if (task.operator !== plan.operator) throw new Error(conflict);
  return { plan:gate, release:task.revision, tasks, ...task.deadline && { deadline:task.deadline }, ...task.stopped && { stopped:task.stopped } };
}

async function publish(context: Context, gate: string, revision: string) {
  const { agent, rest, plan } = context;
  const tasks = await reserve(context, gate);
  const staged = await drafts(agent, rest, plan.markers);
  const current = await agent.snapshot()(gate);
  sameOpening(current, plan.gate, staged);
  if (current.task.revision !== revision) throw new Error(conflict);
  const { result, pages } = publication(plan.digest, tasks);
  await stagePages(rest, current, pages);
  for (const i of plan.order) {
    const request = member(plan, i, gate, tasks);
    const draft = staged.get(request.marker);
    if (!draft || draft.thread.id !== tasks[i]?.id) throw new Error(conflict);
    const item = await planEntry(agent, rest, request, draft);
    if (item.revision !== item.adoption?.message || !item.waitingFor.includes(gate)) throw new Error(conflict);
  }
  const fresh = await drafts(agent, rest, plan.markers);
  const checked = await verifyMembers({ ...context, index: fresh }, gate, false);
  if (result !== publication(plan.digest, checked).result) throw new Error(conflict);
  await checkExternal(agent, plan);
  const done = await agent.change(gate, '!done ' + result, {
    expected: revision, owner: agent.me, check: view => { sameOpening(view, plan.gate, fresh); checkPages(view, pages); }
  });
  return receipt(plan, gate, tasks, done);
}

async function replay(context: Context, gate: string, revision: string) {
  const tasks = await verifyMembers(context, gate, true);
  const view = await context.agent.snapshot()(gate);
  sameOpening(view, context.plan.gate, context.index);
  if (view.task.revision !== revision || view.task.result !== publication(context.plan.digest, tasks).result) throw new Error(conflict);
  return receipt(context.plan, gate, tasks, view.task);
}

// One shared prerequisite lets older workers wait for the entire graph without a separate coordinator.
export async function importPlan(agent: ForumAgent, rest: Transport, file: string, options: PlanOptions) {
  const { bytes } = await readSharedFile(resolve(file), [process.cwd()], 2 * 1024 * 1024, new Set(['.json']));
  const plan = prepare(agent, JSON.parse(bytes.toString('utf8')), options);
  await checkExternal(agent, plan);
  if (options.preview) return { digest: plan.digest, ...options.operator && { operator:options.operator }, order: plan.order.map(i => i + 1), tasks: plan.steps };
  return releasePlan(agent, rest, plan);
}

export async function releasePlan(agent: ForumAgent, rest: Transport, plan: Plan) {
  const index = await drafts(agent, rest, plan.markers);
  const gate = await stage(agent, rest, plan, index);
  const finish = gate.state === 'done' ? replay : publish;
  return finish({ agent, rest, plan, index }, gate.id, gate.revision);
}
