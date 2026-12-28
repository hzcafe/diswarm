import type { MessageView } from '@vercel/board';
import { taskLog } from './board-journal.js';
import { matchesFields } from './validation.js';
import { boardPrincipal, canonicalBoardActor } from './board-authority.js';
import { workerLauncher } from './board-supervised-claims.js';
import { nativeReplyTip } from './board-managed-replies.js';
import { appendLifecycle, type JournalChange } from './board-managed-history.js';
import { assignmentIdentity, nativeActor, nativeLeaseEpoch, sourceLeaseEpoch, type Mapping } from './board-task-stage.js';
import { taskEnded, type Task } from './board.js';
import { mappingOf, readMessage, upstreamOf, type Access, type WriterCore } from './board-managed-writer-core.js';
import { holderEvents } from './board-managed-writer-types.js';

type NativeTask = NonNullable<MessageView['task']>;
type Binding = { mapping: Mapping; base: Task };

export function profile(core: WriterCore, actor: string, task: Task) {
  const agentOwner = actor.startsWith('agent:') ? core.db.query<{ owner: string }, [string, string]>(
    "SELECT 'discord:'||owner AS owner FROM board_agents WHERE forum=? AND agent=?"
  ).get(core.forum, actor.slice(6))?.owner : undefined;
  return assignmentIdentity(actor, task.owner, agentOwner);
}
export function caller(core: WriterCore, actor: string, base: Task) {
  return base.assignee === actor ? profile(core, actor, base) : { actor };
}
// Assignment can change while the lease remains with its original principal and profile.
export function leaseCaller(ctx: Access, actor: string, task: Task, before = Number.MAX_SAFE_INTEGER) {
  const mapping = mappingOf(ctx, task.id);
  const claim = ctx.journal
    .query<
      { holder: string },
      [string, string, number, number]
    >("SELECT json_extract(payload,'$.by.actor') AS holder FROM a2_events WHERE session_id=? AND event_type='task.claimed' AND json_extract(payload,'$.id')=CAST(? AS INTEGER) AND json_extract(payload,'$.epoch')=? AND idx<? ORDER BY idx DESC LIMIT 1")
    .get(taskLog, mapping.upstream, nativeLeaseEpoch(mapping, task.epoch), before);
  if (claim?.holder === boardPrincipal(actor)) return { actor };
  const delegated = profile(ctx.core, actor, task);
  if (claim?.holder === nativeActor(delegated)) return delegated;
  throw new Error('The native claim has a different holder.');
}
function decode(ctx: Access, id: string, base: Task) {
  for (const actor of [base.assignee, base.holder])
    {if (actor && id === nativeActor(profile(ctx.core, actor, base))) return actor;}
  const actor = canonicalBoardActor(id);
  if (actor !== undefined && (workerLauncher({ db: ctx.core.db, forum: ctx.core.forum, ticket: ctx.ticket }, actor, base) ||
      /^(?:discord:\d{1,20}|local:\d+\+[\w.-]{1,80})$/.test(actor))) return actor;
  throw new Error('Unknown native worker identity.');
}
function nativeTask(ctx: Access, message: MessageView, { mapping, base }: Binding): NativeTask {
  const t = message.task;
  if (!t || !matchesFields(message, { id: mapping.upstream, channel: 'tasks/' + ctx.core.forum }) ||
      message.deleted || t.owner !== boardPrincipal(base.owner) ||
      t.for !== (base.assignee ? nativeActor(caller(ctx.core, base.assignee, base)) : null))
    {throw new Error('The native task differs from its managed binding.');}
  return t;
}
function viewHolder(ctx: Access, t: NativeTask, { mapping, base }: Binding) {
  const claimed = t.claim ? decode(ctx, t.claim.actor, base) : null;
  if (t.state !== 'completed') return claimed;
  const row = ctx.journal
    .query<
      { actor: string },
      [string, number, string]
    >("SELECT json_extract(payload,'$.by.actor') AS actor FROM a2_events WHERE session_id=? AND idx>? AND event_type='task.completed' AND json_extract(payload,'$.id')=CAST(? AS INTEGER) ORDER BY idx DESC LIMIT 1")
    .get(taskLog, ctx.baseline, mapping.upstream);
  return row ? decode(ctx, row.actor, base) : base.holder;
}
function blockedFields(t: NativeTask, base: Task) {
  return {
    question: t.blocked?.reason ?? undefined,
    holdKind: t.blocked?.kind ?? undefined,
    ownerHold: t.blocked ? base.ownerHold : undefined
  };
}
function claimFields(t: NativeTask, base: Task) {
  if (!t.claim) return { leaseScope: undefined, until: null };
  return {
    leaseScope: base.state === 'claimed' ? base.leaseScope : base.assignmentScope,
    until: Date.parse(t.claim.until)
  };
}
export async function view(ctx: Access, id: string, base = ctx.tasks.get(id)): Promise<Task> {
  const mapping = ctx.mappings.get(id);
  if (!mapping) throw new Error('Unknown managed task.');
  const message = await readMessage(ctx, base.owner, '/messages/' + encodeURIComponent(mapping.upstream) + '?limit=1',
    'The native writer could not read the task.');
  const t = nativeTask(ctx, message, { mapping, base });
  const holder = viewHolder(ctx, t, { mapping, base });
  return {
    ...base,
    state: t.state,
    epoch: sourceLeaseEpoch(mapping, t.epoch),
    holder,
    ...claimFields(t, base),
    result: t.result,
    reason: t.reason ?? undefined,
    ...blockedFields(t, base),
    review: taskEnded(t.state) ? undefined : base.review
  };
}
export function projectLifecycle(ctx: Access, actor: string, task: Task, row: JournalChange) {
  return appendLifecycle(ctx, { actor, task, row }, () => nativeActor(holderEvents.has(row.event_type)
    ? leaseCaller(ctx, actor, task, row.idx) : caller(ctx.core, actor, task)));
}
export function discussionTip(ctx: Access, task: Task, before?: number) {
  const { core } = ctx;
  return nativeReplyTip(core.store, core.forum, task, {
    journal: ctx.journal,
    root: upstreamOf(ctx, task.id),
    partition: ctx.partition,
    before,
    entryOf: (native, event) =>
      core.db
        .query<
          { entry: number },
          string[]
        >('SELECT entry FROM board_managed_replies WHERE forum=? AND ticket=? AND id=? AND event=?')
        .get(core.forum, ctx.ticket, task.id, event)?.entry ??
      ctx.copies.find((copy) => copy.task === task.id && copy.native === native)?.entry
  });
}
