import { z } from 'zod';
import { isDeepStrictEqual } from 'node:util';
import { changedLabels, type Labels, type LabelEdits } from './board-labels.js';
import type { ReactionChange } from './board-reactions.js';
import type { Artifact } from './types.js';

const terminalStates = ['completed', 'failed', 'canceled'] as const;
export const taskStates = ['waiting', 'ready', 'claimed', 'blocked', ...terminalStates] as const;
export type TaskStatus = typeof taskStates[number];
export const taskEnded = (state: TaskStatus) => terminalStates.some(terminal => terminal === state);
export interface BoardAdmission { draining: boolean; revision: number; actor: string | null; changedAt: number | null }
export const taskScope = z.object({ task: z.string(), channel: z.string(), recordAfter: z.string() });
export type TaskScope = z.output<typeof taskScope>;
export interface Task {
  labels?: Labels; assignee?: string; assignmentRevision?: number; assignmentScope?: TaskScope; leaseScope?: TaskScope;
  id: string; cursor: number; text: string; owner: string; needs: string[]; state: TaskStatus;
  channel: string | null; recordAfter?: string; holder: string | null; epoch: number; until: number | null; result: string | null;
  holdRevision?: number; holdKind?: string; ownerHold?: boolean; needsRevision?: number; question?: string; reason?: string; review?: ReviewCandidate; reviewedPatch?: ReviewCandidate;
}
export const reviewCandidate = z.object({ entry: z.number(), hash: z.string(), revision: z.string(), base: z.string().optional() });
export type ReviewCandidate = z.output<typeof reviewCandidate>;
export const boardEntrySource = z.object({
  channel: z.string(), message: z.string(), replyTo: z.string().optional(),
  editedAt: z.number().optional(), attachmentIds: z.array(z.string()).optional()
});
export interface BoardEntry {
  text: string;
  after?: number;
  replyTo?: string;
  source?: z.output<typeof boardEntrySource>;
  files?: Artifact[];
  notices?: string[];
}
export const withdrawnReplyText = 'Reply withdrawn by its author.';
// Older observations recorded the complete Discord list on the source. It identifies a saved
// attachment by position only when every attachment was retained.
export function discordFileId(file: Artifact, index: number, files: readonly Artifact[], ids?: readonly string[]) {
  return file.discordId ?? (ids?.length === files.length ? ids[index] : undefined);
}
export interface DiscussionSnapshot { after: number; through: number; recordAfter: string }
export type BoardFact = (
  | { type: 'message.posted'; text: string }
  | (({ type:'message.replied'; revises?:never } | {type:'message.edited'; revises?:number}) & BoardEntry)
  | { type:'message.reacted'; entry:number; change:ReactionChange; via:'board'|'gateway'|'snapshot' }
  | { type: 'message.labeled'; entry: number; changes: LabelEdits }
  | ({ type: 'message.deleted' } & ({source: NonNullable<BoardEntry['source']>; revises?:never} | {revises:number; source?:never}))
  | { type: 'task.created'; needs: string[]; channel: string | null; recordAfter?: string }
  | { type: 'thread.linked'; channel: string; recordAfter?: string }
  | { type: 'thread.unlinked' }
  | { type: 'task.ready' | 'task.expired' | 'task.released' }
  | { type: 'task.claimed'; until: number; epoch: number; proof: string }
  | { type: 'task.assigned'; assignee: string | null; scope?: TaskScope }
  | { type: 'task.renewed'; until: number }
  | { type: 'task.blocked'; question: string; review?: ReviewCandidate; kind?: string; ownerHold?: true }
  | { type: 'task.unblocked'; state?: 'waiting' | 'ready' }
  | { type: 'task.needs_changed'; needs: string[]; state: 'waiting' | 'ready' | 'blocked' }
  | { type: 'task.failed' | 'task.canceled'; reason: string }
  | { type: 'task.reopened'; state: 'ready' | 'waiting' }
  | { type: 'task.completed'; result: string; reviewedPatch?: ReviewCandidate }) & { hostOnly?:true };
export function assignmentFact(
  assignee: string | null, post: { id: string; channel?: string | null; recordAfter?: string }, origin?: TaskScope
): Extract<BoardFact, { type: 'task.assigned' }> {
  let scope: TaskScope | undefined;
  if (assignee?.startsWith('agent:')) {
    scope = post.channel && post.recordAfter ? { task: post.id, channel: post.channel, recordAfter: post.recordAfter } : origin;
    if (!scope) throw new Error('Assign this agent from an adopted forum post');
  }
  return { type: 'task.assigned', assignee, scope };
}
type StoredFact = BoardFact & { nativePosition?: unknown; nativeEvent?: unknown; nativePartOf?: unknown; ordinal?: unknown; proof?: string };
/** A stored fact without the fields that only recovery and lease checks read. */
export function readHistoryFact(raw: string) {
  const { proof: _proof, nativePosition: _position, nativeEvent: _event, nativePartOf: _partOf, ordinal: _ordinal, ...fact }: StoredFact = JSON.parse(raw);
  return fact;
}
export function isBoardReply(fact: Pick<BoardFact, 'type'>): fact is { type: 'message.replied' | 'message.edited' } {
  return fact.type === 'message.replied' || fact.type === 'message.edited';
}
export type BoardHistoryFact<F extends BoardFact = BoardFact> = F extends BoardFact
  ? Omit<F, 'proof'> & { [K in Exclude<'text' | 'files' | 'source' | 'revises' | 'replyTo', keyof F>]?: never }
  : never;
export type BoardHistoryEntry = Omit<BoardEventRow, 'fact'> & BoardHistoryFact;
export type BoardCommand =
  | { action: 'create'; text: string; needs: string[]; channel?: string; recordAfter?: string; assignee?: string; labels?: Labels }
  | { action: 'assign'; id: string; assignee: string | null; expectedRevision?: number }
  | { action: 'link'; id: string; channel: string; recordAfter?: string }
  | { action: 'claim'; id: string; token: string; expectedEpoch?: number }
  | { action: 'unblock'; id: string; epoch: number; expectedRevision?: number }
  | { action: 'hold'; id: string; reason: string; kind?: string; expectedEpoch?: number; expectedState?: string; expectedRevision?: number }
  | { action: 'needs'; id: string; needs: string[]; expectedRevision?: number }
  | { action: 'cancel'; id: string; reason?: string; expectedEpoch?: number; expectedState?: string }
  | { action: 'reopen'; id: string; expectedEpoch?: number; expectedState?: string }
  | { action: 'renew' | 'release' | 'complete' | 'fail' | 'ask'; id: string; epoch: number; token: string; result?: string; review?: ReviewCandidate };
export type LeaseControl = Extract<BoardCommand, { token: string }>;
export function holdsTaskLease(task: Task, actor: string, at = Date.now()) {
  return task.state === 'claimed' && task.holder === actor && task.until !== null && task.until > at;
}
export function holdsLeaseAtEpoch(task: Task, actor: string, epoch: number, at = Date.now()) {
  return task.epoch === epoch && holdsTaskLease(task, actor, at);
}

export function assignmentGrant(task: Task, actor: string, at = Date.now()) {
  const held = holdsTaskLease(task, actor, at);
  const scope = held ? task.leaseScope : task.assignee === actor ? task.assignmentScope : undefined;
  return { held, scope };
}

export function checkClaim(task: Task, actor: string, expectedEpoch?: number) {
  if (task.assignee && task.assignee !== actor) throw new Error('This task is assigned to another actor');
  if (task.state !== 'ready') throw new Error('Task is ' + task.state);
  if (expectedEpoch !== undefined && expectedEpoch !== task.epoch) throw new Error('This claim button is out of date');
}

export function currentQuestion(task: Task, command: Extract<BoardCommand, { action: 'unblock' }>) {
  return task.state === 'blocked' && task.epoch === command.epoch &&
    (command.expectedRevision === undefined || command.expectedRevision === task.holdRevision);
}

export function checkReviewCandidate(task: Task, review?: ReviewCandidate) {
  if (task.review && !isDeepStrictEqual(task.review, review))
    {throw new Error('Complete the pending independent review with its original candidate.');}
}

export function taskResult(value?: string | null) {
  const result = value ?? '';
  if (result.length > 2000) throw new Error('Task result exceeds 2000 characters');
  return result;
}

export function checkCancelOrReopen(task: Task, actor: string, command: Extract<BoardCommand, { action: 'cancel' | 'reopen' }>) {
  if (actor !== task.owner) throw new Error('Only the task creator can ' + command.action + ' it');
  if ((command.expectedEpoch !== undefined && command.expectedEpoch !== task.epoch) ||
      (command.expectedState !== undefined && command.expectedState !== task.state))
    {throw new Error('This task control is out of date');}
  if (command.action === 'reopen' && task.state !== 'failed') throw new Error('Only a failed task can be reopened');
  if (task.state === 'completed' || task.state === 'canceled') throw new Error('Task is ' + task.state);
}
export const taskLeaseSeconds = 15 * 60;

export function checkAdmission(draining: boolean) {
  if (draining) throw new Error('Board is draining. New claims can start after an operator reopens it.');
}

export type AdmissionChange = { actor: string; draining: boolean; expected?: number };
export function nextAdmission(current: BoardAdmission, { actor, draining, expected }: AdmissionChange, now = Date.now): BoardAdmission {
  if (expected !== undefined && expected !== current.revision) throw new Error('Board admission changed. Refresh its status.');
  return current.draining === draining ? current : { draining, revision: current.revision + 1, actor, changedAt: now() };
}

export function taskText(text: string) {
  const trimmed = text.trim();
  if (!trimmed || text.length > 2000) throw new Error('Task text must be 1–2000 characters');
  return trimmed;
}

export function prerequisitesReady(prerequisites: readonly Task[], existing: readonly string[] = []) {
  if (prerequisites.some(task => task.state === 'canceled' && !existing.includes(task.id)))
    {throw new Error('A canceled task cannot be a new prerequisite');}
  return prerequisites.every(task => task.state === 'completed');
}
export type BoardEventRow = { seq: number; root: string; actor: string; at: number; fact: string };
export type Row = Omit<BoardEventRow, 'at'>;
export type View = Task & { proof: string | null };
export const leaseMs = taskLeaseSeconds * 1000;
type FactOf<T extends BoardFact['type']> = Extract<BoardFact, { type: T }>;
type FoldRow = Omit<Row, 'fact'>;
const kinds = <T extends BoardFact['type']>(...types: T[]) => {
  const set = new Set<string>(types);
  return (fact: BoardFact): fact is FactOf<T> => set.has(fact.type);
};

const discussionFact = kinds('task.created', 'thread.linked', 'thread.unlinked', 'message.replied', 'message.edited', 'message.reacted', 'message.deleted');
function foldDiscussion(task: View, row: FoldRow, fact: FactOf<'task.created' | 'thread.linked' | 'thread.unlinked' | 'message.replied' | 'message.edited' | 'message.reacted' | 'message.deleted'>): View {
  switch (fact.type) {
    case 'task.created': return { ...task, owner: row.actor, needs: fact.needs, channel: fact.channel, recordAfter: fact.recordAfter };
    case 'thread.linked': return { ...task, channel: fact.channel, recordAfter: fact.recordAfter };
    case 'thread.unlinked': return { ...task, channel: null, recordAfter: undefined, review: undefined };
    case 'message.replied':
    case 'message.edited':
    case 'message.reacted':
    case 'message.deleted': return task;
    default:
      fact satisfies never;
      throw new Error('Unknown task event');
  }
}

const leaseFact = kinds('message.labeled', 'task.assigned', 'task.claimed', 'task.renewed');
function foldLease(task: View, row: FoldRow, fact: FactOf<'message.labeled' | 'task.assigned' | 'task.claimed' | 'task.renewed'>): View {
  switch (fact.type) {
    case 'message.labeled': return fact.entry === task.cursor ? {...task,labels:changedLabels(task.labels ?? {},fact.changes)} : task;
    case 'task.assigned': return { ...task, assignee: fact.assignee ?? undefined, assignmentScope: fact.scope, assignmentRevision: row.seq };
    case 'task.claimed': return { ...task, leaseScope:task.assignmentScope, state: 'claimed', holder: row.actor, epoch: fact.epoch, until: fact.until, proof: fact.proof };
    case 'task.renewed': return { ...task, until: fact.until };
    default:
      fact satisfies never;
      throw new Error('Unknown task event');
  }
}

const holdFact = kinds('task.blocked', 'task.unblocked', 'task.needs_changed', 'task.reopened');
function foldHold(task: View, row: FoldRow, fact: FactOf<'task.blocked' | 'task.unblocked' | 'task.needs_changed' | 'task.reopened'>): View {
  switch (fact.type) {
    case 'task.blocked': return { ...task, state: 'blocked', question: fact.question, holdRevision:row.seq, holdKind:fact.kind, ownerHold:fact.ownerHold, review: fact.review ?? task.review, holder: null, until: null, proof: null, leaseScope: undefined };
    case 'task.unblocked': return { ...task, state: fact.state ?? 'ready', question: undefined, holdKind:undefined, ownerHold:undefined };
    case 'task.needs_changed': return { ...task, needs: fact.needs, needsRevision: row.seq, state: fact.state };
    case 'task.reopened': return { ...task, state: fact.state, reason: undefined };
    default:
      fact satisfies never;
      throw new Error('Unknown task event');
  }
}

function foldEnd(task: View, fact: FactOf<'task.failed' | 'task.canceled' | 'task.completed' | 'task.ready' | 'task.expired' | 'task.released'>): View {
  switch (fact.type) {
    case 'task.failed':
    case 'task.canceled': return { ...task, state: fact.type === 'task.failed' ? 'failed' : 'canceled', reason: fact.reason,
      question: undefined, review: undefined, holder: null, until: null, proof: null, leaseScope: undefined };
    case 'task.completed': return { ...task, state: 'completed', result: fact.result, reviewedPatch: fact.reviewedPatch,
      review: undefined, until: null, proof: null, leaseScope: undefined };
    case 'task.ready':
    case 'task.expired':
    case 'task.released': return { ...task, state: 'ready', holder: null, until: null, proof: null, leaseScope: undefined };
    default:
      fact satisfies never;
      throw new Error('Unknown task event');
  }
}

export function foldBoardTask(task: View | undefined, row: FoldRow, fact: BoardFact): View {
  if (fact.type === 'message.posted') {return {
    id: row.root, cursor: row.seq, text: fact.text, owner: row.actor, needs: [],
    channel: null, state: 'waiting', holder: null, epoch: 0, proof: null, until: null, result: null
  };}
  if (!task) throw new Error('Board task has no root event');
  if (discussionFact(fact)) return foldDiscussion(task, row, fact);
  if (leaseFact(fact)) return foldLease(task, row, fact);
  if (holdFact(fact)) return foldHold(task, row, fact);
  return foldEnd(task, fact);
}
export function visible(view: Task & { proof?: string | null }): Task {
  const { proof: _proof, ...task } = view;
  return task;
}

export function taskReason(value?: string, field: 'reason' | 'question' = 'reason'): string {
  const reason = value?.trim();
  if (!reason || reason.length > 2000) throw new Error(`Supply a ${field} of 1–2000 characters`);
  return reason;
}
