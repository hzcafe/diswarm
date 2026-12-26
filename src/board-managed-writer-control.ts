import { isDeepStrictEqual } from 'node:util';
import type { TaskFilter } from './board-labels.js';
import { reservedWorker, verifiedReview } from './board-supervised-claims.js';
import { nativeActor, nativeLeaseEpoch } from './board-task-stage.js';
import {
  checkAdmission, checkCancelOrReopen, checkClaim, checkReviewCandidate, currentQuestion, holdsLeaseAtEpoch,
  taskLeaseSeconds, taskReason, taskResult, type Task, type TaskBoard
} from './board.js';
import { journalBoundary, mappingOf, type Access, type WriterCore } from './board-managed-writer-core.js';
import { caller, leaseCaller, profile, view } from './board-managed-writer-identity.js';
import { mounted } from './board-managed-writer-mount.js';
import { commit } from './board-managed-writer-reconcile.js';
import { intent, localReceipt, prior, saveView } from './board-managed-writer-records.js';
import {
  claimCredential, isTaskReceipt, usesHeldLease,
  type Assign, type Control, type HeldControl, type NativeWriter
} from './board-managed-writer-types.js';

export type ControlCall = { actor: string; request: string; command: Control; authorize?: () => Promise<void> };
type Execution = ControlCall & { input: unknown };
type Planned = { body: object } | { done: Task };
type OwnedControl = Exclude<Control, HeldControl>;

function confirmUnchangedAssignee(ctx: Access, { actor, request }: Execution, command: Assign,
  { task, fact }: { task: Task; fact: ReturnType<TaskBoard['assignment']> }) {
  if (isDeepStrictEqual(fact.scope, task.assignmentScope)) {
    localReceipt(ctx, actor, request, { command, result: task, boundary: 0, event: null });
    return task;
  }
  // Board already has the selected worker. A changed Discord delegation belongs to the bridge.
  const { core } = ctx;
  const boundary = journalBoundary(ctx);
  const current = core.db.transaction(() => {
    const entry = core.db.query('INSERT INTO board_events(forum,root,actor,at,fact) VALUES(?,?,?,?,?)')
      .run(ctx.partition, task.id, actor, Date.now(), JSON.stringify(fact));
    const seq = Number(entry.lastInsertRowid);
    const result = { ...task, assignmentRevision: seq, assignmentScope: fact.scope };
    saveView(ctx, result);
    localReceipt(ctx, actor, request, { command, result, boundary, event: 'discord-scope:' + seq });
    return result;
  }).immediate();
  core.committed([current]);
  return current;
}
async function assignBody(ctx: Access, call: Execution, command: Assign, task: Task): Promise<Planned> {
  ctx.core.tasks.checkAssignment(task, call.actor, command);
  const fact = ctx.core.tasks.assignment(task, command.assignee);
  if (fact.assignee === (task.assignee ?? null)) {
    await call.authorize?.();
    return { done: confirmUnchangedAssignee(ctx, call, command, { task, fact }) };
  }
  return { body: { for: fact.assignee ? nativeActor(profile(ctx.core, fact.assignee, task)) : null } };
}
function claimBody(ctx: Access, { actor, request }: Execution, command: Extract<Control, { action: 'claim' }>, task: Task) {
  const reservation = reservedWorker({ db: ctx.core.db, forum: ctx.core.forum, ticket: ctx.ticket }, task.id);
  const admitted =
    reservation &&
    actor === 'swarm:' + reservation.id &&
    reservation.epoch === task.epoch + 1 &&
    reservation.request === request;
  if ((reservation || actor.startsWith('swarm:')) && !admitted)
    {throw new Error('The task has a different worker reservation.');}
  if (!admitted) checkAdmission(ctx.core.admission(ctx.ticket).draining);
  checkClaim(task, actor, command.expectedEpoch);
  return { token: command.token, lease: taskLeaseSeconds };
}
function unblockBody(actor: string, command: Extract<Control, { action: 'unblock' }>, task: Task) {
  if (task.owner !== actor || !currentQuestion(task, command))
    {throw new Error('Only the creator can unblock the current question.');}
  return {};
}
async function ownerBody(ctx: Access, call: Execution, command: OwnedControl, task: Task): Promise<Planned> {
  if (command.action === 'assign') return assignBody(ctx, call, command, task);
  if (command.action === 'unblock') return { body: unblockBody(call.actor, command, task) };
  if (command.action === 'claim') return { body: claimBody(ctx, call, command, task) };
  checkCancelOrReopen(task, call.actor, command);
  return { body: command.action === 'cancel' ? { reason: taskReason(command.reason) } : {} };
}
function heldFields(command: HeldControl, task: Task): object {
  if (command.action === 'renew') return { lease: taskLeaseSeconds };
  if (command.action === 'fail' || command.action === 'ask') return { reason: taskReason(command.result) };
  if (command.action !== 'complete') return {};
  const body = { result: taskResult(command.result) };
  checkReviewCandidate(task, command.review);
  return body;
}
function heldBody(ctx: Access, actor: string, command: HeldControl, task: Task) {
  if (!holdsLeaseAtEpoch(task, actor, command.epoch)) throw new Error('This claim is no longer yours');
  const body = heldFields(command, task);
  if (command.review) verifiedReview({ db: ctx.core.db, forum: ctx.core.forum, ticket: ctx.ticket }, actor, task, command.review);
  return { epoch: nativeLeaseEpoch(mappingOf(ctx, task.id), task.epoch), token: command.token, ...body };
}
function controller(ctx: Access, { actor, command }: Execution, task: Task) {
  if (command.action === 'assign') return { actor };
  return usesHeldLease(command) ? leaseCaller(ctx, actor, task) : caller(ctx.core, actor, task);
}
async function execute(ctx: Access, call: Execution) {
  const { actor, request, command, input, authorize } = call;
  await authorize?.();
  const accepted = prior(ctx, 'task', { actor, request, command: input });
  if (accepted !== undefined) return accepted;
  const task = await view(ctx, command.id);
  const planned: Planned = usesHeldLease(command)
    ? { body: heldBody(ctx, actor, command, task) }
    : await ownerBody(ctx, call, command, task);
  if ('done' in planned) return planned.done;
  await authorize?.();
  intent(ctx, { actor, request, command }, input);
  const who = controller(ctx, call, task);
  const path = '/tasks/' + mappingOf(ctx, task.id).upstream + '/' + (command.action === 'ask' ? 'block' : command.action);
  return commit(ctx, {
    who, path, body: planned.body, accepts: isTaskReceipt,
    failure: status => `The native writer did not commit this task control (HTTP ${status}).`
  });
}
export function control(core: WriterCore, park: NativeWriter, call: ControlCall) {
  return mounted(core, park, (ctx) => execute(ctx, { ...call, input: call.command }));
}

export type ReadyRequest = {
  actor: string;
  request: string;
  owners: string[];
  filter: TaskFilter;
  signal: AbortSignal;
  access?: (task: string) => Promise<boolean>;
};
export function claimReady(core: WriterCore, park: NativeWriter, { actor, request, owners, filter, signal, access }: ReadyRequest) {
  return mounted(core, park, async (ctx) => {
    const input = core.tasks.claimInput(owners, filter);
    const guard = async (id: string) => {
      signal.throwIfAborted();
      if (access && !(await access(id))) throw new Error('This assignment or its original forum post is unavailable');
      signal.throwIfAborted();
    };
    const accepted = prior(ctx, 'task', { actor, request, command: input });
    if (accepted) {
      await guard(accepted.id);
      return accepted;
    }
    checkAdmission(core.admission(ctx.ticket).draining);
    signal.throwIfAborted();
    const selection = access ? { ...filter, assignee: actor } : filter;
    for (const candidate of ctx.tasks.scan(selection, 0, { actor, owners, rank: 0 })) {
      signal.throwIfAborted();
      if (reservedWorker({ db: core.db, forum: core.forum, ticket: ctx.ticket }, candidate.id) || (access && !(await access(candidate.id))))
        {continue;}
      const command = { action: 'claim' as const, id: candidate.id, token: claimCredential(core.secret, actor, candidate.id) };
      const task = await execute(ctx, { actor, request, command, input, authorize: () => guard(candidate.id) });
      await guard(task.id);
      return task;
    }
    return undefined;
  });
}
