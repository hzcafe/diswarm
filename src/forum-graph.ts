import type { Added } from './forum-additions.js';
import { elapsed, postedAt } from './forum-deadline.js';
import { readGuidance } from './forum-guidance.js';
import { planStarter } from './session-post.js';
import type { Discussion, RecordView } from './forum-agent.js';
import { attachmentVersion, type ForumMessage, type ForumThread } from './forum-api.js';
import { missing } from './forum-discussion.js';
import { prerequisiteEvidence, resultIssue } from './forum-evidence.js';
import { governedRelease, starterLine } from './forum-publication.js';
export { starterLine } from './forum-publication.js';
import { compareIds, controlText, initialTask, references, free, taskAt, transition, type ForumTask } from './forum-task.js';

type Frame = { task: ForumTask; reviewSince?:string; members?: Set<string>; added?: Map<string,Added>; unavailablePlan?: boolean; prerequisiteBase?: string | null };
type Read = (id: string) => Promise<Frame | undefined>;

function prerequisiteBase(parents: Array<Frame | undefined>) {
  const bases = new Set(parents.flatMap(p => [p?.prerequisiteBase, p?.task.commit]));
  bases.delete(undefined);
  return bases.size > 1 ? null : bases.values().next().value;
}

// A hidden edge still gates pickup. Dropping it would make the previous plan runnable.
export async function validNeeds(id: string, needs: string[], read: Read, adopting = false) {
  const seen = new Set<string>();
  const direct = new Set(adopting ? [] : needs);
  async function reachable(parent: string): Promise<boolean> {
    if (id === parent) return false;
    if (seen.has(parent)) return true;
    seen.add(parent);
    const prior = await read(parent);
    if (!prior) return true;
    if (direct.has(parent) && ['discussion', 'cancelled'].includes(prior.task.state)) return false;
    return (await Promise.all(prior.task.needs.map(reachable))).every(Boolean);
  }
  return (await Promise.all(needs.map(reachable))).every(Boolean);
}

export function starterVersion({ messages, thread }: Discussion) {
  const root = messages[0];
  if (!root || root.id !== thread.id || root.author.id !== thread.owner_id || root.webhook_id || root.edited_timestamp) return undefined;
  if (controlText(root.content.trimStart()) || (!root.content.trim() && !root.attachments.length)) return undefined;
  return attachmentVersion(root);
}

function adoption(log: Discussion, message: ForumMessage, task: ForumTask) {
  if (planStarter(log.messages[0]?.content ?? '')) return undefined;
  if (!message.message_reference) return task;
  const version = starterVersion(log);
  if (!version || !references(message, log.thread, log.thread.id)) return undefined;
  if (message.author.bot && !message.content.endsWith(starterLine(version))) return undefined;
  return { ...task, adoption: { message: message.id, version } };
}

function member(gate: Frame | undefined, thread: ForumThread, task:ForumTask, before?:string) {
  if (gate?.task.holder !== thread.owner_id) return false;
  if (gate.members?.has(thread.id)) return true;
  const added = gate.added?.get(thread.id);
  return added ? admitted(added,task,before) : false;
}

function admitted(added:Added, task:ForumTask, before?:string) {
  if (!task.adoption || before && compareIds(added.receipt,before)>=0) return false;
  return task.adoption.version===added.version && task.adoption.message===added.opening;
}

function projectAccess(task:ForumTask, gate?:ForumTask) {
  const pinned = gate?.projectBase && task.project ? { ...task,commit:gate.projectBase } : task;
  return gate?.team ? { ...pinned,team:gate.team } : pinned;
}

function delegated(task:ForumTask, gate?:ForumTask) {
  const roster = projectAccess(task,gate);
  const scoped = gate?.pickup ? { ...roster,pickup:gate.pickup } : roster;
  if (!gate?.controlRelease || task.inboxBot!==gate.stopVia || task.inboxFor!==gate.operator) return scoped;
  return { ...scoped,controlRelease:gate.controlRelease, ...gate.reviewChanges && {reviewChanges:true as const} };
}

function governed(task:ForumTask, gate?:ForumTask):ForumTask {
  const timed = gate?.deadline ? { ...task, deadline:gate.deadline } : task;
  const current = delegated(gate?.usage ? { ...timed, usage:true } : timed,gate);
  if (!gate?.stopped || task.state === 'done' || task.state === 'cancelled') return current;
  return { ...free(current), state:'cancelled', stopped:gate.stopped, result:'Plan stopped.' };
}

async function permitted(task: ForumTask, thread: ForumThread, read: Read, id:string) {
  if (!task.plan) return { task };
  const gate = await read(task.plan);
  if (!gate || !member(gate,thread,task,id) || gate.task.stopped || elapsed(gate.task,postedAt(id))) return undefined;
  return { task:delegated(task,gate.task),gate };
}

async function managedNeeds(task:ForumTask, gate:Frame | undefined, id:string, read:Read) {
  if (task.operatorGrant) return operatorNeeds(task,id,read);
  if (!gate || !task.plan) return false;
  const local = task.needs.filter(need=>need!==task.plan);
  if (!local.every(need=>gate.members?.has(need) || gate.added?.has(need))) return false;
  const parents = await Promise.all(local.map(read));
  if (!parents.every(parent=>parent?.task.plan===task.plan && !parent?.unavailablePlan)) return false;
  return validNeeds(id,task.needs,read);
}

export function operatorParent(task:ForumTask, parent:ForumTask) {
  return task.operatorGrant && parent.operatorGrant?.publisher===task.operatorGrant.publisher &&
    parent.inboxFor===task.inboxFor && parent.inboxBot===task.inboxBot;
}

async function operatorNeeds(task:ForumTask,id:string,read:Read) {
  const parents = await Promise.all(task.needs.map(read));
  return parents.every(p=>p && operatorParent(task,p.task)) && validNeeds(id,task.needs,read);
}

type Update = { log:History; message:ForumMessage; task:ForumTask; read:Read };
async function changedNeeds({log,message,task,read}:Update,command:string) {
  const updated = command==='!task' ? adoption(log,message,task) : task;
  if (!updated || !await validNeeds(log.thread.id,task.needs,read,command==='!task')) return undefined;
  return { task:updated };
}

async function advance(prior: Frame, log: History, message: ForumMessage, read: Read): Promise<Frame | undefined> {
  const { thread } = log;
  const allowed = await permitted(prior.task,thread,read,message.id);
  if (!allowed) return undefined;
  const task = transition(allowed.task, thread, message, thread.id);
  if (!task) return undefined;
  const [command] = message.content.trimStart().split(/\s+/, 1);
  if (task.needs!==prior.task.needs && /^!(?:plan|task)-control /.test(message.content))
    {return await managedNeeds(task,allowed.gate,thread.id,read) ? {task} : undefined;}
  if (message.id !== thread.id && (command === '!needs' || command === '!task'))
    {return changedNeeds({log,message,task,read},command);}
  if (command === '!claim') return claimFrame(task, read);
  return settle({ ...prior, task, reviewSince:reviewStart(prior,task) }, log, command);
}

function reviewStart(prior:Frame, task:ForumTask) {
  if (task.state!=='review') return undefined;
  if (prior.task.state==='review' && prior.task.review?.reviewer===task.review?.reviewer) return prior.reviewSince;
  return task.revision;
}

function settle(frame: Frame, log: History, command?: string) {
  if (command !== '!done') return frame;
  const released = governedRelease(log, frame.task);
  if (!released) return frame;
  released.extra?.requests.forEach(({id})=>log.accepted.add(id));
  return { ...frame, task:releasedTask(frame.task,released), members:released.members, added:released.extra?.members };
}

function releasedTask(task:ForumTask,released:NonNullable<ReturnType<typeof governedRelease>>):ForumTask {
  return { ...task, projectBase:released.projectBase, ...released.pausable && { pickup:{id:task.revision,paused:false} }, ...released.team && { team:released.team }, ...released.manage && { controlRelease:task.revision },
    ...released.reviewChanges && { reviewChanges:true as const }, operator:released.operator, ...released.stopVia && { stopVia:released.stopVia },
    ...released.expandable && { additions:true as const }, ...released.usage && { usage:true as const }, ...released.guidance && { guidance:true as const }, ...released.deadline && { deadline:released.deadline } };
}

async function claimFrame(task: ForumTask, read: Read): Promise<Frame | undefined> {
  const parents = await Promise.all(task.needs.map(read));
  if (parents.some(parent => parent?.task.state !== 'done')) return undefined;
  const base = prerequisiteBase(parents);
  if (task.project && base !== undefined && base !== task.commit) return undefined;
  return { task, prerequisiteBase: base };
}

type History = Discussion & { accepted: Set<string>; steps: Map<string, Promise<Frame>> };
type Load = (id: string, known?: ForumThread) => Promise<Discussion>;

function journals(load: Load) {
  const cache = new Map<string, Promise<History>>();
  return (id: string, known?: ForumThread) => {
    const current = cache.get(id);
    if (current) return current;
    const pending = load(id, known).then(view => ({ ...view, accepted: new Set<string>(), steps: new Map<string, Promise<Frame>>() }));
    cache.set(id, pending);
    return pending;
  };
}

function absent(error: unknown) {
  if (!missing(error)) throw error;
  return undefined;
}

function asOf(frame:Frame,before?:string) {
  if (!before || !frame.task.deadline) return frame;
  return { ...frame,task:taskAt(frame.task,postedAt(before)) };
}

// A claim or a change of plan depends only on earlier controls. Even opposing edits in two
// posts can therefore be replayed concurrently without waiting on each other's final state.
function timeline(history: ReturnType<typeof journals>) {
  async function at(log: History, before?: string): Promise<Frame> {
    let state = Promise.resolve<Frame>({ task: initialTask(log.thread) });
    for (const m of log.messages) {
      if (before && compareIds(m.id, before) >= 0) break;
      if (!controlText(m.content)) continue;
      const cached = log.steps.get(m.id);
      if (cached) { state = cached; continue; }
      state = state.then(async prior => {
        const read = (id: string) => history(id).then(parent => at(parent, m.id)).catch(absent);
        const next = await advance(prior, log, m, read);
        if (next) log.accepted.add(m.id);
        return next ?? prior;
      });
      log.steps.set(m.id, state);
    }
    const frame = await state;
    if (!frame.task.plan) return asOf(frame,before);
    const gate = await history(frame.task.plan).then(parent => at(parent, before)).catch(absent);
    if (!member(gate, log.thread,frame.task,before)) return { ...frame, unavailablePlan:true };
    return { ...frame, task:governed(frame.task, gate?.task) };
  }
  return at;
}

function dependencies(id: string, needs: string[], parents: Array<RecordView | undefined>) {
  const waitingFor: string[] = [];
  let readyAfter = id;
  for (const [i, need] of needs.entries()) {
    const prior = parents[i];
    if (prior?.task.state !== 'done' || prior.evidenceIssue) waitingFor.push(need);
    else if (compareIds(prior.task.revision, readyAfter) > 0) readyAfter = prior.task.revision;
  }
  return { waitingFor, readyAfter: waitingFor.length ? null : readyAfter,
    prerequisiteBase: prerequisiteBase(parents) };
}

function visibleTask(task:ForumTask) {
  if (!task.plan || task.state==='ready' || !task.pickup) return task;
  const {pickup:_,...visible} = task;
  return visible;
}

export function graph(load: Load, now: () => number) {
  const history = journals(load);
  const at = timeline(history);
  const cache = new Map<string, Promise<RecordView>>();
  const read = (id: string, known?: ForumThread): Promise<RecordView> => {
    const saved = cache.get(id);
    if (saved) return saved;
    const pending = resolve(id, known);
    cache.set(id, pending);
    return pending;
  };
  async function resolve(id: string, known?: ForumThread): Promise<RecordView> {
    const log = await history(id, known);
    const { task, unavailablePlan, reviewSince } = await at(log);
    const parents = await Promise.all(task.needs.map(need =>
      unavailablePlan && need === task.plan ? Promise.resolve(undefined) : read(need).catch(absent)));
    const guidance = task.plan && !unavailablePlan ? readGuidance(log,task,parents.find(p => p?.thread.id === task.plan)) : undefined;
    const view = { thread: log.thread, messages: log.messages, reviewSince, task: visibleTask(taskAt(task, now())), accepted: log.accepted, ...guidance && { guidance },
      ...dependencies(id, task.needs, parents) };
    const issue = parents.find(p => p?.evidenceIssue)?.evidenceIssue;
    if (issue && view.task.state !== 'cancelled') return { ...view, evidenceIssue:{scope:'dependency', reason:issue.reason} };
    const result = { ...view, ...prerequisiteEvidence(parents, view) };
    const evidenceIssue = resultIssue(result);
    return evidenceIssue ? { ...result, evidenceIssue } : result;
  }
  return read;
}
