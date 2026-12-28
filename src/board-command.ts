import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { sha256Hex } from './digest.js';
import type { BoardActivity } from './board-activity.js';
import { planLabels } from './board-labels.js';
import {
  checkCancelOrReopen, checkClaim, checkReviewCandidate, currentQuestion, holdsLeaseAtEpoch, leaseMs, prerequisitesReady,
  taskReason, taskResult, taskText, visible,
  type BoardCommand, type BoardFact, type LeaseControl, type Task, type TaskScope, type View
} from './board-model.js';

/** What a board command reads and appends to on the task board. */
export interface CommandHost {
  readonly forum: string;
  readonly db: Database;
  readonly activity: BoardActivity;
  now(): number;
  get(id: string): Task;
  view(id: string): View;
  inThread(channel: string): Task | undefined;
  append(id: string, actor: string, fact: BoardFact, previous?: View): View;
  assign(task: View, actor: string, target: string | null, origin?: TaskScope): View;
  checkAdmission(): void;
  checkAssignment(task: Task, actor: string, command: Extract<BoardCommand, { action: 'assign' }>): void;
  publish(task: Task): void;
  readyDependents(completed: string, read: (id: string) => View): Iterable<View>;
}
export type ChangeOptions = { origin?: TaskScope; pairedHandoff?: boolean };
type Change = { host: CommandHost; actor: string; task: View; append: (fact: BoardFact) => View; pairedHandoff: boolean };
type CommandOf<A extends BoardCommand['action']> = Extract<BoardCommand, { action: A }>;
type HeldControl = Exclude<LeaseControl, { action: 'claim' }>;

function createTask(host: CommandHost, actor: string, command: CommandOf<'create'>, origin?: TaskScope) {
  const text = taskText(command.text);
  if (command.channel && host.inThread(command.channel)) throw new Error('This post already has a task');
  const needs = [...new Set(command.needs)];
  const ready = prerequisitesReady(needs.map(id => host.get(id)));
  const root = host.append(randomUUID(), actor, { type: 'message.posted', text });
  let task = host.append(root.id, actor, { type: 'task.created', needs, channel: command.channel ?? null, recordAfter: command.recordAfter }, root);
  const changes = command.labels === undefined ? {} : planLabels(command.labels);
  if (Object.keys(changes).length)
    {task = host.append(task.id, actor, { type: 'message.labeled', entry: task.cursor, changes }, task);}
  if (command.assignee !== undefined) task = host.assign(task, actor, command.assignee, origin);
  host.activity.posted(task, { entry: task.cursor, seq: task.cursor, actor, text: task.text });
  return ready
    ? host.append(task.id, 'board', { type: 'task.ready' }, task)
    : task;
}

const dependencyState = (host: CommandHost, task: Task) =>
  task.needs.every(id => host.get(id).state === 'completed') ? 'ready' : 'waiting';

function link({ host, task, append }: Change, command: CommandOf<'link'>) {
  if (task.channel === command.channel && (task.recordAfter || !command.recordAfter)) return task;
  if (task.channel !== command.channel && (task.channel || host.inThread(command.channel)))
    {throw new Error('This task or post already has a link');}
  return append({ type: 'thread.linked', channel: command.channel, recordAfter: command.recordAfter });
}

function checkNeedsChange(task: View, actor: string, command: CommandOf<'needs'>) {
  if (task.owner !== actor) throw new Error('Only the task creator can change prerequisites');
  if (task.state !== 'ready' && task.state !== 'waiting' && task.state !== 'blocked')
    {throw new Error(`Cannot change prerequisites while the task is ${task.state}`);}
  if (command.expectedRevision !== undefined && command.expectedRevision !== (task.needsRevision ?? 0))
    {throw new Error('Prerequisites changed. Reopen the task and review its current needs.');}
}

function changeNeeds({ host, actor, task, append }: Change, command: CommandOf<'needs'>) {
  checkNeedsChange(task, actor, command);
  const needs = [...new Set(command.needs)];
  if (needs.length === task.needs.length && needs.every((id) => task.needs.includes(id))) return task;
  const ready = prerequisitesReady(needs.map(id => host.get(id)), task.needs);
  const cycle = host.db
    .query(
      `WITH RECURSIVE ancestors(id) AS (
    SELECT value FROM json_each(?) UNION SELECT prerequisite FROM board_needs JOIN ancestors ON dependent=ancestors.id WHERE forum=?
  ) SELECT 1 FROM ancestors WHERE id=? LIMIT 1`
    )
    .get(JSON.stringify(needs), host.forum, task.id);
  if (cycle) throw new Error('These prerequisites would create a dependency cycle');
  // A review candidate belongs to the checkout assembled from the original prerequisites.
  if (task.review) throw new Error('Resolve or cancel the pending patch review before changing its prerequisites');
  const state = task.state === 'blocked' ? 'blocked' : ready ? 'ready' : 'waiting';
  return append({ type: 'task.needs_changed', needs, state });
}

const staleHold = (task: View, command: CommandOf<'hold'>) =>
  (command.expectedEpoch !== undefined && task.epoch !== command.expectedEpoch) ||
  (command.expectedState !== undefined && task.state !== command.expectedState) ||
  (command.expectedRevision !== undefined && (task.holdRevision ?? 0) !== command.expectedRevision);

function hold({ actor, task, append }: Change, command: CommandOf<'hold'>) {
  if (task.owner !== actor) throw new Error('Only the task creator can hold it');
  if (task.state !== 'ready' && task.state !== 'waiting')
    {throw new Error(`Cannot hold a task that is ${task.state}`);}
  if (staleHold(task, command)) throw new Error('This hold form is out of date');
  const question = taskReason(command.reason);
  if (command.kind !== undefined && !/^[a-zA-Z0-9._-]{1,64}$/.test(command.kind))
    {throw new Error('Use a hold kind of 1–64 letters, digits, dots, underscores or hyphens');}
  return append({ type: 'task.blocked', question, kind: command.kind, ownerHold: true });
}

function unblock({ host, actor, task, append }: Change, command: CommandOf<'unblock'>) {
  if (task.owner !== actor) throw new Error('Only the task creator can unblock it');
  if (!currentQuestion(task, command)) throw new Error('This question is no longer active');
  return append({ type: 'task.unblocked', state: dependencyState(host, task) });
}

function cancelOrReopen({ host, actor, task, append }: Change, command: CommandOf<'cancel' | 'reopen'>) {
  checkCancelOrReopen(task, actor, command);
  if (command.action === 'reopen') return append({ type: 'task.reopened', state: dependencyState(host, task) });
  return append({ type: 'task.canceled', reason: taskReason(command.reason) });
}

function complete({ host, task, append }: Change, command: HeldControl) {
  checkReviewCandidate(task, command.review);
  const result = taskResult(command.result);
  const completed = append({ type: 'task.completed', result, reviewedPatch: command.review });
  for (const dependent of host.readyDependents(task.id, id => host.view(id)))
    {host.publish(visible(host.append(dependent.id, 'board', { type: 'task.ready' }, dependent)));}
  return completed;
}

function heldLease(change: Change, command: HeldControl) {
  const { host, actor, task, append } = change;
  if (!holdsLeaseAtEpoch(task, actor, command.epoch, host.now()) || task.proof !== sha256Hex(command.token))
    {throw new Error('This claim is no longer yours');}
  switch (command.action) {
    case 'renew': return append({ type: 'task.renewed', until: host.now() + leaseMs });
    case 'release': return append({ type: 'task.released' });
    case 'fail': return append({ type: 'task.failed', reason: taskReason(command.result) });
    case 'ask': return append({ type: 'task.blocked', question: taskReason(command.result, 'question'), review: command.review });
    case 'complete': return complete(change, command);
    default: command.action satisfies never; throw new Error('Unknown board action');
  }
}

function lease(change: Change, command: LeaseControl) {
  if (!/^[\w-]{43}$/.test(command.token)) throw new Error('Invalid claim credential');
  if (command.action !== 'claim') return heldLease(change, command);
  const { host, actor, task, append } = change;
  if (!change.pairedHandoff) host.checkAdmission();
  checkClaim(task, actor, command.expectedEpoch);
  return append({ type: 'task.claimed', until: host.now() + leaseMs, epoch: task.epoch + 1, proof: sha256Hex(command.token) });
}

function changeTask(change: Change, command: Exclude<BoardCommand, CommandOf<'create'>>) {
  if (command.action === 'link') return link(change, command);
  if (command.action === 'assign') {
    change.host.checkAssignment(change.task, change.actor, command);
    return change.host.assign(change.task, change.actor, command.assignee);
  }
  if (command.action === 'needs') return changeNeeds(change, command);
  if (command.action === 'hold') return hold(change, command);
  if (command.action === 'unblock') return unblock(change, command);
  if (command.action === 'cancel' || command.action === 'reopen') return cancelOrReopen(change, command);
  return lease(change, command);
}

export function applyCommand(host: CommandHost, actor: string, command: BoardCommand, { origin, pairedHandoff = false }: ChangeOptions = {}): View {
  if (command.action === 'create') return createTask(host, actor, command, origin);
  const task = host.view(command.id);
  const append = (fact: BoardFact) => host.append(task.id, actor, fact, task);
  return changeTask({ host, actor, task, append, pairedHandoff }, command);
}
