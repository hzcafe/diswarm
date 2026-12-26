import type { NativeRow } from './board-journal.js';
import { matchesFields } from './validation.js';
import { sha256Hex } from './digest.js';
import { verifiedReview, hasNativeWorkers, workerLauncher } from './board-supervised-claims.js';
import { recordedReply } from './board-managed-replies.js';
import { deterministicTask, type Mapping } from './board-task-stage.js';
import { isDeepStrictEqual } from 'node:util';
import type { BoardEventView, MessageView } from '@vercel/board';
import type { PublishedCopy } from './board-publication.js';
import type { BoardFact, Task } from './board.js';
import {
  incompatible, workerRequest,
  type ManagedHistory, type ProjectionState, type PublishedEntry, type ReplyReplay
} from './board-task-recovery-common.js';

export type EventOf<T extends BoardEventView['type']> = Extract<BoardEventView, { type: T }>;
type EditStep = NonNullable<ReturnType<ProjectionState['edits']['get']>>;
export type ManagedReply = NonNullable<ReturnType<typeof recordedReply>>;

/** One native journal row being replayed onto the legacy board. */
export type Step = {
  p: ProjectionState;
  row: NativeRow;
  e: BoardEventView;
  m: MessageView;
  payload: Record<string, unknown>;
  actor: string;
  at: number;
  id: string;
  root: string;
  map: Mapping;
  replyTicket: string | undefined;
  projected: ManagedHistory | undefined;
  ticket: string | undefined;
  managed: ManagedReply | undefined;
  copy: PublishedEntry | undefined;
  publication: PublishedCopy | undefined;
  edit: EditStep | undefined;
  publicReaction: boolean;
  origin: { channel: string; message: string };
  cursor: { first: number | null; last: number | null; ordinal: number };
};

function readableEvent(p: ProjectionState, row: NativeRow, e: BoardEventView | undefined) {
  const m = e?.message;
  if (!e || e.type !== row.event_type || Number(e.cursor) !== row.idx || !m || m.channel !== 'tasks/' + p.source.forum)
    {throw incompatible('an event cannot be read in the original task channel at ' + row.idx);}
  return { e, m };
}

function eventTime(e: BoardEventView, row: NativeRow) {
  const at = Date.parse(e.createdAt);
  if (!Number.isSafeInteger(at) || at !== row.created_at)
    {throw incompatible('event time disagrees with its journal');}
  return at;
}

function registerRoot(p: ProjectionState, row: NativeRow, e: BoardEventView, m: MessageView) {
  const id = m.re ?? m.id;
  if (e.type !== 'message.posted' || m.re) return id;
  if (p.mappings.has(id)) throw incompatible('duplicate native task root');
  p.mappings.set(id, {
    source: deterministicTask(p.source.forum, p.nativeOrigin, row.event_id),
    upstream: id,
    sourceEpoch: 0,
    upstreamEpoch: 0
  });
  return id;
}

function checkWorker(p: ProjectionState, actor: string, root: string, replyTicket: string | undefined) {
  if (!actor.startsWith('swarm:') || !replyTicket || !hasNativeWorkers(p.store.db)) return;
  if (!p.store.db.query('SELECT 1 FROM board_workers WHERE ticket=? AND id=?').get(replyTicket, actor.slice(6))) return;
  if (!workerLauncher({ db: p.store.db, forum: p.source.forum, ticket: replyTicket }, actor, p.board.get(root)))
    {throw incompatible('the supervised worker is outside its registered task post');}
}

const publicReactor = /^local:\d{1,20}\+[\w.-]{1,80}$/;
const isPublicReaction = (copy: PublishedEntry | undefined, e: BoardEventView, actor: string) =>
  !!copy && (e.type === 'reaction.added' || e.type === 'reaction.removed') && publicReactor.test(actor);

function managedReply(p: ProjectionState, row: NativeRow, ticket: string | undefined, { m, actor }: { m: MessageView; actor: string }) {
  const managed = ticket && m.re ? recordedReply(p.store.db, p.source.forum, ticket, row) : undefined;
  if (managed && managed.receipt.actor !== actor) throw incompatible('the managed evidence differs from its recorded author');
  return managed;
}

export function openStep(p: ProjectionState, row: NativeRow, event: BoardEventView | undefined, payload: Record<string, unknown>): Step {
  const { e, m } = readableEvent(p, row, event);
  const actor = e.actor ? p.actor(e.actor.id) : 'board';
  const at = eventTime(e, row);
  const id = registerRoot(p, row, e, m);
  const map = p.ref(id);
  const replyTicket = p.history?.replies ? p.history.ticket : undefined;
  checkWorker(p, actor, map.source, replyTicket);
  const copy = p.published(m.id);
  const projected = p.history && row.idx <= p.history.through ? p.history : undefined;
  const ticket = projected && replyTicket;
  return {
    p, row, e, m, payload, actor, at, id, root: map.source, map, replyTicket, projected, ticket, copy,
    publication: e.type === 'message.posted' ? p.publications.get(m.id) : undefined,
    edit: e.type === 'message.edited' ? p.edits.get(row.idx) : undefined,
    managed: managedReply(p, row, ticket, { m, actor }),
    publicReaction: isPublicReaction(copy, e, actor),
    origin: { channel: 'native:tasks/' + p.source.forum, message: 'native:' + m.id },
    cursor: { first: null, last: null, ordinal: 0 }
  };
}

export const local = (s: Step): Task => s.p.board.get(s.root);

export function add(s: Step, fact: BoardFact, author = s.actor) {
  const saved = s.m.re && !s.publicReaction && !s.managed ? { ...fact, hostOnly: true as const } : fact;
  const seq = s.p.restore(s.row, { partition: s.projected?.partition, root: s.root, actor: author, fact: saved, ordinal: s.cursor.ordinal++ });
  if (s.publicReaction && fact.type === 'message.reacted')
    {s.p.board.activity.reaction(local(s), fact.entry, seq, fact.change);}
  s.cursor.first ??= seq;
  s.cursor.last = seq;
  return seq;
}

export function reviewed(s: Step) {
  if (!s.replyTicket || !s.actor.startsWith('swarm:')) return undefined;
  const request = s.p.store.db
    .query<
      { command: string },
      [string, string, string, string]
    >('SELECT command FROM board_managed_requests WHERE forum=? AND ticket=? AND actor=? AND event=?')
    .get(s.p.source.forum, s.replyTicket, s.actor, s.row.event_id);
  const review = request && workerRequest.parse(JSON.parse(request.command)).review;
  if (!review) return undefined;
  return verifiedReview({ db: s.p.store.db, forum: s.p.source.forum, ticket: s.replyTicket }, s.actor, local(s), review);
}

export const replyReplay = (s: Step): ReplyReplay => ({
  store: s.p.store, board: s.p.board, copies: s.p.copies, task: local(s), actor: s.actor, row: s.row, message: s.m,
  add: (fact) => add(s, fact)
});

export const refs = (s: Step, values: string[]) => values.map((v) => s.p.ref(v).source);

export function target(s: Step) {
  const t = s.p.messages.get(s.m.id);
  if (t?.task !== s.root) throw incompatible('a target message is missing');
  return t.entry;
}

const audienceFor = (s: Step) => !s.managed && !s.publication && !s.edit && s.m.re ? local(s) : undefined;
const sameDelivery = (s: Step, audience: Task, copy: PublishedEntry) =>
  matchesFields(audience, { channel: copy.post, recordAfter: copy.boundary }) &&
  matchesFields(copy, { task: s.root, adoption: s.p.board.snapshotDiscussion(audience).after, textSha256: sha256Hex(s.m.text) });

// Linked replies need the exact audience and the confirmed external message.
function checkAudience(s: Step) {
  const audience = audienceFor(s);
  if (!audience || (!audience.channel && !audience.assignmentScope)) return;
  const { copy, m } = s;
  if (!copy || !s.publicReaction || !sameDelivery(s, audience, copy) || m.deleted || !m.noSync)
    {throw incompatible('forum-bound message recovery requires the original delivery audience');}
  s.p.board.checkDiscussionEntry(audience, copy.entry);
}

function checkReview(s: Step) {
  const { e } = s;
  if (!e.type.startsWith('task.') || e.type === 'task.created' || !local(s).review) return;
  if (!s.ticket || (e.type === 'task.completed' && !isDeepStrictEqual(reviewed(s), local(s).review)))
    {throw incompatible('pending review requires a matching independent review receipt');}
}

function checkEvidence({ m, publicReaction }: Step) {
  if (m.links.length || m.schedule || (!publicReaction && m.blocks.length) || m.origin || m.from)
    {throw incompatible('message evidence needs its original schema, schedule or external copy');}
}

export function checkStep(s: Step) {
  checkAudience(s);
  checkReview(s);
  checkEvidence(s);
}
