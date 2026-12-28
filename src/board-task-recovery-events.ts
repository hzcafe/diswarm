import type { NativeRow } from './board-journal.js';
import { matchesFields } from './validation.js';
import { sha256Hex } from './digest.js';
import { recoverAuthorCorrection } from './board-author-recovery.js';
import { nativeReplyTip } from './board-managed-replies.js';
import { recoverManagedReply } from './board-managed-reply-recovery.js';
import { recoveredDiscordEdit } from './board-managed-discord-edit.js';
import { nativeTransition, type NativeTransition } from './board-managed-history.js';
import { isDeepStrictEqual } from 'node:util';
import type { BoardEventView } from '@vercel/board';
import { planLabels } from './board-labels.js';
import type { PublishedCopy } from './board-publication.js';
import { recoverPublishedEdit, recoverPublishedReply } from './board-publication-recovery.js';
import { reactionName } from './board-emoji.js';
import { assignmentFact, type BoardFact } from './board.js';
import { incompatible, type NewCard, type ProjectionState, type PublishedEntry } from './board-task-recovery-common.js';
import { add, checkStep, local, openStep, refs, replyReplay, reviewed, target, type EventOf, type Step } from './board-task-recovery-step.js';

const messageKinds = new Set<string>(['message.posted', 'message.edited', 'message.deleted', 'labels.changed', 'reaction.added', 'reaction.removed']);
type MessageEvent = EventOf<'message.posted' | 'message.edited' | 'message.deleted' | 'labels.changed' | 'reaction.added' | 'reaction.removed'>;
const isMessageEvent = (e: BoardEventView): e is MessageEvent => messageKinds.has(e.type);
const taskKinds = new Set<string>(['task.created', 'task.assigned', 'task.needs_changed', 'task.unblocked', 'task.reopened', 'task.blocked', 'task.completed']);
type TaskEvent = EventOf<'task.created' | 'task.assigned' | 'task.needs_changed' | 'task.unblocked' | 'task.reopened' | 'task.blocked' | 'task.completed'>;
const isTaskEvent = (e: BoardEventView): e is TaskEvent => taskKinds.has(e.type);

const replyTo = (s: Step) => s.m.replyTo ? { replyTo: 'native:' + s.m.replyTo } : {};

function publishedReply(s: Step, publication: PublishedCopy) {
  const { m } = s;
  const parent = m.replyTo ? s.p.published(m.replyTo) : undefined;
  if (!m.re || (parent && !matchesFields(parent, { task: s.root, post: publication.post, adoption: publication.adoption })))
    {throw incompatible('native publication reply target differs');}
  const entry = recoverPublishedReply(replyReplay(s), publication, parent?.message);
  s.cursor.first = s.cursor.last = entry;
  s.p.publications.delete(m.id);
  return { entry, published: { ...publication, entry, textSha256: sha256Hex(m.text) } };
}

function postedEntry(s: Step): { entry: number; published?: PublishedEntry } {
  const { managed, m } = s;
  if (managed?.command.action === 'post') {
    const entry = recoverManagedReply(replyReplay(s), managed.command, managed.receipt, () => nativeReplyTip(s.p.store, s.p.source.forum, local(s), {
      journal: s.p.journal,
      root: s.id,
      before: s.row.idx,
      entryOf: (native) => {
        const original = s.p.messages.get(native);
        return original?.task === s.root ? original.entry : undefined;
      }
    }).condition);
    s.p.board.activity.posted(local(s), { entry, seq: entry, actor: s.actor, text: m.text });
    return { entry };
  }
  if (s.publication) return publishedReply(s, s.publication);
  const fact: BoardFact = m.re
    ? { type: 'message.replied', text: m.text, source: { ...s.origin, ...replyTo(s) } }
    : { type: 'message.posted', text: m.text };
  return { entry: add(s, fact) };
}

function posted(s: Step, e: EventOf<'message.posted'>) {
  const { m } = s;
  if (!m.noSync) throw incompatible('a message is eligible for external sync');
  const { entry, published } = postedEntry(s);
  const attachments = e.payload.attachments ?? [];
  if (!isDeepStrictEqual(attachments, m.attachments))
    {throw incompatible('the journal and message disagree on attachments');}
  s.p.copies.linkFiles({ task: s.root, message: m.id, entry }, attachments);
  s.p.messages.set(m.id, published ?? { entry, task: s.root });
  if (s.managed?.command.action !== 'post' && Object.keys(e.payload.labels).length)
    {add(s, { type: 'message.labeled', entry, changes: planLabels(e.payload.labels) });}
}

function managedRevision(s: Step) {
  const { managed } = s;
  if (managed?.command.action === 'correct-reply') {
    recoverAuthorCorrection(replyReplay(s), managed.command, managed.receipt, s.p.journal);
    return true;
  }
  if (managed?.command.action === 'discord-edit') {
    recoveredDiscordEdit(replyReplay(s), managed.command, managed.receipt);
    return true;
  }
  return false;
}

function revised(s: Step, e: EventOf<'message.edited' | 'message.deleted'>) {
  const { m } = s;
  if (!m.re) throw incompatible('editing or deleting a task root requires a matching legacy root revision');
  const original = target(s);
  if (managedRevision(s)) return;
  if ('discordObservation' in s.payload || 'attachments' in s.payload)
    {throw incompatible('an attachment revision requires its recorded Discord observation');}
  if (s.edit) {
    if (!s.copy) throw incompatible('missing original recipient of a correction');
    s.cursor.first = s.cursor.last = recoverPublishedEdit(replyReplay(s), s.edit, original);
    s.p.edits.delete(s.row.idx);
    if (s.edit.after) s.copy.textSha256 = sha256Hex(m.text);
    return;
  }
  if (e.type === 'message.edited') {
    add(s, { type: e.type, text: m.text, source: { ...s.origin, editedAt: s.at, ...replyTo(s) } });
    return;
  }
  add(s, { type: e.type, source: s.origin });
  s.p.copies.unlinkFiles(m.id);
}

function relabeled(s: Step, e: EventOf<'labels.changed'>) {
  const changes: Record<string, string | null> = planLabels(e.payload.set);
  for (const key of e.payload.unset) {
    planLabels({ [key]: 'previous' });
    changes[key] = null;
  }
  add(s, { type: 'message.labeled', entry: target(s), changes });
}

function reacted(s: Step, e: EventOf<'reaction.added' | 'reaction.removed'>) {
  add(s, {
    type: 'message.reacted',
    entry: target(s),
    via: 'board',
    change: { emoji: reactionName(e.payload.emoji), member: s.actor, copy: '', kind: 'board', on: e.type === 'reaction.added' }
  });
}

function messageEvent(s: Step, e: MessageEvent) {
  if (e.type === 'message.posted') posted(s, e);
  else if (e.type === 'message.edited' || e.type === 'message.deleted') revised(s, e);
  else if (e.type === 'labels.changed') relabeled(s, e);
  else reacted(s, e);
}

function createdBinding(s: Step, e: EventOf<'task.created'>) {
  const { m } = s;
  if (!m.task || m.by.actor !== e.actor?.id) throw incompatible('new task creation lacks its author or owner');
  const binding = s.p.newCards.get(s.root);
  const owner = s.p.actor(m.task.owner);
  if (binding && (binding.owner !== owner || binding.event !== m.thread || s.p.board.inThread(binding.channel)))
    {throw incompatible('the created task post has another owner or binding');}
  return { binding, owner, state: m.task.state };
}

function assignCreated(s: Step, delegate: string, binding: NewCard | undefined) {
  const assignee = s.p.actor(delegate); const task = local(s);
  if ((assignee.startsWith('agent:') && !binding) || s.p.board.resolveAssignee(task.owner, assignee) !== assignee)
    {throw incompatible('a new assignment needs a verified delegation');}
  add(s, assignmentFact(assignee, task));
}

function bindCreatedCard(s: Step, binding: NewCard) {
  s.p.store.db
    .query('INSERT INTO outbox(key,channel,message,payload,pending) VALUES(?,?,?,?,0)')
    .run('board:' + s.p.source.forum + ':' + s.root + ':' + binding.channel, binding.channel, binding.message, binding.payload);
  s.p.newCards.delete(s.root);
}

function created(s: Step, e: EventOf<'task.created'>) {
  const { binding, owner, state } = createdBinding(s, e);
  add(s, { type: 'task.created', channel: binding?.channel ?? null, recordAfter: binding?.boundary, needs: refs(s, e.payload.needs) }, owner);
  if (e.payload.for) assignCreated(s, e.payload.for, binding);
  if (state === 'ready') add(s, { type: 'task.ready' });
  if (binding) bindCreatedCard(s, binding);
}

function projectedAssignment(s: Step, ticket: string, assignee: string | null) {
  const request = s.p.store.db.query<{ actor: string; digest: string; command: string; response: string }, [string, string, string]>(
    "SELECT actor,digest,command,response FROM board_managed_requests WHERE forum=? AND ticket=? AND event=? AND json_extract(command,'$.action')='assign'"
  ).get(s.p.source.forum, ticket, s.row.event_id);
  if (!request || request.actor !== s.actor) throw incompatible('the assignment has no verified owner request');
  const { fact, seq } = s.p.assignmentReceipt(request, s.root);
  if (fact.assignee !== assignee) throw incompatible('the assignment receipt differs from its delegation');
  if (add(s, fact) !== seq) throw incompatible('the assignment version differs from its history');
}

function assigned(s: Step, e: EventOf<'task.assigned'>) {
  const assignee = e.payload.for ? s.p.actor(e.payload.for) : null;
  if (s.projected) { projectedAssignment(s, s.projected.ticket, assignee); return; }
  const prior = local(s);
  if (assignee && s.p.board.resolveAssignee(prior.owner, assignee) !== assignee)
    {throw incompatible('assignee ownership cannot be verified');}
  if ((prior.assignmentScope || assignee?.startsWith('agent:')) && assignee !== prior.assignee)
    {throw incompatible('changing a scoped assignment requires its delegation record');}
  add(s, { type: e.type, assignee, scope: prior.assignmentScope });
}

function dependency(s: Step, e: EventOf<'task.needs_changed' | 'task.unblocked' | 'task.reopened'>) {
  const state = s.m.task?.state;
  const readyOrWaiting = state === 'ready' || state === 'waiting';
  if (e.type === 'task.needs_changed' && (readyOrWaiting || state === 'blocked'))
    {add(s, { type: e.type, needs: refs(s, e.payload.needs), state });}
  else if (e.type !== 'task.needs_changed' && readyOrWaiting) add(s, { type: e.type, state });
  else throw incompatible('unexpected native dependency state');
}

function taskEvent(s: Step, e: TaskEvent) {
  if (e.type === 'task.created') created(s, e);
  else if (e.type === 'task.assigned') assigned(s, e);
  else if (e.type === 'task.blocked') {
    add(s, {
      type: e.type,
      question: e.payload.reason,
      review: reviewed(s),
      kind: e.payload.kind ?? undefined,
      ownerHold: local(s).state !== 'claimed' ? true : undefined
    });
  } else if (e.type === 'task.completed') add(s, { type: e.type, result: e.payload.result ?? '', reviewedPatch: reviewed(s) });
  else dependency(s, e);
}

function transition(s: Step, e: Exclude<BoardEventView, MessageEvent | TaskEvent>) {
  e.type satisfies NativeTransition['type'] | 'thread.synced' | 'message.synced' | 'message.files_synced'
    | 'message.sync_failed' | 'message.linked' | 'channel.created' | 'actor.seen';
  const fact = nativeTransition(e.type, e.payload, s.map);
  if (!fact) throw incompatible('unsupported native event ' + s.row.event_type + ' at ' + s.row.idx);
  if (fact.type === 'task.claimed' && fact.epoch !== local(s).epoch + 1) throw incompatible('native claim epoch is discontinuous');
  add(s, fact);
}

/** Replays one public native event onto the legacy board after checking its evidence. */
export function projectEvent(p: ProjectionState, row: NativeRow, event: BoardEventView | undefined, payload: Record<string, unknown>) {
  const s = openStep(p, row, event, payload);
  checkStep(s);
  const { e } = s;
  if (isMessageEvent(e)) messageEvent(s, e);
  else if (isTaskEvent(e)) taskEvent(s, e);
  else transition(s, e);
  p.changedRoots.add(s.root);
  if (!s.publicReaction && !s.m.re && local(s).channel) p.changedCards.add(s.root);
  return { root: s.root, first: s.cursor.first, last: s.cursor.last };
}
