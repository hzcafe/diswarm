import { checkReplyTip } from './board-reply-tip.js';
import { isDeepStrictEqual } from 'node:util';
import { BoardActivity } from './board-activity.js';
import { createHash, randomUUID } from 'node:crypto';
import type { Store } from './store.js';
import { checkExpectedLabels, changedLabels, planLabels, type Labels, type LabelEdits, type TaskFilter } from './board-labels.js';
import { BoardReactions, type ReactionChange } from './board-reactions.js';
import { reactionName } from './board-emoji.js';
import type { Artifact } from './types.js';

export const taskStates = ['waiting', 'ready', 'claimed', 'blocked', 'completed', 'failed', 'canceled'] as const;
export type TaskStatus = typeof taskStates[number];
export interface BoardAdmission { draining: boolean; revision: number; actor: string | null; changedAt: number | null }
export interface TaskScope { task: string; channel: string; recordAfter: string }
export interface Task {
  labels?: Labels; assignee?: string; assignmentRevision?: number; assignmentScope?: TaskScope; leaseScope?: TaskScope;
  id: string; cursor: number; text: string; owner: string; needs: string[]; state: TaskStatus;
  channel: string | null; recordAfter?: string; holder: string | null; epoch: number; until: number | null; result: string | null;
  holdRevision?: number; holdKind?: string; ownerHold?: boolean; needsRevision?: number; question?: string; reason?: string; review?: ReviewCandidate; reviewedPatch?: ReviewCandidate;
}
export interface ReviewCandidate { entry: number; hash: string; revision: string; base?: string }
export interface BoardEntry {
  text: string;
  after?: number;
  replyTo?: string;
  source?: { channel: string; message: string; replyTo?: string; editedAt?: number; attachmentIds?: string[] };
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
type Row = { seq: number; root: string; actor: string; fact: string };
type View = Task & { proof: string | null };
const leaseMs = 15 * 60_000;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

export function foldBoardTask(task: View | undefined, row: Row, fact: BoardFact): View {
  if (fact.type === 'message.posted') return {
    id: row.root, cursor: row.seq, text: fact.text, owner: row.actor, needs: [],
    channel: null, state: 'waiting', holder: null, epoch: 0, proof: null, until: null, result: null
  };
  if (!task) throw new Error('Board task has no root event');
  switch (fact.type) {
    case 'task.created': return { ...task, owner: row.actor, needs: fact.needs, channel: fact.channel, recordAfter: fact.recordAfter };
    case 'thread.linked': return { ...task, channel: fact.channel, recordAfter: fact.recordAfter };
    case 'thread.unlinked': return { ...task, channel: null, recordAfter: undefined, review: undefined };
    case 'message.labeled': return fact.entry === task.cursor ? {...task,labels:changedLabels(task.labels ?? {},fact.changes)} : task;
    case 'message.replied':
    case 'message.edited':
    case 'message.reacted':
    case 'message.deleted': return task;
    case 'task.assigned': return { ...task, assignee: fact.assignee ?? undefined, assignmentScope: fact.scope, assignmentRevision: row.seq };
    case 'task.claimed': return { ...task, leaseScope:task.assignmentScope, state: 'claimed', holder: row.actor, epoch: fact.epoch, until: fact.until, proof: fact.proof };
    case 'task.renewed': return { ...task, until: fact.until };
    case 'task.blocked': return { ...task, state: 'blocked', question: fact.question, holdRevision:row.seq, holdKind:fact.kind, ownerHold:fact.ownerHold, review: fact.review ?? task.review, holder: null, until: null, proof: null, leaseScope: undefined };
    case 'task.unblocked': return { ...task, state: fact.state ?? 'ready', question: undefined, holdKind:undefined, ownerHold:undefined };
    case 'task.needs_changed': return { ...task, needs: fact.needs, needsRevision: row.seq, state: fact.state };
    case 'task.failed':
    case 'task.canceled': return { ...task, state: fact.type === 'task.failed' ? 'failed' : 'canceled', reason: fact.reason,
      question: undefined, review: undefined, holder: null, until: null, proof: null, leaseScope: undefined };
    case 'task.reopened': return { ...task, state: fact.state, reason: undefined };
    case 'task.completed': return { ...task, state: 'completed', result: fact.result, reviewedPatch: fact.reviewedPatch,
      review: undefined, until: null, proof: null, leaseScope: undefined };
    case 'task.ready':
    case 'task.expired':
    case 'task.released': return { ...task, state: 'ready', holder: null, until: null, proof: null, leaseScope: undefined };
    default: throw new Error('Unknown task event');
  }
}
function visible({ proof, ...task }: View): Task { return task; }

export class TaskBoard {
  readonly reactions: BoardReactions;
  readonly activity: BoardActivity;
  constructor(
    private store: Store,
    readonly forum: string,
    private publish: (task: Task, detachedPost?: string) => void,
    private now = Date.now,
    private ownsAgent: (owner: string, id: string) => boolean = () => false
  ) {
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS board_events (seq INTEGER PRIMARY KEY, forum TEXT NOT NULL, root TEXT NOT NULL,
        actor TEXT NOT NULL, at INTEGER NOT NULL, fact TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS board_history ON board_events(forum,root,seq);
      CREATE INDEX IF NOT EXISTS board_discussion_adoptions ON board_events(forum,root,seq)
        WHERE json_extract(fact,'$.type') IN ('thread.linked','thread.unlinked','task.created');
      CREATE INDEX IF NOT EXISTS board_reply_edits ON board_events(forum,root,json_extract(fact,'$.revises'),seq)
        WHERE json_extract(fact,'$.revises') IS NOT NULL;
      CREATE INDEX IF NOT EXISTS board_tail ON board_events(forum,seq);
      CREATE INDEX IF NOT EXISTS board_source ON board_events(forum,json_extract(fact,'$.source.channel'),json_extract(fact,'$.source.message'),seq);
      CREATE TABLE IF NOT EXISTS board_tasks (forum TEXT NOT NULL, id TEXT NOT NULL, view TEXT NOT NULL, PRIMARY KEY(forum,id));
      CREATE UNIQUE INDEX IF NOT EXISTS board_thread ON board_tasks(forum,json_extract(view,'$.channel'));
      CREATE INDEX IF NOT EXISTS board_deadline ON board_tasks(forum,json_extract(view,'$.until'));
      CREATE INDEX IF NOT EXISTS board_order ON board_tasks(forum,json_extract(view,'$.cursor'));
      CREATE INDEX IF NOT EXISTS board_ready_owner ON board_tasks(forum,json_extract(view,'$.owner'),json_extract(view,'$.cursor'))
        WHERE json_extract(view,'$.state')='ready';
      CREATE INDEX IF NOT EXISTS board_ready_assignee ON board_tasks(forum,json_extract(view,'$.assignee'),json_extract(view,'$.cursor'))
        WHERE json_extract(view,'$.state')='ready';
      CREATE TABLE IF NOT EXISTS board_needs (forum TEXT NOT NULL, prerequisite TEXT NOT NULL, dependent TEXT NOT NULL,
        PRIMARY KEY(forum,prerequisite,dependent));
      CREATE INDEX IF NOT EXISTS board_prerequisites ON board_needs(forum,dependent,prerequisite);
      CREATE TABLE IF NOT EXISTS board_labels(forum TEXT NOT NULL,root TEXT NOT NULL,entry INTEGER NOT NULL,key TEXT NOT NULL,value TEXT NOT NULL,
        PRIMARY KEY(forum,root,entry,key));
      CREATE INDEX IF NOT EXISTS board_label_value ON board_labels(forum,key,value,root,entry);
      CREATE TABLE IF NOT EXISTS board_requests (forum TEXT NOT NULL, actor TEXT NOT NULL, request TEXT NOT NULL, digest TEXT NOT NULL,
        response TEXT NOT NULL, PRIMARY KEY(forum,actor,request));`);
    this.reactions = new BoardReactions(store, forum);
    this.activity = new BoardActivity(store, this, ownsAgent, now);
    const counts = store.db
      .query<{ roots: number; views: number }, [string, string]>(
        `SELECT
      (SELECT COUNT(DISTINCT root) FROM board_events WHERE forum=?) AS roots,
      (SELECT COUNT(*) FROM board_tasks WHERE forum=?) AS views`
      )
      .get(forum, forum)!;
    if (counts.roots !== counts.views) this.rebuild();
  }

  private view(id: string): View {
    const row = this.store.db
      .query<{ view: string }, [string, string]>('SELECT view FROM board_tasks WHERE forum=? AND id=?')
      .get(this.forum, id);
    if (!row) throw new Error('Unknown board task');
    return JSON.parse(row.view);
  }
  get(id: string): Task {
    return visible(this.view(id));
  }
  recoveredRecord(kind: 'task' | 'receipt' | 'message', origin: string, id: string) {
    if (!/^[a-f0-9]{64}$/.test(origin) || !id || id.length > 512)
      throw new Error('Supply the recovered native origin and native ID.');
    const table =
      kind === 'task'
        ? 'board_native_task_ids'
        : kind === 'message'
          ? 'board_native_discussion_copies'
          : 'board_native_task_receipts';
    if (!this.store.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table))
      throw new Error('No recovered task history for this forum.');
    const fields =
      kind === 'task'
        ? 'native,local AS task,source_epoch AS sourceEpoch,native_epoch AS nativeEpoch'
        : kind === 'message'
          ? 'native,task,entry,revision,channel,message,boundary,direction'
          : 'cursor,event_id AS event,kind,root AS task,first_seq AS firstSequence,last_seq AS lastSequence';
    const key = kind === 'receipt' ? 'event_id' : 'native';
    const row = this.store.db
      .query<
        Record<string, unknown>,
        [string, string, string]
      >('SELECT ' + fields + ' FROM ' + table + ' WHERE forum=? AND authority=? AND ' + key + '=?')
      .get(this.forum, origin, id);
    if (!row) throw new Error('No matching recovery record.');
    if (
      kind === 'receipt' &&
      (row.kind === 'message.posted' || row.kind === 'message.edited') &&
      this.store.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='board_native_file_links'").get()
    ) {
      const uploads = this.store.db
        .query(
          `SELECT f.id,f.name,f.type,f.size,f.sha256,l.live FROM board_native_task_receipts r
          JOIN json_each(r.payload,'$.attachments') a
          JOIN board_native_files f ON f.forum=r.forum AND f.authority=r.authority AND f.id=json_extract(a.value,'$.id')
          JOIN board_native_file_links l ON l.forum=f.forum AND l.authority=f.authority AND l.id=f.id
           AND l.message=CAST(COALESCE(json_extract(r.payload,'$.id'),r.cursor) AS TEXT)
          WHERE r.forum=? AND r.authority=? AND r.event_id=? ORDER BY f.id`
        )
        .all(this.forum, origin, id);
      if (uploads.length) return { ...row, uploads };
    }
    return row;
  }
  lastSequence(root?: string): number {
    if (root !== undefined)
      return this.store.db
        .query<
          { seq: number },
          [string, string]
        >('SELECT COALESCE(MAX(seq),0) AS seq FROM board_events WHERE forum=? AND root=?')
        .get(this.forum, root)!.seq;
    return this.store.db
      .query<{ seq: number }, [string]>('SELECT COALESCE(MAX(seq),0) AS seq FROM board_events WHERE forum=?')
      .get(this.forum)!.seq;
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
  list(after = 0, limit = 100, filter: TaskFilter = {}, managedTicket?: string): Task[] {
    return this.page(filter, after, limit, undefined, undefined, managedTicket);
  }
  readyPage(
    actor: string,
    owners: string[],
    filter: TaskFilter = {},
    after = 0,
    rank = 0,
    limit = 100,
    managedTicket?: string
  ): Task[] {
    return this.page({ ...filter, state: 'ready' }, after, limit, { actor, owners, rank }, undefined, managedTicket);
  }
  private page(
    filter: TaskFilter,
    after: number,
    limit: number,
    queue?: { actor: string; owners: string[]; rank: number },
    id?: string,
    managedTicket?: string
  ): Task[] {
    if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1)
      throw new Error('Invalid task list cursor');
    const clauses = ['t.forum=?'],
      args: (string | number)[] = [this.forum];
    if (id !== undefined) {
      clauses.push('t.id=?');
      args.push(id);
    }
    for (const [field, value] of [
      ['state', filter.state],
      ['owner', filter.by],
      ['assignee', filter.assignee],
      ['channel', filter.post]
    ] as const) {
      if (value === undefined) continue;
      if (field === 'state' && !taskStates.includes(value as TaskStatus)) throw new Error('Unknown task state');
      if (field === 'assignee' && value === 'pool') clauses.push("json_extract(view,'$.assignee') IS NULL");
      else {
        clauses.push(`json_extract(view,'$.${field}')=?`);
        args.push(value);
      }
    }
    for (const [key, values] of Object.entries(filter.labels ?? {})) {
      if (key === 'board.task') {
        clauses.push("json_extract(view,'$.state') IN (SELECT value FROM json_each(?))");
        args.push(JSON.stringify(values));
      } else if (managedTicket) {
        clauses.push(
          "EXISTS (SELECT 1 FROM json_each(json_extract(t.view,'$.labels')) l WHERE l.key=? AND l.value IN (SELECT value FROM json_each(?)))"
        );
        args.push(key, JSON.stringify(values));
      } else {
        clauses.push(`EXISTS (SELECT 1 FROM board_labels l WHERE l.forum=t.forum AND l.root=t.id AND l.entry=json_extract(t.view,'$.cursor')
          AND l.key=? AND l.value IN (SELECT value FROM json_each(?)))`);
        args.push(key, JSON.stringify(values));
      }
    }
    const cursor = "json_extract(view,'$.cursor')";
    let order = cursor;
    if (queue) {
      clauses.push(
        `(json_extract(view,'$.assignee')=? OR (json_extract(view,'$.assignee') IS NULL AND json_extract(view,'$.owner') IN (SELECT value FROM json_each(?))))`
      );
      args.push(queue.actor, JSON.stringify(queue.owners));
      const rank = "(json_extract(view,'$.assignee') IS NULL)";
      clauses.push(`(${rank},${cursor})>(?,?)`);
      args.push(queue.rank, after);
      order = rank + ',' + cursor;
    } else {
      clauses.push(cursor + '>?');
      args.push(after);
    }
    // The native writer owns lifecycle state. Labels, assignment scopes and creation cursors still come
    // from the fenced registry. Use the same predicates and ordering for either source.
    const source = managedTicket
      ? `(SELECT b.forum,b.id,COALESCE(m.view,b.view) AS view FROM board_tasks b
      LEFT JOIN board_managed_views m ON m.forum=b.forum AND m.id=b.id AND m.ticket=?
      UNION ALL SELECT m.forum,m.id,m.view FROM board_managed_views m WHERE m.ticket=?
      AND NOT EXISTS (SELECT 1 FROM board_tasks b WHERE b.forum=m.forum AND b.id=m.id))`
      : 'board_tasks';
    if (managedTicket) args.unshift(managedTicket, managedTicket);
    return this.store.db
      .query<{ view: string }, (string | number)[]>(
        `SELECT view FROM ${source} t WHERE ${clauses.join(' AND ')} ORDER BY ${order} LIMIT ?`
      )
      .all(...args, limit)
      .map((row) => visible(JSON.parse(row.view)));
  }
  inThread(channel: string): Task | undefined {
    const row = this.store.db
      .query<
        { view: string },
        [string, string]
      >("SELECT view FROM board_tasks WHERE forum=? AND json_extract(view,'$.channel')=?")
      .get(this.forum, channel);
    if (row) return visible(JSON.parse(row.view));
  }
  recording(): Task[] {
    return this.store.db
      .query<{ view: string }, [string]>(
        "SELECT view FROM board_tasks WHERE forum=? AND json_extract(view,'$.recordAfter') IS NOT NULL"
      )
      .all(this.forum)
      .map((row) => visible(JSON.parse(row.view)));
  }
  snapshotDiscussion(task: Task, partition = this.forum): DiscussionSnapshot {
    if (!task.channel || !task.recordAfter) throw new Error('The forum post is not recording a discussion');
    const row = this.store.db
      .query<{ seq: number }, [string, string, string, string, string]>(
        `SELECT seq FROM board_events
      WHERE forum IN (?,?) AND root=? AND json_extract(fact,'$.type') IN ('task.created','thread.linked')
      AND json_extract(fact,'$.channel')=? AND json_extract(fact,'$.recordAfter')=? ORDER BY seq DESC LIMIT 1`
      )
      .get(this.forum, partition, task.id, task.channel, task.recordAfter);
    if (!row) throw new Error('Could not verify the start of the recorded discussion');
    return {
      after: row.seq,
      through: this.store.db
        .query<{ n: number }, [string, string]>('SELECT MAX(seq) AS n FROM board_events WHERE forum IN (?,?)')
        .get(this.forum, partition)!.n,
      recordAfter: task.recordAfter
    };
  }
  *discussionLines(
    id: string,
    channel: string,
    snapshot: DiscussionSnapshot,
    partition = this.forum,
    guidance?: ReadonlyMap<number, string>
  ): Generator<string> {
    const page = this.store.db.query<Row, (string | number)[]>(`SELECT seq,actor,fact FROM board_events e
      WHERE forum IN (?,?) AND root=? AND seq>? AND seq<=?
        AND json_extract(fact,'$.type') IN ('message.replied','message.edited','task.blocked','task.unblocked','task.failed','task.reopened')
        AND COALESCE(json_extract(e.fact,'$.hostOnly'),0)=0
        AND NOT EXISTS (SELECT 1 FROM board_events newer WHERE newer.forum IN (?,?) AND newer.root=e.root
          AND COALESCE(json_extract(newer.fact,'$.hostOnly'),0)=0 AND json_extract(newer.fact,'$.revises')=COALESCE(json_extract(e.fact,'$.revises'),e.seq)
          AND newer.seq>e.seq AND newer.seq<=?)
        AND (json_extract(fact,'$.source') IS NULL OR (json_extract(fact,'$.source.channel')=? AND NOT EXISTS (
          SELECT 1 FROM board_events newer WHERE newer.forum IN (?,?) AND newer.root=e.root
            AND json_extract(newer.fact,'$.source.channel')=json_extract(e.fact,'$.source.channel')
            AND json_extract(newer.fact,'$.source.message')=json_extract(e.fact,'$.source.message')
            AND newer.seq>e.seq AND newer.seq<=?)))
      ORDER BY seq LIMIT 100`);
    let cursor = snapshot.after;
    while (cursor < snapshot.through) {
      const rows = page.all(
        this.forum,
        partition,
        id,
        cursor,
        snapshot.through,
        this.forum,
        partition,
        snapshot.through,
        channel,
        this.forum,
        partition,
        snapshot.through
      );
      for (const { seq, actor, fact } of rows) {
        const event = JSON.parse(fact) as BoardFact;
        if (event.type === 'message.replied' || event.type === 'message.edited') {
          const files = event.files?.map(({ name, hash, size }) => ({ name, hash, size }));
          yield JSON.stringify({
            seq,
            actor,
            type: guidance?.get(event.revises ?? seq) === actor ? 'guidance' : 'reply',
            text: event.text,
            message: event.source?.message,
            replyTo: event.source?.replyTo ?? event.replyTo,
            files,
            notices: event.notices
          }) + '\n';
        } else {
          const { nativePosition, nativeEvent, nativePartOf, ordinal, ...publicEvent } = JSON.parse(fact);
          yield JSON.stringify({ seq, actor, ...publicEvent }) + '\n';
        }
      }
      if (rows.length < 100) return;
      cursor = rows[rows.length - 1]!.seq;
    }
  }
  source(channel: string, message: string, partition = this.forum) {
    const row = this.store.db
      .query<Row, [string, string, string, string]>(
        `SELECT seq,root,actor,fact FROM board_events WHERE forum IN (?,?)
      AND json_extract(fact,'$.source.channel')=? AND json_extract(fact,'$.source.message')=? ORDER BY seq DESC LIMIT 1`
      )
      .get(this.forum, partition, channel, message);
    if (row) {
      const fact = JSON.parse(row.fact) as BoardEntry & { type: string };
      return {
        task: row.root,
        type: fact.type,
        seq: row.seq,
        actor: row.actor,
        replyTo: fact.source?.replyTo,
        attachmentIds: fact.source?.attachmentIds,
        files: fact.files ?? [],
        editedAt: Number(fact.source?.editedAt ?? 0)
      };
    }
  }
  removeMessage(channel: string, message: string): void {
    this.store.db
      .transaction(() => {
        const previous = this.source(channel, message);
        if (!previous || previous.type === 'message.deleted' || this.inThread(channel)?.id !== previous.task) return;
        this.activity.removed(previous.task, this.messageTarget(this.get(previous.task), previous.seq).seq);
        this.insert(previous.task, 'discord', { type: 'message.deleted', source: { channel, message } });
      })
      .immediate();
  }
  unlink(channel: string): void {
    this.store.db
      .transaction(() => {
        const linked = this.inThread(channel);
        if (linked) {
          this.publish(
            visible(this.append(linked.id, 'discord', { type: 'thread.unlinked' }, this.view(linked.id))),
            channel
          );
        }
      })
      .immediate();
  }
  discussionBoundary(task: Task) {
    if (task.channel && task.recordAfter) return this.snapshotDiscussion(task).after;
    return this.store.db
      .query<
        { seq: number },
        [string, string]
      >("SELECT COALESCE(MAX(seq),0) AS seq FROM board_events WHERE forum=? AND root=? AND json_extract(fact,'$.type')='thread.unlinked'")
      .get(this.forum, task.id)!.seq;
  }
  checkDiscussionEntry(task: Task, entry: number | undefined) {
    const target = this.messageTarget(task, entry);
    if (target.hostOnly || (target.seq !== task.cursor && target.seq <= this.discussionBoundary(task)))
      throw new Error('This entry is outside the recorded discussion.');
    return target;
  }
  events(
    after: number,
    id?: string,
    currentDiscussion = false,
    nativePartition?: string,
    before?: number,
    managedTask?: Task
  ) {
    if (!Number.isSafeInteger(after) || after < 0) throw new Error('Invalid history cursor');
    if (before !== undefined && (!Number.isSafeInteger(before) || before <= 0))
      throw new Error('Invalid history cursor');
    const forums = nativePartition ? [this.forum, nativePartition] : [this.forum];
    const sql =
      'SELECT seq,root,actor,at,fact FROM board_events WHERE forum IN (' +
      forums.map(() => '?').join(',') +
      ') AND seq>?';
    const page = before === undefined ? ' ORDER BY seq LIMIT 100' : ' AND seq<? ORDER BY seq DESC LIMIT 9';
    const end = before === undefined ? [] : [before];
    let rows: (Row & { at: number })[];
    if (id) {
      const task = managedTask ?? this.get(id);
      const adoption =
        nativePartition && currentDiscussion && managedTask?.recordAfter
          ? this.store.db
              .query<
                { seq: number },
                [string, string, string, string]
              >("SELECT seq FROM board_events WHERE forum=? AND root=? AND json_extract(fact,'$.type')='task.created' AND json_extract(fact,'$.channel')=? AND json_extract(fact,'$.recordAfter')=?")
              .get(nativePartition, id, managedTask.channel!, managedTask.recordAfter)
          : undefined;
      const boundary = currentDiscussion ? (adoption?.seq ?? this.discussionBoundary(task)) : 0;
      rows = this.store.db
        .query<
          Row & { at: number },
          (string | number)[]
        >(sql + ' AND root=? AND (seq=? OR seq>=?)' + (currentDiscussion ? " AND COALESCE(json_extract(fact,'$.hostOnly'),0)=0" : '') + page)
        .all(...forums, after, id, task.cursor, boundary, ...end);
    } else
      rows = this.store.db.query<Row & { at: number }, (string | number)[]>(sql + page).all(...forums, after, ...end);
    return rows.map(({ seq, root, actor, at, fact }) => {
      const { proof, nativePosition, nativePartOf, ordinal, nativeEvent, ...event } = JSON.parse(fact);
      if (currentDiscussion && !event.source && ['message.replied','message.edited'].includes(event.type) &&
          this.withdrawn(root,event.revises ?? seq,nativePartition))
        return { seq, root, actor, at, type:'message.deleted', revises:event.revises ?? seq };
      return { seq, root, actor, at, ...event };
    });
  }
  checkEvidence(id: string, seq: number, hash: string, scoped: boolean, partition?: string, task?: Task) {
    if (!Number.isSafeInteger(seq) || seq < 1 || !/^[a-f0-9]{64}$/.test(hash))
      throw new Error('Invalid evidence entry.');
    if (scoped && !partition) this.checkDiscussionEntry(task ?? this.get(id), seq);
    const [entry] = this.events(seq - 1, id, scoped, partition, undefined, task);
    if (
      entry?.seq !== seq ||
      !['message.replied', 'message.edited'].includes(entry.type) ||
      !entry.files?.some((file: { hash: string }) => file.hash === hash)
    )
      throw new Error('No such file on this task entry');
    if (scoped && entry.source) {
      const latest = this.source(entry.source.channel, entry.source.message, partition);
      const original = (entry.files as Artifact[]).flatMap((file, i, files) =>
        file.hash === hash ? [discordFileId(file, i, files, entry.source.attachmentIds)] : []
      );
      if (
        latest?.task !== id ||
        latest.type === 'message.deleted' ||
        !latest.files.some(
          (file, i, files) =>
            file.hash === hash && original.includes(discordFileId(file, i, files, latest.attachmentIds))
        )
      )
        throw new Error('This file was removed from the task discussion.');
    }
  }
  private project(row: Row, previous?: View): View {
    const fact: BoardFact = JSON.parse(row.fact);
    const view = foldBoardTask(previous, row, fact);
    if (fact.type === 'message.reacted') this.reactions.project(row.root, fact.entry, fact.change, row.seq);
    if (fact.type === 'message.labeled')
      for (const [key, value] of Object.entries(fact.changes)) {
        if (value === null)
          this.store.db
            .query('DELETE FROM board_labels WHERE forum=? AND root=? AND entry=? AND key=?')
            .run(this.forum, row.root, fact.entry, key);
        else
          this.store.db
            .query(
              'INSERT INTO board_labels VALUES (?,?,?,?,?) ON CONFLICT(forum,root,entry,key) DO UPDATE SET value=excluded.value'
            )
            .run(this.forum, row.root, fact.entry, key, value);
      }
    if (fact.type === 'task.created' || fact.type === 'task.needs_changed') {
      if (fact.type === 'task.needs_changed')
        this.store.db.query('DELETE FROM board_needs WHERE forum=? AND dependent=?').run(this.forum, row.root);
      const insert = this.store.db.query('INSERT INTO board_needs VALUES (?,?,?)');
      for (const prerequisite of fact.needs) insert.run(this.forum, prerequisite, row.root);
    }
    this.store.db
      .query('INSERT INTO board_tasks VALUES (?,?,?) ON CONFLICT(forum,id) DO UPDATE SET view=excluded.view')
      .run(this.forum, view.id, JSON.stringify(view));
    return view;
  }
  private rebuild(): void {
    this.store.db
      .transaction(() => {
        this.store.db.query('DELETE FROM board_tasks WHERE forum=?').run(this.forum);
        this.store.db.query('DELETE FROM board_needs WHERE forum=?').run(this.forum);
        this.store.db.query('DELETE FROM board_reactions WHERE forum=?').run(this.forum);
        this.store.db.query('DELETE FROM board_labels WHERE forum=?').run(this.forum);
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
  restoreFact(id: string, actor: string, at: number, fact: BoardFact, promoted?: Row): number {
    if (!this.store.db.inTransaction) throw new Error('Task recovery requires a transaction');
    if (
      fact.type === 'message.posted' &&
      this.store.db.query('SELECT 1 FROM board_tasks WHERE forum=? AND id=?').get(this.forum, id)
    )
      throw new Error('Recovered task ID already exists');
    const previous = fact.type === 'message.posted' ? undefined : this.view(id);
    const row = promoted ?? this.insert(id, actor, fact, at);
    this.project(row, previous);
    return row.seq;
  }
  private insert(id: string, actor: string, fact: BoardFact, at = this.now()): Row {
    if (
      (fact.type === 'message.reacted' || fact.type === 'message.labeled') &&
      !fact.hostOnly &&
      this.store.db
        .query("SELECT 1 FROM board_events WHERE seq=? AND forum=? AND root=? AND json_extract(fact,'$.hostOnly')=1")
        .get(fact.entry, this.forum, id)
    )
      fact = { ...fact, hostOnly: true };
    const data = JSON.stringify(fact);
    const row = this.store.db
      .query('INSERT INTO board_events(forum,root,actor,at,fact) VALUES (?,?,?,?,?)')
      .run(this.forum, id, actor, at, data);
    return { seq: Number(row.lastInsertRowid), root: id, actor, fact: data };
  }
  private append(id: string, actor: string, fact: BoardFact, previous?: View): View {
    return this.project(this.insert(id, actor, fact), previous);
  }
  nextDeadline(): number | null {
    return this.store.db
      .query<
        { deadline: number | null },
        [string]
      >("SELECT MIN(json_extract(view,'$.until')) AS deadline FROM board_tasks WHERE forum=?")
      .get(this.forum)!.deadline;
  }
  expire(): void {
    this.store.db
      .transaction(() => {
        const rows = this.store.db
          .query<
            { view: string },
            [string, number]
          >("SELECT view FROM board_tasks WHERE forum=? AND json_extract(view,'$.until')<=?")
          .all(this.forum, this.now());
        for (const row of rows) {
          const task: View = JSON.parse(row.view);
          this.publish(visible(this.append(task.id, 'board', { type: 'task.expired' }, task)));
        }
      })
      .immediate();
  }
  admission(): BoardAdmission {
    const value = this.store.getMeta('board-admission:' + this.forum);
    return value ? JSON.parse(value) : { draining: false, revision: 0, actor: null, changedAt: null };
  }
  setAdmission(actor: string, request: string, draining: boolean, expected?: number): BoardAdmission {
    return this.write(actor, request, { action: 'admission', draining, expected }, () => {
      const current = this.admission();
      if (expected !== undefined && expected !== current.revision)
        throw new Error('Board admission changed. Refresh its status.');
      if (current.draining === draining) return current;
      const admission = { draining, revision: current.revision + 1, actor, changedAt: this.now() };
      this.store.setMeta('board-admission:' + this.forum, JSON.stringify(admission));
      return admission;
    });
  }
  checkAdmission() {
    if (this.admission().draining)
      throw new Error('Board is draining. New claims can start after an operator reopens it.');
  }
  receipt<T>(actor: string, request: string, input: unknown, legacyInput?: unknown): T | undefined {
    if (!request || request.length > 200) throw new Error('A request ID is required');
    const prior = this.store.db
      .query<
        { digest: string; response: string },
        [string, string, string]
      >('SELECT digest,response FROM board_requests WHERE forum=? AND actor=? AND request=?')
      .get(this.forum, actor, request);
    if (!prior) return;
    if (
      prior.digest !== digest(JSON.stringify(input)) &&
      (legacyInput === undefined || prior.digest !== digest(JSON.stringify(legacyInput)))
    )
      throw new Error('Request ID already used for another action');
    return JSON.parse(prior.response);
  }
  write<T>(actor: string, request: string, input: unknown, apply: () => T, legacyInput?: unknown): T {
    return this.store.db
      .transaction(() => {
        const prior = this.receipt<T>(actor, request, input, legacyInput);
        if (prior !== undefined) return prior;
        const result = apply();
        if (result === undefined) return result;
        this.store.db
          .query('INSERT INTO board_requests VALUES (?,?,?,?,?)')
          .run(this.forum, actor, request, digest(JSON.stringify(input)), JSON.stringify(result));
        return result;
      })
      .immediate();
  }
  post(
    actor: string,
    request: string,
    input: unknown,
    id: string,
    entry: BoardEntry,
    commit: (seq: number, task: Task) => void
  ): { seq: number } {
    return this.write(actor, request, input, () => {
      const task = this.get(id);
      if (entry.after !== undefined) checkReplyTip(this.store.db, this.forum, task, entry.after);
      if (
        entry.source &&
        (entry.source.channel !== task.channel ||
          !task.recordAfter ||
          BigInt(entry.source.message) <= BigInt(task.recordAfter))
      )
        throw new Error('This message is outside the recorded task conversation');
      const previous = entry.source && this.source(entry.source.channel, entry.source.message);
      if (
        entry.text.length > 4000 ||
        (!previous && !entry.text.trim() && !entry.files?.length && !entry.notices?.length)
      )
        throw new Error('Supply a message or file (up to 4000 characters)');
      if (previous && (previous.type === 'message.deleted' || previous.editedAt >= (entry.source?.editedAt ?? 0)))
        return { seq: previous.seq };
      const { seq } = this.insert(id, actor, { type: previous ? 'message.edited' : 'message.replied', ...entry });
      const target = previous ? this.messageTarget(task, seq) : { seq, author: actor };
      this.activity.posted(task, target.seq, seq, target.author, entry.text, Boolean(previous));
      commit(seq, task);
      return { seq };
    });
  }
  editPublishedEntry(task: Task, actor: string, at: number, original: number, body: BoardEntry, selected: boolean) {
    if (!this.store.db.inTransaction || !task.channel || this.messageTarget(task, original).author !== actor)
      throw new Error('A published correction needs the original author and a recorded task.');
    const { seq } = this.insert(
      task.id,
      actor,
      { ...body, type: 'message.edited', revises: original, ...(selected ? {} : { hostOnly: true as const }) },
      at
    );
    if (selected) this.activity.posted(task, original, seq, actor, body.text, true);
    return seq;
  }
  withdrawn(task: string, original: number, partition = this.forum) {
    return !!this.store.db.query(`SELECT 1 FROM board_events WHERE forum IN (?,?) AND root=?
      AND json_extract(fact,'$.revises')=? AND json_extract(fact,'$.type')='message.deleted' LIMIT 1`)
      .get(this.forum,partition,task,original);
  }
  withdrawPublishedEntry(task: Task, actor: string, original: number) {
    if (!this.store.db.inTransaction || !task.channel || this.messageTarget(task, original).author !== actor)
      throw new Error('Withdrawal needs the original author and a recorded task.');
    this.activity.removed(task.id,original);
    return this.insert(task.id,actor,{type:'message.deleted',revises:original}).seq;
  }
  messageTarget(task: Task, seq = task.cursor) {
    if (seq === task.cursor) return { seq, author: task.owner };
    if (!Number.isSafeInteger(seq) || seq < 1) throw new Error('Supply a valid entry sequence');
    const row = this.store.db
      .query<
        Pick<Row, 'actor' | 'fact'>,
        [number, string, string]
      >('SELECT actor,fact FROM board_events WHERE seq=? AND forum=? AND root=?')
      .get(seq, this.forum, task.id);
    const event: BoardFact | undefined = row && JSON.parse(row.fact);
    if (event?.type !== 'message.replied' && event?.type !== 'message.edited')
      throw new Error('No such message on this task');
    if (!event.source) {
      if (this.withdrawn(task.id,event.revises ?? seq)) throw new Error('This message was removed');
      return { seq: event.revises ?? seq, author: row!.actor, ...(event.hostOnly ? { hostOnly: true as const } : {}) };
    }
    const latest = this.source(event.source.channel, event.source.message);
    if (latest?.task !== task.id || latest.type === 'message.deleted') throw new Error('This message was removed');
    const first = this.store.db
      .query<{ seq: number; actor: string }, [string, string, string, string]>(
        `SELECT seq,actor FROM board_events WHERE forum=? AND root=?
      AND json_extract(fact,'$.source.channel')=? AND json_extract(fact,'$.source.message')=? ORDER BY seq LIMIT 1`
      )
      .get(this.forum, task.id, event.source.channel, event.source.message)!;
    return { seq: first.seq, author: first.actor, ...(event.hostOnly ? { hostOnly: true as const } : {}) };
  }
  private reactionEntry(id: string, entry: number | undefined, postScoped: boolean) {
    const task = this.get(id);
    const { seq, hostOnly } = this.messageTarget(task, entry);
    if (postScoped && hostOnly) throw new Error('This entry is outside the recorded discussion.');
    const currentPost =
      postScoped && task.channel && task.recordAfter
        ? { channel: task.channel, boundary: task.recordAfter, after: this.snapshotDiscussion(task).after }
        : undefined;
    if (currentPost && seq !== task.cursor && seq <= currentPost.after)
      throw new Error('This entry is outside the recorded discussion.');
    return { seq, currentPost };
  }
  reactionGroups(actor: string, id: string, entry?: number, postScoped = false) {
    const { seq, currentPost } = this.reactionEntry(id, entry, postScoped);
    return { entry: seq, reactions: this.reactions.groups(id, seq, actor, currentPost) };
  }
  recordReaction(
    id: string,
    entry: number,
    actor: string,
    change: ReactionChange,
    via: 'board' | 'gateway' | 'snapshot'
  ) {
    if (!this.store.db.inTransaction) throw new Error('Reaction updates require a transaction');
    if (this.reactions.has(id, entry, change) === change.on) return;
    const row = this.insert(id, actor, { type: 'message.reacted', entry, change, via });
    this.reactions.project(id, entry, change, row.seq);
    if (!JSON.parse(row.fact).hostOnly) this.activity.reaction(this.get(id), entry, row.seq, change);
  }
  react(
    actor: string,
    request: string,
    id: string,
    entry: number | undefined,
    input: string,
    on: boolean,
    postScoped = false
  ) {
    const emoji = reactionName(input);
    return this.store.db
      .transaction(() => {
        const { seq, currentPost } = this.reactionEntry(id, entry, postScoped);
        return this.write(
          actor,
          request,
          { action: 'react', id, entry: seq, emoji, on, boundary: currentPost?.boundary },
          () => {
            this.recordReaction(id, seq, actor, { member: actor, emoji, on, kind: 'board', copy: '' }, 'board');
            return { entry: seq, reactions: this.reactions.groups(id, seq, actor, currentPost) };
          }
        );
      })
      .immediate();
  }
  labels(id: string, entry?: number): Labels {
    const task = this.get(id);
    const { seq } = this.messageTarget(task, entry);
    if (seq === task.cursor) return { ...task.labels, 'board.task': task.state };
    const rows = this.store.db
      .query<
        { key: string; value: string },
        [string, string, number]
      >('SELECT key,value FROM board_labels WHERE forum=? AND root=? AND entry=? ORDER BY key')
      .all(this.forum, id, seq);
    return Object.fromEntries(rows.map((row) => [row.key, row.value]));
  }
  label(
    actor: string,
    request: string,
    id: string,
    entry: number | undefined,
    changes: LabelEdits,
    expected: LabelEdits
  ) {
    return this.store.db
      .transaction(() => {
        const task = this.view(id);
        const target = this.messageTarget(task, entry);
        if (
          task.owner !== actor &&
          target.author !== actor &&
          !(task.state === 'claimed' && task.holder === actor && task.until! > this.now())
        )
          throw new Error('Only the creator, message author or current holder can change these labels');
        return this.write(actor, request, { action: 'label', id, entry: target.seq, changes, expected }, () => {
          const previous = this.labels(id, target.seq);
          if (!Object.keys(changes).length) throw new Error('Supply a label to set or unset');
          checkExpectedLabels(previous, expected);
          const result = changedLabels(previous, changes);
          const updated = Object.fromEntries(Object.entries(changes).filter(([k, v]) => (previous[k] ?? null) !== v));
          if (Object.keys(updated).length) {
            const view = this.append(id, actor, { type: 'message.labeled', entry: target.seq, changes: updated }, task);
            if (target.seq === task.cursor) this.publish(visible(view));
          }
          return { entry: target.seq, labels: result };
        });
      })
      .immediate();
  }
  execute(actor: string, request: string, command: BoardCommand, pairedHandoff = false): Task {
    this.expire();
    const legacy =
      (command.action === 'create' || command.action === 'link') && command.recordAfter === request
        ? { ...command, recordAfter: undefined }
        : undefined;
    return this.write(
      actor,
      request,
      command,
      () => {
        const task = visible(this.change(actor, command, undefined, pairedHandoff));
        this.publish(task);
        return task;
      },
      legacy
    );
  }
  createClaimed(
    actor: string,
    request: string,
    create: Extract<BoardCommand, { action: 'create' }>,
    credential: (id: string) => string
  ) {
    return this.write(actor, request, { ...create, claim: true }, () => {
      const root = this.change(actor, create);
      const task = visible(this.change(actor, { action: 'claim', id: root.id, token: credential(root.id) }));
      this.publish(task);
      return task;
    });
  }
  claimInput(owners: string[], filter: TaskFilter = {}) {
    return Object.keys(filter).length ? { action: 'claim-ready', owners, filter } : { action: 'claim-ready', owners };
  }
  claimReady(
    actor: string,
    request: string,
    owners: string[],
    credential: (id: string) => string,
    candidate?: string,
    filter: TaskFilter = {}
  ): Task | undefined {
    this.expire();
    return this.write(actor, request, this.claimInput(owners, filter), () => {
      this.checkAdmission();
      const id = this.page({ ...filter, state: 'ready' }, 0, 1, { actor, owners, rank: 0 }, candidate)[0]?.id;
      if (!id) return;
      const task = visible(this.change(actor, { action: 'claim', id, token: credential(id) }));
      this.publish(task);
      return task;
    });
  }
  resolveAssignee(owner: string, target: string): string {
    const local = /^(local:\d+\+)[A-Za-z0-9._-]+$/.exec(owner);
    if (local) {
      const profile = target.startsWith(local[1]!) ? target.slice(local[1]!.length) : target;
      if (/^[A-Za-z0-9._-]{1,80}$/.test(profile)) return local[1] + profile;
    }
    if (owner.startsWith('discord:')) {
      if (target === owner || target === 'me') return owner;
      const id = target.replace(/^agent:/, '');
      if (this.ownsAgent(owner.slice(8), id)) return 'agent:' + id;
    }
    throw new Error('Choose a profile or exact agent ID belonging to the task owner');
  }
  createPlanTask(
    actor: string,
    text: string,
    needs: string[],
    assignee?: string,
    origin?: TaskScope,
    labels?: Labels
  ): string {
    if (!this.store.db.inTransaction) throw new Error('Plan creation requires a batch transaction');
    return this.change(actor, { action: 'create', text, needs, assignee, labels }, origin).id;
  }
  checkAssignment(task: Task, actor: string, command: Extract<BoardCommand, { action: 'assign' }>) {
    if (task.owner !== actor) throw new Error('Only the task creator can assign it');
    if (['failed', 'completed', 'canceled'].includes(task.state)) throw new Error(`Task is ${task.state}`);
    if (command.expectedRevision !== undefined && command.expectedRevision !== (task.assignmentRevision ?? 0))
      throw new Error('The assignment changed. Reopen the task to review it.');
  }
  assignment(task: Task, target: string | null, origin?: TaskScope): Extract<BoardFact, { type: 'task.assigned' }> {
    const assignee = target === null ? null : this.resolveAssignee(task.owner, target);
    const scope = assignee?.startsWith('agent:')
      ? task.channel && task.recordAfter
        ? { task: task.id, channel: task.channel, recordAfter: task.recordAfter }
        : origin
      : undefined;
    if (assignee?.startsWith('agent:') && !scope) throw new Error('Assign this agent from an adopted forum post');
    return { type: 'task.assigned', assignee, scope };
  }
  private assign(task: View, actor: string, target: string | null, origin?: TaskScope): View {
    const fact = this.assignment(task, target, origin);
    if (
      fact.assignee === (task.assignee ?? null) &&
      JSON.stringify(fact.scope) === JSON.stringify(task.assignmentScope)
    )
      return task;
    return this.append(task.id, actor, fact, task);
  }
  private change(actor: string, command: BoardCommand, origin?: TaskScope, pairedHandoff = false): View {
    if (command.action === 'create') {
      if (!command.text.trim() || command.text.length > 2000) throw new Error('Task text must be 1–2000 characters');
      if (command.channel && this.inThread(command.channel)) throw new Error('This post already has a task');
      const needs = [...new Set(command.needs)];
      const prerequisites = needs.map((id) => this.get(id));
      if (prerequisites.some((t) => t.state === 'canceled'))
        throw new Error('A canceled task cannot be a new prerequisite');
      const root = this.append(randomUUID(), actor, { type: 'message.posted', text: command.text.trim() });
      let task = this.append(
        root.id,
        actor,
        { type: 'task.created', needs, channel: command.channel ?? null, recordAfter: command.recordAfter },
        root
      );
      if (command.labels !== undefined) {
        const changes = planLabels(command.labels);
        if (Object.keys(changes).length)
          task = this.append(task.id, actor, { type: 'message.labeled', entry: task.cursor, changes }, task);
      }
      if (command.assignee !== undefined) task = this.assign(task, actor, command.assignee, origin);
      this.activity.posted(task, task.cursor, task.cursor, actor, task.text);
      return prerequisites.every((t) => t.state === 'completed')
        ? this.append(task.id, 'board', { type: 'task.ready' }, task)
        : task;
    }
    const task = this.view(command.id);
    if (command.action === 'link') {
      if (task.channel === command.channel && (task.recordAfter || !command.recordAfter)) return task;
      if (task.channel !== command.channel && (task.channel || this.inThread(command.channel)))
        throw new Error('This task or post already has a link');
      return this.append(
        task.id,
        actor,
        { type: 'thread.linked', channel: command.channel, recordAfter: command.recordAfter },
        task
      );
    }
    if (command.action === 'assign') {
      this.checkAssignment(task, actor, command);
      return this.assign(task, actor, command.assignee);
    }
    if (command.action === 'needs') {
      if (task.owner !== actor) throw new Error('Only the task creator can change prerequisites');
      if (task.state !== 'ready' && task.state !== 'waiting' && task.state !== 'blocked')
        throw new Error(`Cannot change prerequisites while the task is ${task.state}`);
      if (command.expectedRevision !== undefined && command.expectedRevision !== (task.needsRevision ?? 0))
        throw new Error('Prerequisites changed. Reopen the task and review its current needs.');
      const needs = [...new Set(command.needs)];
      if (needs.length === task.needs.length && needs.every((id) => task.needs.includes(id))) return task;
      const prerequisites = needs.map((id) => this.get(id));
      if (prerequisites.some((t) => t.state === 'canceled' && !task.needs.includes(t.id)))
        throw new Error('A canceled task cannot be a new prerequisite');
      const cycle = this.store.db
        .query(
          `WITH RECURSIVE ancestors(id) AS (
        SELECT value FROM json_each(?) UNION SELECT prerequisite FROM board_needs JOIN ancestors ON dependent=ancestors.id WHERE forum=?
      ) SELECT 1 FROM ancestors WHERE id=? LIMIT 1`
        )
        .get(JSON.stringify(needs), this.forum, task.id);
      if (cycle) throw new Error('These prerequisites would create a dependency cycle');
      // A review candidate belongs to the checkout assembled from the original prerequisites.
      if (task.review) throw new Error('Resolve or cancel the pending patch review before changing its prerequisites');
      const state =
        task.state === 'blocked'
          ? 'blocked'
          : prerequisites.every((t) => t.state === 'completed')
            ? 'ready'
            : 'waiting';
      return this.append(task.id, actor, { type: 'task.needs_changed', needs, state }, task);
    }
    if (command.action === 'hold') {
      if (task.owner !== actor) throw new Error('Only the task creator can hold it');
      if (task.state !== 'ready' && task.state !== 'waiting')
        throw new Error(`Cannot hold a task that is ${task.state}`);
      if (
        (command.expectedEpoch !== undefined && task.epoch !== command.expectedEpoch) ||
        (command.expectedState !== undefined && task.state !== command.expectedState) ||
        (command.expectedRevision !== undefined && (task.holdRevision ?? 0) !== command.expectedRevision)
      )
        throw new Error('This hold form is out of date');
      const question = taskReason(command.reason);
      if (command.kind !== undefined && !/^[a-zA-Z0-9._-]{1,64}$/.test(command.kind))
        throw new Error('Use a hold kind of 1–64 letters, digits, dots, underscores or hyphens');
      return this.append(task.id, actor, { type: 'task.blocked', question, kind: command.kind, ownerHold: true }, task);
    }
    if (command.action === 'unblock') {
      if (task.owner !== actor) throw new Error('Only the task creator can unblock it');
      if (
        task.state !== 'blocked' ||
        task.epoch !== command.epoch ||
        (command.expectedRevision !== undefined && command.expectedRevision !== task.holdRevision)
      )
        throw new Error('This question is no longer active');
      const ready = task.needs.every((id) => this.get(id).state === 'completed');
      return this.append(task.id, actor, { type: 'task.unblocked', state: ready ? 'ready' : 'waiting' }, task);
    }
    if (command.action === 'cancel' || command.action === 'reopen') {
      if (task.owner !== actor) throw new Error(`Only the task creator can ${command.action} it`);
      if (
        (command.expectedEpoch !== undefined && command.expectedEpoch !== task.epoch) ||
        (command.expectedState !== undefined && command.expectedState !== task.state)
      )
        throw new Error('This task control is out of date');
      if (command.action === 'reopen') {
        if (task.state !== 'failed') throw new Error('Only a failed task can be reopened');
        const ready = task.needs.every((id) => this.get(id).state === 'completed');
        return this.append(task.id, actor, { type: 'task.reopened', state: ready ? 'ready' : 'waiting' }, task);
      }
      if (task.state === 'completed' || task.state === 'canceled') throw new Error(`Task is ${task.state}`);
      return this.append(task.id, actor, { type: 'task.canceled', reason: taskReason(command.reason) }, task);
    }
    if (!/^[\w-]{43}$/.test(command.token)) throw new Error('Invalid claim credential');
    if (command.action === 'claim') {
      if (!pairedHandoff) this.checkAdmission();
      if (task.assignee && task.assignee !== actor) throw new Error('This task is assigned to another actor');
      if (task.state !== 'ready') throw new Error(`Task is ${task.state}`);
      if (command.expectedEpoch !== undefined && command.expectedEpoch !== task.epoch)
        throw new Error('This claim button is out of date');
      return this.append(
        task.id,
        actor,
        { type: 'task.claimed', until: this.now() + leaseMs, epoch: task.epoch + 1, proof: digest(command.token) },
        task
      );
    }
    if (
      task.state !== 'claimed' ||
      task.holder !== actor ||
      task.epoch !== command.epoch ||
      task.proof !== digest(command.token) ||
      task.until! <= this.now()
    )
      throw new Error('This claim is no longer yours');
    if (command.action === 'renew')
      return this.append(task.id, actor, { type: 'task.renewed', until: this.now() + leaseMs }, task);
    if (command.action === 'release') return this.append(task.id, actor, { type: 'task.released' }, task);
    if (command.action === 'fail')
      return this.append(task.id, actor, { type: 'task.failed', reason: taskReason(command.result) }, task);
    if (command.action === 'ask') {
      const question = command.result?.trim();
      if (!question || question.length > 2000) throw new Error('Supply a question of 1–2000 characters');
      return this.append(task.id, actor, { type: 'task.blocked', question, review: command.review }, task);
    }
    if (command.action !== 'complete') throw new Error('Unknown board action');
    if (task.review && !isDeepStrictEqual(task.review, command.review))
      throw new Error('Complete the pending independent review with its original candidate.');
    const result = command.result ?? '';
    if (result.length > 2000) throw new Error('Task result exceeds 2000 characters');
    const completed = this.append(
      task.id,
      actor,
      { type: 'task.completed', result, reviewedPatch: command.review },
      task
    );
    const dependents = this.store.db
      .query<
        { dependent: string },
        [string, string]
      >('SELECT dependent FROM board_needs WHERE forum=? AND prerequisite=?')
      .all(this.forum, task.id);
    for (const row of dependents) {
      const dependent = this.view(row.dependent);
      if (dependent.state === 'waiting' && dependent.needs.every((id) => this.get(id).state === 'completed'))
        this.publish(visible(this.append(dependent.id, 'board', { type: 'task.ready' }, dependent)));
    }
    return completed;
  }
}

function taskReason(value?: string): string {
  const reason = value?.trim();
  if (!reason || reason.length > 2000) throw new Error('Supply a reason of 1–2000 characters');
  return reason;
}
