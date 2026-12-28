import { randomUUID } from 'node:crypto';
import { planLabels } from './board-labels.js';
import type { ManagedCreation, TaskCreation } from './board-managed-create.js';
import { deterministicTask, nativeActor, workerProfile } from './board-task-stage.js';
import { checkAdmission, prerequisitesReady, taskLeaseSeconds, taskText } from './board.js';
import { upstreamOf, type Access, type WriterCore } from './board-managed-writer-core.js';
import { mounted } from './board-managed-writer-mount.js';
import { commit } from './board-managed-writer-reconcile.js';
import { intent, prior } from './board-managed-writer-records.js';
import { claimCredential, isTaskReceipt, type NativeWriter } from './board-managed-writer-types.js';

export type CreateRequest = {
  actor: string;
  request: string;
  input: TaskCreation;
  claim: boolean;
  authorize?: () => Promise<void>;
};

function validInteraction({ actor, request, input }: CreateRequest) {
  return /^discord:\d{1,20}$/.test(actor) && /^\d{1,20}$/.test(input.channel ?? '') &&
    /^\d{1,20}$/.test(request) && input.recordAfter === request;
}
function checkAdoption(ctx: Access, create: CreateRequest) {
  const { input } = create;
  if (!input.channel && !input.recordAfter) return;
  if (!create.authorize || !validInteraction(create))
    {throw new Error('Invalid task post or adoption interaction.');}
  if (ctx.tasks.inThread(input.channel ?? '')) throw new Error('This post already has a task');
}
function resolvedAssignee(ctx: Access, { actor, input, claim }: CreateRequest) {
  const assignee = input.assignee === undefined ? undefined : ctx.core.tasks.resolveAssignee(actor, input.assignee);
  if (assignee?.startsWith('agent:') && !input.channel)
    {throw new Error('Assign this agent from an adopted forum post');}
  if (claim && assignee && assignee !== actor) throw new Error('This task is assigned to another actor');
  return assignee;
}
function creationCommand(ctx: Access, create: CreateRequest, text: string): ManagedCreation {
  const { actor, input, claim } = create;
  if (claim) checkAdmission(ctx.core.admission(ctx.ticket).draining);
  const needs = [...new Set(input.needs)];
  const ready = prerequisitesReady(needs.map(need => ctx.tasks.get(need)));
  if (claim && !ready) throw new Error('Task is waiting');
  const assignee = resolvedAssignee(ctx, create);
  const assigned = assignee ? workerProfile(assignee, actor) : undefined;
  const key = randomUUID();
  return {
    action: 'create',
    id: deterministicTask(ctx.core.forum, ctx.nativeOrigin, key),
    key,
    text,
    needs,
    nativeNeeds: needs.map((need) => upstreamOf(ctx, need)),
    ready,
    labels: planLabels(input.labels ?? {}),
    assignee,
    nativeAssignee: assigned ? nativeActor(assigned) : null,
    profile: assignee === actor ? assigned?.profile : undefined,
    claim,
    channel: input.channel,
    recordAfter: input.recordAfter
  };
}
export function createTask(core: WriterCore, park: NativeWriter, create: CreateRequest) {
  const { actor, request, input, claim, authorize } = create;
  return mounted(core, park, async (ctx) => {
    await authorize?.();
    const original = claim ? { ...input, claim: true } : input;
    const accepted = prior(ctx, 'task', { actor, request, command: original });
    if (accepted) return accepted;
    const text = taskText(input.text);
    checkAdoption(ctx, create);
    const command = creationCommand(ctx, create, text);
    intent(ctx, { actor, request, command }, original);
    return commit(ctx, {
      who: { actor, profile: command.profile },
      path: '/tasks',
      body: {
        id: command.key,
        channel: 'tasks/' + core.forum,
        text: command.text,
        needs: command.nativeNeeds,
        labels: command.labels,
        for: command.nativeAssignee,
        noSync: true,
        ...(claim ? { claim: true, lease: taskLeaseSeconds, token: claimCredential(core.secret, actor, command.id) } : {})
      },
      accepts: isTaskReceipt,
      failure: status => `The native writer did not commit this task creation (HTTP ${status}).`
    });
  });
}
