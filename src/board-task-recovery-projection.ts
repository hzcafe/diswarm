import type { NativeRow } from './board-journal.js';
import { z } from 'zod';
import { matchesFields } from './validation.js';
import { hasTable } from './sqlite-columns.js';
import { sha256Hex } from './digest.js';
import { deterministicTask, matchesTaskContent, sourceLeaseEpoch, type Mapping, type Source } from './board-task-stage.js';
import { promoteHistory } from './board-managed-history.js';
import type { Database } from 'bun:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type { BoardEventView, MessageView } from '@vercel/board';
import { RecoveredDiscussion } from './board-recovered-files.js';
import type { Discussion } from './board-task-discussion.js';
import type { PublishedCopy } from './board-publication.js';
import { publicationEditSteps } from './board-publication-recovery.js';
import { TaskBoard, taskEnded, type BoardEventRow, type Task } from './board.js';
import type { Store } from './store.js';
import { actorDecoder } from './board-task-recovery-actors.js';
import { gatewayRemoval } from './board-task-recovery-removal.js';
import { projectEvent } from './board-task-recovery-events.js';
import {
  assignmentRecord, incompatible, scopeMismatch,
  type AssignmentCheck, type AssignmentReceipt, type ManagedHistory, type MessageEntry, type NewCard,
  type Projected, type ProjectionState, type PublishedEntry, type RestoreStep
} from './board-task-recovery-common.js';

const cardId = z.string().regex(/^\d{1,20}$/);
const creationCard = z.object({
  id: z.string(), channel: cardId, boundary: cardId, message: cardId,
  owner: z.string().regex(/^discord:\d{1,20}$/), event: z.string().min(1),
  command: z.string(), request: z.string(), payload: z.string()
});
const creationEvidence = z.tuple([
  z.object({ key: z.string(), channel: z.string(), recordAfter: z.string() }),
  z.object({ boardTask: z.object({ id: z.string(), forum: z.string() }) })
]);
type Grant = ManagedHistory['grants'][number];

const invalidCard = () => incompatible('a new native task has no confirmed Discord card binding');

function confirmedCard(row: unknown, { forum, nativeOrigin }: { forum: string; nativeOrigin: string }): NewCard {
  const decoded = creationCard.safeParse(row);
  if (!decoded.success) throw invalidCard();
  const { command, request, ...card } = decoded.data;
  const evidence = creationEvidence.safeParse([JSON.parse(command), JSON.parse(card.payload)]);
  if (!evidence.success || request !== card.boundary || BigInt(card.message) <= BigInt(card.boundary) ||
      deterministicTask(forum, nativeOrigin, card.event) !== card.id ||
      !matchesFields(evidence.data[0], { channel: card.channel, recordAfter: card.boundary, key: card.event }) ||
      !matchesFields(evidence.data[1].boardTask, { id: card.id, forum })) throw invalidCard();
  return card;
}

function confirmedCards(store: Store, forum: string, nativeOrigin: string, history: ManagedHistory | undefined) {
  const cards = new Map<string, NewCard>();
  if (!history || !hasTable(store.db, 'board_managed_cards')) return cards;
  const rows = store.db.query(`SELECT c.*,r.actor AS owner,r.event,r.command,r.request FROM board_managed_cards c
    LEFT JOIN board_managed_requests r ON r.forum=c.forum AND r.ticket=c.ticket AND json_extract(r.command,'$.id')=c.id AND json_extract(r.command,'$.action')='create'
    WHERE c.forum=? AND c.ticket=?`).iterate(forum, history.ticket);
  for (const row of rows) {
    const card = confirmedCard(row, { forum, nativeOrigin });
    cards.set(card.id, card);
  }
  return cards;
}

type Command = z.output<typeof assignmentRecord>[0];
type Response = z.output<typeof assignmentRecord>[1];
const receiptMatches = (command: Command, response: Response, prior: Task, fact: AssignmentCheck['fact']) =>
  command.id === prior.id &&
  (command.expectedRevision === undefined || command.expectedRevision === (prior.assignmentRevision ?? 0)) &&
  response.id === prior.id && (response.assignee ?? null) === fact.assignee &&
  isDeepStrictEqual(response.assignmentScope, fact.scope);

const grantMatches = (receipt: Grant, row: BoardEventRow, { prior, fact, seq }: AssignmentCheck) =>
  matchesFields(row, { root: prior.id, actor: prior.owner }) &&
  receipt.event === 'discord-scope:' + seq &&
  !!fact.scope && !!prior.assignee && prior.assignee === fact.assignee &&
  !taskEnded(prior.state) &&
  !isDeepStrictEqual(prior.assignmentScope, fact.scope) &&
  isDeepStrictEqual(JSON.parse(row.fact), fact);

export type ProjectionOptions = {
  store: Store;
  source: Source;
  nativeOrigin: string;
  journal: Database;
  mappings: Mapping[];
  discussion: Discussion | undefined;
  publications: Map<string, PublishedCopy>;
  history: ManagedHistory | undefined;
};

export class ReverseProjection implements ProjectionState {
  readonly newCards: Map<string, NewCard>;
  readonly board: TaskBoard;
  readonly mappings = new Map<string, Mapping>();
  readonly messages = new Map<string, MessageEntry | PublishedEntry>();
  readonly changedRoots = new Set<string>();
  readonly changedCards = new Set<string>();
  readonly copies: RecoveredDiscussion;
  readonly edits: ReturnType<typeof publicationEditSteps>;
  readonly actor: (native: string) => string;
  readonly store: Store;
  readonly source: Source;
  readonly nativeOrigin: string;
  readonly journal: Database;
  readonly publications: Map<string, PublishedCopy>;
  readonly history: ManagedHistory | undefined;
  constructor({ store, source, nativeOrigin, journal, mappings, discussion, publications, history }: ProjectionOptions) {
    this.store = store; this.source = source; this.nativeOrigin = nativeOrigin; this.journal = journal;
    this.publications = publications; this.history = history;
    this.newCards = confirmedCards(store, source.forum, nativeOrigin, history);
    this.board = new TaskBoard(store, source.forum, () => {}, { now: Date.now, ownsAgent: (owner, id) => source.agents.get('agent:' + id) === 'discord:' + owner }
    );
    this.edits = publicationEditSteps(publications);
    this.actor = actorDecoder(source, store, history?.ticket);
    this.copies = new RecoveredDiscussion(store.db, source.forum, nativeOrigin);
    for (const m of mappings) {
      this.mappings.set(m.upstream, m);
      this.messages.set(m.upstream, { task: m.source, entry: this.board.get(m.source).cursor });
    }
    for (const copy of discussion?.copies ?? []) this.messages.set(copy.native, copy);
    store.db
      .exec(`CREATE TABLE IF NOT EXISTS board_native_task_receipts(forum TEXT NOT NULL,authority TEXT NOT NULL,cursor INTEGER NOT NULL,
      event_id TEXT NOT NULL,kind TEXT NOT NULL,root TEXT,first_seq INTEGER,last_seq INTEGER,native_at INTEGER NOT NULL,cause TEXT,payload TEXT NOT NULL,
      PRIMARY KEY(forum,authority,cursor), UNIQUE(forum,authority,event_id));
      CREATE TABLE IF NOT EXISTS board_native_task_ids(forum TEXT NOT NULL,authority TEXT NOT NULL,native TEXT NOT NULL,local TEXT NOT NULL,
      source_epoch INTEGER NOT NULL,native_epoch INTEGER NOT NULL, PRIMARY KEY(forum,authority,native));`);
  }
  ref(id: string) {
    const m = this.mappings.get(id);
    if (!m) throw incompatible('a referenced native task is missing');
    return m;
  }
  published(id: string) {
    const entry = this.messages.get(id);
    return entry?.post === undefined ? undefined : entry;
  }
  assignmentReceipt(receipt: AssignmentReceipt, taskId?: string): AssignmentCheck {
    const invalid = (reason: string) => incompatible(taskId === undefined ? scopeMismatch : reason);
    const decoded = assignmentRecord.safeParse([JSON.parse(receipt.command), JSON.parse(receipt.response)]);
    if (!decoded.success) throw invalid('the assignment receipt differs from its delegation');
    const [command, response] = decoded.data;
    const prior = this.board.get(taskId ?? command.id);
    if (receipt.actor !== prior.owner || sha256Hex(receipt.command) !== receipt.digest)
      {throw invalid('the assignment has no verified owner request');}
    const fact = this.board.assignment(prior, command.assignee);
    if (!receiptMatches(command, response, prior, fact)) throw invalid('the assignment receipt differs from its delegation');
    return { prior, fact, seq: response.assignmentRevision };
  }
  restore(row: NativeRow, { partition, root, actor, fact, ordinal = 0 }: RestoreStep) {
    const kept = partition
      ? promoteHistory(this.store.db, { partition, forum: this.source.forum }, { root, actor, row, fact, ordinal })
      : undefined;
    return this.board.restoreFact(root, { actor, at: row.created_at, fact }, kept);
  }
  apply(row: NativeRow, e: BoardEventView | undefined) {
    const payload: Record<string, unknown> = JSON.parse(row.payload);
    const skipped: Projected = { root: null, first: null, last: null };
    const { root, first, last } = gatewayRemoval(this, row, e) ?? (row.event_type === 'actor.seen'
      ? skipped
      : projectEvent(this, row, e, payload));
    if (row.event_type === 'task.claimed') delete payload.token;
    this.store.db.query('INSERT INTO board_native_task_receipts VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(
      this.source.forum, this.nativeOrigin, row.idx, row.event_id, row.event_type, root, first, last,
      row.created_at, row.cause, JSON.stringify(payload)
    );
  }
  private sameReadBack(m: MessageView, t: NonNullable<MessageView['task']>, task: Task, map: Mapping) {
    return matchesTaskContent(m, task) &&
      this.actor(t.owner) === task.owner &&
      task.epoch === sourceLeaseEpoch(map, t.epoch) &&
      (t.for ? this.actor(t.for) : null) === (task.assignee ?? null) &&
      isDeepStrictEqual(task.needs.toSorted(), t.needs.map((n) => this.ref(n).source).toSorted()) &&
      (t.result ?? (t.state === 'completed' ? '' : null)) === task.result;
  }
  verify(m: MessageView) {
    const map = this.ref(m.id);
    const task = this.board.get(map.source);
    const t = m.task;
    if (!t || m.deleted || m.channel !== 'tasks/' + this.source.forum || m.re || !m.noSync)
      {throw incompatible('a native root is missing or has an unsupported audience');}
    if (t.claim || task.state === 'claimed') throw incompatible('drain active native claims before recovery');
    if (!this.sameReadBack(m, t, task, map))
      {throw incompatible('cold native read-back differs from recovered task ' + task.id);}
  }
  private restoreGrant(history: ManagedHistory, receipt: Grant) {
    const check = this.assignmentReceipt(receipt);
    const { prior, fact, seq } = check;
    const row = this.store.db
      .query<BoardEventRow, [string, number]>('SELECT seq,root,actor,at,fact FROM board_events WHERE forum=? AND seq=?')
      .get(history.partition, seq);
    if (!row || !grantMatches(receipt, row, check)) throw incompatible(scopeMismatch);
    this.store.db
      .query('UPDATE board_events SET forum=? WHERE forum=? AND seq=?')
      .run(this.source.forum, history.partition, seq);
    this.board.restoreFact(prior.id, { actor: prior.owner, at: row.at, fact }, row);
    this.changedRoots.add(prior.id);
    if (prior.channel) this.changedCards.add(prior.id);
  }
  restoreGrantsAt(position: number) {
    const history = this.history;
    if (!history) return;
    const next = () => history.grants.at(-1)?.boundary === position ? history.grants.pop() : undefined;
    for (let receipt = next(); receipt; receipt = next()) this.restoreGrant(history, receipt);
  }
  finish() {
    if (this.history?.grants.length) throw incompatible('a Discord assignment scope has no journal boundary');
    if (this.newCards.size) throw incompatible('a confirmed Discord creation is absent from the native journal');
    if (this.history && this.store.db.query('SELECT 1 FROM board_events WHERE forum=? LIMIT 1').get(this.history.partition))
      {throw incompatible('a projected native history position was not recovered');}
    if (this.publications.size || this.edits.size)
      {throw incompatible('a confirmed native publication is missing from this writer');}
    for (const map of this.mappings.values())
      {this.store.db
        .query('INSERT INTO board_native_task_ids VALUES(?,?,?,?,?,?)')
        .run(this.source.forum, this.nativeOrigin, map.upstream, map.source, map.sourceEpoch, map.upstreamEpoch);}
  }
}
