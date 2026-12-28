import { isDeepStrictEqual } from 'node:util';
import { sha256Hex } from './digest.js';
import { boardAuthor } from './board-authority.js';
import { confirmedAlarm } from './board-lease-clock.js';
import { journalChanges, journalPayload, matchesJournalAuthor } from './board-managed-history.js';
import { verifiedReview } from './board-supervised-claims.js';
import { nativeLeaseEpoch, type Mapping } from './board-task-stage.js';
import type { Task } from './board.js';
import { upstreamOf, type Access } from './board-managed-writer-core.js';
import { caller, leaseCaller, projectLifecycle, view } from './board-managed-writer-identity.js';
import { checkpoint, saveReceipt, saveView } from './board-managed-writer-records.js';
import { claimCredential, effects, type Events, type LifecycleCommand, type Pending } from './board-managed-writer-types.js';

type Fact = ReturnType<typeof journalPayload>;
type Lifecycle = { pending: Pending; command: LifecycleCommand; events: Events };

function matchesOutcome(ctx: Access, pending: Pending, command: LifecycleCommand, fact: Fact) {
  if (command.action === 'claim') return fact.token === sha256Hex(claimCredential(ctx.core.secret, pending.actor, command.id));
  if (command.action === 'cancel') return fact.reason === command.reason?.trim();
  if (command.action === 'fail' || command.action === 'ask') return fact.reason === command.result?.trim();
  if (command.action === 'complete') return fact.result === (command.result ?? '');
  return true;
}
function checkAttribution(ctx: Access, { pending, command, events }: Lifecycle, mapping: Mapping) {
  const [first] = events;
  const fact = journalPayload(first);
  const previous = ctx.tasks.get(command.id);
  const effect = effects[command.action];
  const who = effect.author === 'holder'
    ? leaseCaller(ctx, pending.actor, previous, first.idx)
    : caller(ctx.core, pending.actor, previous);
  const expectedEpoch = nativeLeaseEpoch(mapping, previous.epoch) + (command.action === 'claim' ? 1 : 0);
  const authored = effect.author === 'clock'
    ? fact.by === undefined
    : matchesJournalAuthor(fact.by, boardAuthor(who.actor, who.profile));
  if (
    first.event_type !== effect.event ||
    String(fact.id) !== mapping.upstream ||
    !authored ||
    (effect.epoch && fact.epoch !== expectedEpoch) ||
    !matchesOutcome(ctx, pending, command, fact)
  )
    {throw new Error('The native append cannot be attributed to its pending request.');}
  return { fact, previous };
}
function applyReview(ctx: Access, { pending, command }: Lifecycle, previous: Task, task: Task) {
  if ((command.action !== 'ask' && command.action !== 'complete') || !command.review) return;
  const proof = verifiedReview({ db: ctx.core.db, forum: ctx.core.forum, ticket: ctx.ticket }, pending.actor, previous, command.review);
  if (command.action === 'complete') task.reviewedPatch = proof;
  else task.review = proof;
}
function awaitedDependents(ctx: Access, command: LifecycleCommand, task: Task, mapping: Mapping) {
  const ready = new Map<string, string>();
  if (command.action === 'unblock' && task.needs.length && task.state === 'ready') ready.set(mapping.upstream, task.id);
  if (command.action === 'complete') {
    for (const dependent of ctx.core.tasks.readyDependents(task.id, id => ctx.tasks.get(id), ctx.partition))
      {ready.set(upstreamOf(ctx, dependent.id), dependent.id);}
  }
  return ready;
}
async function releasedDependents(ctx: Access, events: Events, ready: Map<string, string>, task: Task) {
  const changed = [task];
  for (const event of events.slice(1)) {
    const native = String(journalPayload(event).id);
    const dependent = ready.get(native);
    if (event.event_type !== 'task.ready' || !dependent) throw new Error('Unexpected native dependent transition.');
    ready.delete(native);
    const released = await view(ctx, dependent);
    if (released.state !== 'ready') throw new Error('The released dependent is unavailable.');
    if (released.id !== task.id) changed.push(released);
  }
  if (ready.size) throw new Error('A dependent is missing its native ready event.');
  return changed;
}
function endWorker(ctx: Access, { pending, command }: Lifecycle, task: Task) {
  if (
    pending.actor.startsWith('swarm:') &&
    pending.request === pending.actor.slice(6) + '-outcome' &&
    ['complete', 'fail', 'ask'].includes(command.action)
  )
    {ctx.core.db
      .query("UPDATE board_workers SET stage='ended' WHERE id=? AND forum=? AND ticket=? AND task=? AND epoch=?")
      .run(pending.actor.slice(6), ctx.core.forum, ctx.ticket, task.id, task.epoch);}
}
function recordLifecycle(ctx: Access, lifecycle: Lifecycle, task: Task, changed: Task[]) {
  const { pending, command, events } = lifecycle;
  const head = checkpoint(ctx);
  ctx.core.db
    .transaction(() => {
      // A native callback can append while the task and its dependents are being read.
      if (!isDeepStrictEqual(events, journalChanges(ctx.journal, pending.boundary, head.cursor)))
        {throw new Error('The native lifecycle events changed before their receipt.');}
      for (const row of events) {
        const seq = projectLifecycle(ctx, pending.actor, task, row);
        if (row.event_type === 'task.blocked') task.holdRevision = seq;
      }
      for (const changedView of changed) saveView(ctx, changedView);
      if (command.action === 'expire')
        {ctx.core.db
          .query('UPDATE board_managed_alarms SET digest=? WHERE forum=? AND ticket=? AND request=?')
          .run(confirmedAlarm(ctx.journal, command), ctx.core.forum, ctx.ticket, pending.request);}
      saveReceipt(ctx, pending, events[0].event_id, { head, response: task });
      endWorker(ctx, lifecycle, task);
    })
    .immediate();
  ctx.core.committed(changed);
}
export async function acceptLifecycle(ctx: Access, pending: Pending, command: LifecycleCommand, events: Events) {
  const lifecycle = { pending, command, events };
  const mapping = ctx.mappings.get(command.id);
  if (!mapping) throw new Error('The pending task has no native binding.');
  const { fact, previous } = checkAttribution(ctx, lifecycle, mapping);
  const task = await view(ctx, command.id);
  if (
    !effects[command.action].states.includes(task.state) ||
    (task.state === 'claimed' && (task.until !== Date.parse(String(fact.until)) || task.holder !== pending.actor))
  )
    {throw new Error('The native task does not reflect its journal receipt.');}
  applyReview(ctx, lifecycle, previous, task);
  const ready = awaitedDependents(ctx, command, task, mapping);
  const changed = await releasedDependents(ctx, events, ready, task);
  recordLifecycle(ctx, lifecycle, task, changed);
  return task;
}
