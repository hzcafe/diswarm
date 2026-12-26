import { isDeepStrictEqual } from 'node:util';
import { matchesFields } from './validation.js';
import { boardAuthor } from './board-authority.js';
import { recordNativeCreation, type ManagedCreation } from './board-managed-create.js';
import { journalPayload } from './board-managed-history.js';
import { deterministicTask, nativeActor } from './board-task-stage.js';
import type { Task, TaskBoard } from './board.js';
import { present, readMessage, type Access } from './board-managed-writer-core.js';
import { profile, view } from './board-managed-writer-identity.js';
import { acceptEvent, checkpoint, saveReceipt, saveView } from './board-managed-writer-records.js';
import { claimCredential, type Assign, type Events, type Pending } from './board-managed-writer-types.js';

export async function acceptCreation(ctx: Access, pending: Pending, command: ManagedCreation, events: Events) {
  const { core } = ctx;
  if (command.id !== deterministicTask(core.forum, ctx.nativeOrigin, command.key))
    {throw new Error('Invalid native task identity.');}
  const [first] = events;
  const upstream = String(first.idx);
  const message = await readMessage(ctx, pending.actor, '/messages/' + upstream + '?limit=1', 'The newly appended native task could not be read.');
  const head = checkpoint(ctx);
  const task = core.db
    .transaction(() => {
      const created = recordNativeCreation(
        core.db,
        { forum: core.forum, ticket: ctx.ticket },
        { actor: pending.actor, command, token: claimCredential(core.secret, pending.actor, command.id) },
        { rows: events, message }
      );
      saveView(ctx, created);
      if (created.channel)
        {core.db
          .query('INSERT INTO board_managed_cards(forum,ticket,id,channel,boundary) VALUES(?,?,?,?,?)')
          .run(core.forum, ctx.ticket, created.id, created.channel, present(created.recordAfter, 'The task card has no post boundary.'));}
      saveReceipt(ctx, pending, first.event_id, { head, response: created });
      return created;
    })
    .immediate();
  const mapping = { source: task.id, upstream, sourceEpoch: 0, upstreamEpoch: 0 };
  ctx.mappings.set(task.id, mapping);
  ctx.byNative.set(upstream, mapping);
  ctx.core.committed([task]);
  return task;
}

type AssignmentFact = ReturnType<TaskBoard['assignment']>;
type Assigned = { fact: AssignmentFact; previous: Task };
function recordedAssignment(ctx: Access, row: Events[0], { fact, previous }: Assigned) {
  const payload = journalPayload(row);
  const mapping = ctx.mappings.get(previous.id);
  const expectedFor = fact.assignee ? nativeActor(profile(ctx.core, fact.assignee, previous)) : null;
  return !!mapping && row.event_type === 'task.assigned' && String(payload.id) === mapping.upstream &&
    payload.for === expectedFor && isDeepStrictEqual(payload.by, boardAuthor(previous.owner));
}
function checkAssignment(ctx: Access, { pending, command, events }: { pending: Pending; command: Assign; events: Events }, assigned: Assigned) {
  const { previous } = assigned;
  const revised = command.expectedRevision === undefined || command.expectedRevision === (previous.assignmentRevision ?? 0);
  if (pending.actor !== previous.owner || events.length !== 1 || !revised || !recordedAssignment(ctx, events[0], assigned))
    {throw new Error('The native assignment differs from the owner request.');}
}
export async function acceptAssignment(ctx: Access, pending: Pending, command: Assign, events: Events) {
  const previous = ctx.tasks.get(command.id);
  const fact = ctx.core.tasks.assignment(previous, command.assignee);
  checkAssignment(ctx, { pending, command, events }, { fact, previous });
  const [row] = events;
  const task: Task = await view(ctx, command.id, {
    ...previous,
    assignee: fact.assignee ?? undefined,
    assignmentScope: fact.scope
  });
  const { state, holder, epoch, until, leaseScope } = previous;
  if (!matchesFields(task, { state, holder, epoch, until, leaseScope }))
    {throw new Error('The native assignment changed its lease.');}
  return acceptEvent(ctx, { pending, task, row, record: () => {
    task.assignmentRevision = ctx.appendFact({ root: task.id, actor: previous.owner, row }, fact);
    saveView(ctx, task);
    return task;
  } });
}
