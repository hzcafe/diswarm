import { sha256Json } from './digest.js';
import type { Store } from './store.js';
import { BoardReactions } from './board-reactions.js';
import { createBoardSchema } from './board-schema.js';
import { recoveredRecord, type RecoveredRecord } from './board-recovered-records.js';
import { TaskViews } from './board-task-views.js';
import * as history from './board-history.js';
import { storeProjection } from './board-projection.js';
import {
  checkAdmission, foldBoardTask,
  type BoardAdmission, type BoardFact, type BoardHistoryEntry, type DiscussionSnapshot, type Row, type Task, type View
} from './board-model.js';

/** Who sent a request and the ID that makes retrying it safe. */
export type RequestKey = { actor: string; request: string };
export type RequestInput = RequestKey & { input: unknown; legacyInput?: unknown };
export type HistoryOptions = { currentDiscussion?: boolean; partition?: string; before?: number; task?: Task };
export type RestoredFact = { actor: string; at: number; fact: BoardFact };

/** A forum's task event log, its projections and its idempotent request receipts. */
export class TaskLog extends TaskViews {
  readonly reactions: BoardReactions;
  protected readonly now: () => number;
  protected readonly history: history.HistoryBase;
  constructor(protected readonly store: Store, forum: string, { now = Date.now }: { now?: () => number } = {}) {
    super(store.db, forum);
    this.now = now;
    createBoardSchema(store.db);
    this.reactions = new BoardReactions(store, forum);
    this.history = { db: store.db, forum, get: id => this.get(id) };
    const counts = store.db
      .query<{ roots: number; views: number }, [string, string]>(
        `SELECT
      (SELECT COUNT(DISTINCT root) FROM board_events WHERE forum=?) AS roots,
      (SELECT COUNT(*) FROM board_tasks WHERE forum=?) AS views`
      )
      .get(forum, forum);
    if (counts && counts.roots !== counts.views) this.rebuild();
  }
  protected view(id: string): View {
    return JSON.parse(this.stored(id));
  }
  recoveredRecord(kind: RecoveredRecord['kind'], origin: string, id: string) {
    return recoveredRecord(this.store.db, this.forum, { kind, origin, id });
  }
  lastSequence(root?: string): number {
    if (root !== undefined)
      {return this.store.db
        .query<{ seq: number }, [string, string]>('SELECT COALESCE(MAX(seq),0) AS seq FROM board_events WHERE forum=? AND root=?')
        .get(this.forum, root)?.seq ?? 0;}
    return this.store.db
      .query<{ seq: number }, [string]>('SELECT COALESCE(MAX(seq),0) AS seq FROM board_events WHERE forum=?')
      .get(this.forum)?.seq ?? 0;
  }
  changedRoots(after: number): string[] {
    return this.store.db
      .query<{ root: string }, [string, number]>('SELECT DISTINCT root FROM board_events WHERE forum=? AND seq>?')
      .all(this.forum, after)
      .map((row) => row.root);
  }
  newlyReadyOwners(after: number): string[] {
    return this.store.db
      .query<{ owner: string }, [string, number]>(
        `SELECT DISTINCT COALESCE(json_extract(t.view,'$.assignee'),json_extract(t.view,'$.owner')) AS owner
      FROM board_events e JOIN board_tasks t ON t.forum=e.forum AND t.id=e.root
      WHERE e.forum=? AND e.seq>? AND json_extract(t.view,'$.state')='ready'
      AND json_extract(e.fact,'$.type') IN ('task.ready','task.released','task.expired','task.unblocked','task.reopened','task.needs_changed','task.assigned','message.labeled')
      AND (json_extract(e.fact,'$.type')!='message.labeled' OR json_extract(e.fact,'$.entry')=json_extract(t.view,'$.cursor'))`
      )
      .all(this.forum, after)
      .map((row) => row.owner);
  }
  snapshotDiscussion(task: Task, partition = this.forum): DiscussionSnapshot {
    return history.snapshotDiscussion(this.history, task, partition);
  }
  discussionLines(id: string, channel: string, snapshot: DiscussionSnapshot,
    { partition = this.forum, guidance }: { partition?: string; guidance?: ReadonlyMap<number, string> } = {}): Generator<string> {
    return history.discussionLines(this.history, { id, channel, snapshot, partition, guidance });
  }
  source(channel: string, message: string, partition = this.forum) {
    return history.sourceEntry(this.history, channel, message, partition);
  }
  discussionBoundary(task: Task, partition = this.forum) {
    return history.discussionBoundary(this.history, task, partition);
  }
  checkDiscussionEntry(task: Task, entry: number | undefined) {
    return history.checkDiscussionEntry(this.history, task, entry);
  }
  events(after: number, id?: string, { currentDiscussion = false, partition, before, task }: HistoryOptions = {}): BoardHistoryEntry[] {
    if (!Number.isSafeInteger(after) || after < 0) throw new Error('Invalid history cursor');
    if (before !== undefined && (!Number.isSafeInteger(before) || before <= 0))
      {throw new Error('Invalid history cursor');}
    const slice: history.HistorySlice = before === undefined ? ['after', after] : ['before', after, before];
    return history.readHistory(this.history, slice, id, { currentDiscussion, partition, task });
  }
  historyEntry(id: string, seq: number, scope?: history.HistoryScope) {
    return history.readHistory(this.history, ['entry', seq], id, scope)[0];
  }
  checkEvidence(id: string, seq: number, hash: string, scope: { scoped: boolean; partition?: string; task?: Task }) {
    history.checkEvidence(this.history, { id, seq, hash, ...scope });
  }
  private project(row: Row, previous?: View): View {
    const fact: BoardFact = JSON.parse(row.fact);
    const view = foldBoardTask(previous, row, fact);
    if (fact.type === 'message.reacted') this.reactions.project(row.root, fact.entry, fact.change, row.seq);
    storeProjection(this.store.db, this.forum, { row, fact, view });
    return view;
  }
  private rebuild(): void {
    this.store.db
      .transaction(() => {
        for (const table of ['board_tasks', 'board_needs', 'board_reactions', 'board_labels'])
          {this.store.db.query('DELETE FROM ' + table + ' WHERE forum=?').run(this.forum);}
        const views = new Map<string, View>();
        for (const row of this.store.db
          .query<Row, [string]>('SELECT seq,root,actor,fact FROM board_events WHERE forum=? ORDER BY seq')
          .all(this.forum)) {
          views.set(row.root, this.project(row, views.get(row.root)));
        }
      })
      .immediate();
  }
  // Called only by offline recovery on a disposable registry inside the import transaction.
  restoreFact(id: string, { actor, at, fact }: RestoredFact, promoted?: Row): number {
    if (!this.store.db.inTransaction) throw new Error('Task recovery requires a transaction');
    if (
      fact.type === 'message.posted' &&
      this.store.db.query('SELECT 1 FROM board_tasks WHERE forum=? AND id=?').get(this.forum, id)
    )
      {throw new Error('Recovered task ID already exists');}
    const previous = fact.type === 'message.posted' ? undefined : this.view(id);
    const row = promoted ?? this.insert(id, actor, fact, at);
    this.project(row, previous);
    return row.seq;
  }
  private hostOnlyTarget(id: string, fact: BoardFact) {
    return (fact.type === 'message.reacted' || fact.type === 'message.labeled') && !fact.hostOnly &&
      !!this.store.db
        .query("SELECT 1 FROM board_events WHERE seq=? AND forum=? AND root=? AND json_extract(fact,'$.hostOnly')=1")
        .get(fact.entry, this.forum, id);
  }
  protected insert(id: string, actor: string, fact: BoardFact, at = this.now()): Row {
    const data = JSON.stringify(this.hostOnlyTarget(id, fact) ? { ...fact, hostOnly: true } : fact);
    const row = this.store.db
      .query('INSERT INTO board_events(forum,root,actor,at,fact) VALUES (?,?,?,?,?)')
      .run(this.forum, id, actor, at, data);
    return { seq: Number(row.lastInsertRowid), root: id, actor, fact: data };
  }
  protected append(id: string, actor: string, fact: BoardFact, previous?: View): View {
    return this.project(this.insert(id, actor, fact), previous);
  }
  nextDeadline(): number | null {
    return this.store.db
      .query<{ deadline: number | null }, [string]>("SELECT MIN(json_extract(view,'$.until')) AS deadline FROM board_tasks WHERE forum=?")
      .get(this.forum)?.deadline ?? null;
  }
  admission(): BoardAdmission {
    const value = this.store.getMeta('board-admission:' + this.forum);
    return value ? JSON.parse(value) : { draining: false, revision: 0, actor: null, changedAt: null };
  }
  checkAdmission() {
    checkAdmission(this.admission().draining);
  }
  /** The saved JSON response to a request, or undefined when the request is new. */
  savedResponse({ actor, request }: RequestKey, input: unknown, legacyInput?: unknown): string | undefined {
    if (!request || request.length > 200) throw new Error('A request ID is required');
    const prior = this.store.db
      .query<{ digest: string; response: string }, [string, string, string]>('SELECT digest,response FROM board_requests WHERE forum=? AND actor=? AND request=?')
      .get(this.forum, actor, request);
    if (!prior) return undefined;
    if (prior.digest !== sha256Json(input) && (legacyInput === undefined || prior.digest !== sha256Json(legacyInput)))
      {throw new Error('Request ID already used for another action');}
    return prior.response;
  }
  write<T>(key: RequestInput, apply: () => T): T {
    return this.store.db
      .transaction(() => {
        const prior = this.savedResponse(key, key.input, key.legacyInput);
        if (prior !== undefined) {
          const saved: T = JSON.parse(prior);
          return saved;
        }
        const result = apply();
        if (result === undefined) return result;
        this.store.db
          .query('INSERT INTO board_requests VALUES (?,?,?,?,?)')
          .run(this.forum, key.actor, key.request, sha256Json(key.input), JSON.stringify(result));
        return result;
      })
      .immediate();
  }
  withdrawn(task: string, original: number, partition = this.forum) {
    return history.withdrawn(this.history, task, original, partition);
  }
  messageTarget(task: Task, seq = task.cursor) {
    return history.messageTarget(this.history, task, seq);
  }
}
