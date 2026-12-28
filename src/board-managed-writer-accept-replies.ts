import { isDeepStrictEqual } from 'node:util';
import { sha256Json } from './digest.js';
import { matchesFields } from './validation.js';
import { revisedDelivery } from './board-author-delivery.js';
import { authorBinding, correctionCopyDigest, correctionInput, settledFiles, verifiedCorrection } from './board-author-correction.js';
import { checkRemoval, importRemoval, observerReceipt, removalFact, type DiscordRemoval } from './board-managed-discord-removal.js';
import { discordEditFact } from './board-managed-discord-edit.js';
import { discordObservationMatches, recordManagedReply, type ManagedReply } from './board-managed-replies.js';
import { acceptWorkerCandidate } from './board-supervised-claims.js';
import type { AuthorCorrection, DiscordEdit } from './board-reply-revision.js';
import type { JournalChange } from './board-managed-history.js';
import type { Task } from './board.js';
import { readMessage, verifyEvidence, type Access } from './board-managed-writer-core.js';
import { discussionTip } from './board-managed-writer-identity.js';
import { acceptEvent, checkpoint, eventMessage, matchesIncomingRevision } from './board-managed-writer-records.js';
import type { Events, Pending } from './board-managed-writer-types.js';

export async function acceptRemoval(ctx: Access, pending: Pending, command: DiscordRemoval) {
  const task = ctx.tasks.get(command.id);
  if (
    !matchesIncomingRevision(ctx, task, command, command.author) ||
    ctx.mappings.get(task.id)?.upstream !== command.root
  )
    {throw new Error('The Discord removal lost its original delivery receipt.');}
  checkRemoval(
    command,
    pending,
    task,
    ctx.core.tasks.source(command.source.channel, command.source.message, ctx.partition)
  );
  const row = await importRemoval({ native: ctx.native, journal: ctx.journal, forum: ctx.core.forum }, command, pending.boundary);
  const head = checkpoint(ctx);
  const observer = observerReceipt(ctx.journal);
  if (!observer) throw new Error('Missing native Gateway observer registration.');
  return acceptEvent(ctx, { pending, task, row, head, record: () => {
    const seq = ctx.appendFact({ root: task.id, actor: pending.actor, row }, removalFact(command));
    return { seq, observer };
  } });
}

function boundCorrection(ctx: Access, pending: Pending, command: AuthorCorrection, events: Events) {
  const task = ctx.tasks.get(command.id);
  const { selection } = command;
  const bound = authorBinding(ctx.core.store, ctx.core.forum, ctx, { task, selection, actor: pending.actor });
  const accepted = bound.delivered && !bound.tip.removed && bound.tip.revision === command.previous;
  if (
    events.length !== 1 ||
    ctx.mappings.get(task.id)?.upstream !== command.root ||
    !accepted ||
    !matchesFields(bound, {
      target: command.target, message: command.message, revision: command.revision, files: command.files
    }) ||
    pending.digest !== sha256Json(correctionInput(selection, command.previous, command.text))
  )
    {throw new Error('The native correction lost the original contributor or accepted revision.');}
  return { task, bound };
}
type CorrectionRecord = {
  command: AuthorCorrection;
  task: Task;
  first: JournalChange;
  message: string;
  fact: ReturnType<typeof verifiedCorrection>['fact'];
  before: ReturnType<typeof verifiedCorrection>['before'];
};
function recordCorrection(ctx: Access, pending: Pending, { command, task, first, message, fact, before }: CorrectionRecord) {
  const { core } = ctx;
  const { selection } = command;
  const seq = ctx.appendFact({ root: task.id, actor: pending.actor, row: first }, fact);
  const files = settledFiles(core.store, selection.channel, message, before);
  const payload = revisedDelivery(before, { entry: seq, message, previous: command.previous, previousFiles: files, text: command.text, ticket: ctx.ticket });
  const copy = {
    entry: seq, id: task.id, event: first.event_id, post: selection.channel,
    boundary: selection.boundary, payload: JSON.stringify(payload), message
  };
  core.db.query(`INSERT INTO board_managed_replies(forum,ticket,entry,id,event,post,boundary,payload,message)
    VALUES($forum,$ticket,$entry,$id,$event,$post,$boundary,$payload,$message)`)
    .run({ forum: core.forum, ticket: ctx.ticket, ...copy });
  core.db.query('INSERT INTO board_managed_corrections(forum,ticket,entry,digest) VALUES(?,?,?,?)')
    .run(core.forum, ctx.ticket, seq, correctionCopyDigest(core.forum, ctx.ticket, copy));
  return { seq };
}
export async function acceptCorrection(ctx: Access, pending: Pending, command: AuthorCorrection, events: Events) {
  const [first] = events;
  const { task, bound } = boundCorrection(ctx, pending, command, events);
  const message = await eventMessage(ctx, pending.actor, first, 'Missing native author correction event.');
  await verifyEvidence(ctx, pending.actor, command.files);
  const { fact, before } = verifiedCorrection(command, { actor: pending.actor, row: first, message, forum: ctx.core.forum, before: bound.before });
  return acceptEvent(ctx, { pending, task, row: first, record: () =>
    recordCorrection(ctx, pending, { command, task, first, message: bound.message, fact, before }) });
}

export async function acceptDiscordEdit(ctx: Access, pending: Pending, command: DiscordEdit, events: Events) {
  const [first] = events;
  if (events.length !== 1 || ctx.mappings.get(command.id)?.upstream !== command.root)
    {throw new Error('Unexpected native events for the Discord edit.');}
  const message = await eventMessage(ctx, pending.actor, first, 'The native edit has no matching event.');
  const task = ctx.tasks.get(command.id);
  if (
    !matchesIncomingRevision(ctx, task, command, pending.actor) ||
    !discordObservationMatches(pending.request, pending.digest, task.id, command.source)
  )
    {throw new Error('The native edit is outside its original Discord post.');}
  if (command.replacesFiles) await verifyEvidence(ctx, pending.actor, command.files);
  return acceptEvent(ctx, { pending, task, row: first, record: () => {
    const prior = ctx.core.tasks.source(command.source.channel, command.source.message, ctx.partition);
    const fact = discordEditFact(command, { actor: pending.actor, task, previous: prior }, { row: first, message, forum: ctx.core.forum });
    const seq = ctx.appendFact({ root: task.id, actor: pending.actor, row: first }, fact);
    return { seq };
  } });
}

export async function acceptPost(ctx: Access, pending: Pending, command: ManagedReply, events: Events) {
  const [first] = events;
  if (events.length !== 1 || ctx.mappings.get(command.id)?.upstream !== command.root)
    {throw new Error('Unexpected native events or task binding for this reply.');}
  const task = ctx.tasks.get(command.id);
  if (command.after && !isDeepStrictEqual(command.after, discussionTip(ctx, task, first.idx).condition))
    {throw new Error('The guarded reply no longer identifies the reviewed native message.');}
  const message = await readMessage(ctx, pending.actor, '/posts/' + encodeURIComponent(command.key), 'Could not verify the native reply.');
  const { core } = ctx;
  return acceptEvent(ctx, { pending, task, row: first, record: () => {
    const receipt = recordManagedReply(core.store, { forum: core.forum, ticket: ctx.ticket, origin: ctx.nativeOrigin }, { actor: pending.actor, command, task }, { row: first, message });
    acceptWorkerCandidate({ db: core.db, forum: core.forum, ticket: ctx.ticket }, { actor: pending.actor, request: pending.request, task, entry: receipt.seq, files: command.files });
    core.db.query('DELETE FROM board_managed_reply_inputs WHERE forum=? AND ticket=? AND actor=? AND request=?')
      .run(core.forum, ctx.ticket, pending.actor, pending.request);
    return receipt;
  } });
}
