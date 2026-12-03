import {
  authorBinding,
  correctionCopyDigest,
  correctionFact,
  correctionInput,
  observation,
  originalDelivery,
  revisedDelivery,
  settledFiles,
  RetryCorrection,
  UnavailableReply,
  type AuthorCorrection,
  type ReplySelection
} from './board-author-correction.js';
import { ReplyConflict } from './board-reply-tip.js';
import {
  acceptWorkerCandidate,
  verifiedReview,
  hasNativeWorkers,
  workerLauncher,
  reservedWorker
} from './board-supervised-claims.js';
import {
  recordManagedReply,
  nativeReplyTip,
  stageReplyFile,
  replyTables,
  deliverPendingReply,
  replyInputs,
  replyContent,
  discordObservationMatches,
  type ReplySender,
  type ManagedReply
} from './board-managed-replies.js';
import { recoverDiscordUpload } from './board-managed-uploads.js';
import { verifiedNativeUpload } from './board-recovered-files.js';
import {
  checkRemoval,
  importRemoval,
  observerReceipt,
  removalFact,
  type DiscordRemoval
} from './board-managed-discord-removal.js';
import { discordEditFact, editBody, editObservation, type DiscordEdit } from './board-managed-discord-edit.js';
import type { DiscussionCopy } from './board-task-discussion.js';
import type { Store } from './store.js';
import type { ArtifactConfig } from './config.js';
import type { UploadFile } from './types.js';
import { discordFileId, type BoardEntry, type TaskScope } from './board.js';
import { planLabels, type TaskFilter } from './board-labels.js';
import {
  recordNativeCreation,
  type JournalChange,
  type ManagedCreation,
  type TaskCreation
} from './board-managed-create.js';
import { historyIndex, historyPartition, indexedThrough, indexManagedHistory } from './board-managed-history.js';
import { auxiliaryVerifier, confirmedAlarm, deliverExpiry, type Expiry } from './board-lease-clock.js';
import { Database } from 'bun:sqlite';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import type { MessageView } from '@vercel/board';
import { boardPrincipal, openBoardAuthority, principalPrefix } from './board-authority.js';
import {
  assignmentIdentity,
  deterministicTask,
  nativeActor,
  nativeCheckpoint,
  readSignedTaskStage,
  taskLog,
  type Mapping
} from './board-task-stage.js';
import { transferWriter, writerHandoff, type Park } from './board-writer-park.js';
import type { BoardAdmission, BoardCommand, Task, TaskBoard } from './board.js';
import { isDeepStrictEqual } from 'node:util';

export type OwnerControl = Extract<BoardCommand, { action: 'cancel' | 'reopen' | 'assign' | 'unblock' }>;
type Assign = Extract<OwnerControl, { action: 'assign' }>;
export type LeaseControl =
  | Extract<BoardCommand, { action: 'claim' }>
  | (Omit<Extract<BoardCommand, { epoch: number; token: string }>, 'action'> & {
      action: 'renew' | 'release' | 'complete' | 'fail' | 'ask';
    });
type Control = OwnerControl | LeaseControl;
const effects = {
  claim: 'claimed',
  renew: 'renewed',
  release: 'released',
  complete: 'completed',
  fail: 'failed',
  cancel: 'canceled',
  reopen: 'reopened',
  ask: 'blocked',
  unblock: 'unblocked',
  expire: 'expired'
} as const;
export const managedWorkerActions = ['claim', 'renew', 'release', 'complete', 'fail', 'ask'];
export const claimCredential = (secret: string, actor: string, id: string) =>
  createHmac('sha256', secret)
    .update(JSON.stringify([actor, id]))
    .digest('base64url');
type Native = Awaited<ReturnType<typeof openBoardAuthority>>;
type Pending = { actor: string; request: string; digest: string; command: string; boundary: number };
type Access = {
  native: Native;
  journal: Database;
  mappings: Map<string, Mapping>;
  byNative: Map<string, Mapping>;
  ticket: string;
  writer: string;
  baseline: number;
  nativeOrigin: string;
  copies: readonly DiscussionCopy[];
};
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const isSettlement = (action: string) => ['renew', 'release', 'complete', 'fail', 'ask'].includes(action);

async function verifyEvidence(ctx: Access, actor: string, files: ManagedReply['files']) {
  for (const { native, artifact, type } of files) {
    const file = await verifiedNativeUpload(ctx.writer, ctx.native, native, () => actor);
    if (
      file.digest !== artifact.hash ||
      file.name !== artifact.name ||
      file.type !== type ||
      file.bytes.length !== artifact.size
    )
      throw new Error('The native edit references different evidence from the Discord observation.');
  }
}

function paths(db: Database, forum: string, park: Park) {
  if (!park.directory || !/^writer-[a-zA-Z0-9]+$/.test(park.directory) || !/^\d{1,20}$/.test(forum))
    throw new Error('Invalid managed writer binding.');
  const root = join(dirname(db.filename), 'board', 'task-writers', forum, park.directory);
  return { stage: join(root, 'stage'), writer: join(root, 'upstream'), lock: join(root, 'control.sqlite') };
}

// Each native request and its receipt share one exclusive writer, across bridge and operator processes.
// This lock is independent of the bridge database so unrelated Discord activity can commit during native I/O.
async function exclusive<T>(file: string, work: () => Promise<T>) {
  const lock = new Database(file, { create: true });
  try {
    const deadline = performance.now() + 5000;
    for (;;) {
      try {
        lock.exec('BEGIN IMMEDIATE');
        break;
      } catch (error) {
        if ((error as { code?: string }).code !== 'SQLITE_BUSY' || performance.now() >= deadline) throw error;
        await Bun.sleep(15);
      }
    }
    return await work();
  } finally {
    lock.close();
  }
}

export class ManagedTaskWriter {
  private settled: Promise<void> = Promise.resolve();
  private closed = false;
  constructor(
    private store: Store,
    private tasks: TaskBoard,
    private secret: string,
    private committed: (tasks: readonly Task[]) => void,
    private limits: ArtifactConfig
  ) {}
  private get db() {
    return this.store.db;
  }
  get forum() {
    return this.tasks.forum;
  }

  async close() {
    this.closed = true;
    await this.settled;
  }

  private initialized = false;
  private schema() {
    if (this.initialized) return;
    this.db
      .transaction(() => {
        const migrate = !this.db
          .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='board_managed_views'")
          .get();
        this.db.exec(`CREATE TABLE IF NOT EXISTS board_managed_requests (
        forum TEXT NOT NULL,ticket TEXT NOT NULL,actor TEXT NOT NULL,request TEXT NOT NULL,digest TEXT NOT NULL,
        command TEXT NOT NULL,boundary INTEGER NOT NULL,event TEXT,response TEXT,delivered INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0,retry_at INTEGER NOT NULL DEFAULT 0,native_cursor INTEGER,native_digest TEXT,
        PRIMARY KEY(forum,ticket,actor,request));
        CREATE UNIQUE INDEX IF NOT EXISTS board_managed_pending ON board_managed_requests(forum,ticket) WHERE response IS NULL;
        CREATE TABLE IF NOT EXISTS board_managed_views(forum TEXT,ticket TEXT,id TEXT,view TEXT NOT NULL,
          dirty INTEGER NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,retry_at INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(forum,ticket,id));
        CREATE INDEX IF NOT EXISTS board_managed_deadlines ON board_managed_views(forum,ticket,json_extract(view,'$.until'));
        CREATE INDEX IF NOT EXISTS board_managed_channels ON board_managed_views(forum,ticket,json_extract(view,'$.channel'))
          WHERE json_extract(view,'$.channel') IS NOT NULL;
        CREATE TABLE IF NOT EXISTS board_managed_alarms(forum TEXT,ticket TEXT,request TEXT,command TEXT NOT NULL,digest TEXT,PRIMARY KEY(forum,ticket,request));`);
        this.db.exec(historyIndex);
        this.db.exec(replyTables);
        this.db
          .exec(`CREATE TABLE IF NOT EXISTS board_managed_cards(forum TEXT NOT NULL,ticket TEXT NOT NULL,id TEXT NOT NULL,
          channel TEXT NOT NULL,boundary TEXT NOT NULL,attempted INTEGER NOT NULL DEFAULT 0,message TEXT,payload TEXT,
          PRIMARY KEY(forum,ticket,id),UNIQUE(forum,ticket,channel));`);
        this.db.exec(
          'CREATE INDEX IF NOT EXISTS board_managed_checkpoints ON board_managed_requests(forum,ticket,native_cursor) WHERE native_cursor IS NOT NULL'
        );
        // Databases transferred before worker routing kept card deliveries on their owner request rows.
        if (migrate)
          this.db
            .query(
              `INSERT OR IGNORE INTO board_managed_views(forum,ticket,id,view,dirty,attempts,retry_at)
        SELECT forum,ticket,json_extract(response,'$.id'),response,
        (delivered=0 AND json_extract(response,'$.channel') IS NOT NULL),attempts,retry_at
        FROM board_managed_requests WHERE json_extract(response,'$.id') IS NOT NULL ORDER BY native_cursor DESC`
            )
            .run();
      })
      .immediate();
    this.initialized = true;
  }
  status(ticket: string) {
    this.schema();
    const requests = this.db
      .query<
        { n: number },
        [string, string]
      >('SELECT COUNT(*) AS n FROM board_managed_requests WHERE forum=? AND ticket=? AND response IS NULL')
      .get(this.forum, ticket)!.n;
    const replies = this.db
      .query<
        { n: number },
        [string, string]
      >('SELECT COUNT(*) AS n FROM board_managed_replies WHERE forum=? AND ticket=? AND delivered=0')
      .get(this.forum, ticket)!.n;
    return {
      requests,
      ...(replies ? { pendingReplies: replies } : {}),
      ...this.db
        .query<
          { pendingCards: number; retryingCards: number },
          [string, string]
        >('SELECT COUNT(*) FILTER(WHERE dirty=1) AS pendingCards,COUNT(*) FILTER(WHERE dirty=1 AND attempts>0) AS retryingCards FROM board_managed_views WHERE forum=? AND ticket=?')
        .get(this.forum, ticket)!
    };
  }
  admission(ticket: string): BoardAdmission {
    this.schema();
    const row = this.db
      .query<
        { response: string },
        [string, string]
      >("SELECT response FROM board_managed_requests WHERE forum=? AND ticket=? AND json_extract(command,'$.action')='admission' ORDER BY json_extract(response,'$.revision') DESC LIMIT 1")
      .get(this.forum, ticket);
    return row ? JSON.parse(row.response) : this.tasks.admission();
  }
  leases(ticket: string) {
    this.schema();
    return this.db
      .query<
        { n: number; next: number | null },
        [string, string]
      >("SELECT COUNT(*) AS n,MIN(json_extract(view,'$.until')) AS next FROM board_managed_views WHERE forum=? AND ticket=? AND json_extract(view,'$.until') IS NOT NULL")
      .get(this.forum, ticket)!;
  }
  private async mounted<T>(park: Park, work: (ctx: Access) => Promise<T>) {
    if (this.closed) throw new Error('The managed task writer is shutting down.');
    const where = paths(this.db, this.forum, park);
    const mount = async () => {
      const live = writerHandoff(this.db, this.forum);
      if (live?.state !== 'native' || live.ticket !== park.ticket || live.directory !== park.directory)
        throw new Error('The native writer is no longer active.');
      const { report } = await readSignedTaskStage(where.stage, this.forum, this.secret);
      if (report.sourceDigest !== live.sourceDigest || report.nativeHistory.sha256 !== live.nativeDigest)
        throw new Error('The managed native task journal differs from its signed stage.');
      this.schema();
      const verifyClock = auxiliaryVerifier(this.db, this.forum, live.ticket);
      const acknowledged = this.db
        .query<
          { cursor: number; sha256: string },
          [string, string]
        >('SELECT native_cursor AS cursor,native_digest AS sha256 FROM board_managed_requests WHERE forum=? AND ticket=? AND native_cursor IS NOT NULL ORDER BY native_cursor DESC LIMIT 1')
        .get(this.forum, live.ticket);
      const head = acknowledged ?? report.nativeHistory;
      const actual = nativeCheckpoint(where.writer, head.cursor, verifyClock);
      if (actual.cursor !== head.cursor || actual.sha256 !== head.sha256)
        throw new Error('The managed native task journal lost its verified checkpoint.');
      const native = await openBoardAuthority(where.writer, {
        canAct: async () => true,
        evidenceEdits: true,
        enqueueTask: (task) => task.contract === 'board-leases'
      });
      try {
        await recoverDiscordUpload(this.store, this.forum, live.ticket, this.secret, where.writer, native);
        const journal = new Database(join(where.writer, 'local.db'), { readonly: true, strict: true });
        try {
          const mappings = [...report.mappings];
          for (const row of this.db
            .query<
              { id: string; upstream: string },
              [string]
            >("SELECT root AS id,CAST(json_extract(fact,'$.nativePosition') AS TEXT) AS upstream FROM board_events WHERE forum=? AND json_extract(fact,'$.type')='message.posted' AND json_extract(fact,'$.nativePosition') IS NOT NULL")
            .iterate(historyPartition(this.forum, live.ticket))) {
            mappings.push({ source: row.id, upstream: row.upstream, sourceEpoch: 0, upstreamEpoch: 0 });
          }
          const ctx = {
            native,
            journal,
            mappings: new Map(mappings.map((m) => [m.source, m])),
            byNative: new Map(mappings.map((m) => [m.upstream, m])),
            ticket: live.ticket,
            nativeOrigin: live.nativeDigest,
            copies: report.discussion!.copies,
            baseline: report.nativeHistory.cursor,
            writer: where.writer
          };
          if (
            head.cursor > ctx.baseline &&
            head.cursor > (indexedThrough(this.db, historyPartition(this.forum, ctx.ticket)) ?? ctx.baseline)
          )
            this.db.transaction(() => this.indexHistory(ctx)).immediate();
          const applied = await this.reconcile(ctx);
          if (
            !applied &&
            journal
              .query("SELECT 1 FROM a2_events WHERE session_id=? AND idx>? AND event_type<>'actor.seen' LIMIT 1")
              .get(taskLog, head.cursor)
          )
            throw new Error('The native writer contains a task change without a managed request.');
          await this.expireDue(ctx);
          return await work(ctx);
        } finally {
          journal.close();
        }
      } finally {
        await native.close();
      }
    };
    // In-process requests queue before competing for the cross-process lock. Discord may take longer than its acquisition timeout.
    const operation = this.settled.then(() => exclusive(where.lock, mount));
    this.settled = operation.then(() => undefined, () => undefined);
    return operation;
  }

  private profile(actor: string, base: Task) {
    const agents = new Map<string, string>();
    if (
      actor.startsWith('agent:') &&
      this.db
        .query("SELECT 1 FROM board_agents WHERE forum=? AND agent=? AND 'discord:'||owner=?")
        .get(this.forum, actor.slice(6), base.owner)
    )
      agents.set(actor, base.owner);
    return assignmentIdentity(actor, base.owner, agents);
  }
  private caller(actor: string, base: Task) {
    return base.assignee === actor ? this.profile(actor, base) : { actor };
  }
  // Assignment can change while the lease remains with its original principal and profile.
  private leaseCaller(ctx: Access, actor: string, task: Task, before = Number.MAX_SAFE_INTEGER) {
    const mapping = ctx.mappings.get(task.id)!;
    const claim = ctx.journal
      .query<
        { holder: string },
        [string, string, number, number]
      >("SELECT json_extract(payload,'$.by.actor') AS holder FROM a2_events WHERE session_id=? AND event_type='task.claimed' AND json_extract(payload,'$.id')=CAST(? AS INTEGER) AND json_extract(payload,'$.epoch')=? AND idx<? ORDER BY idx DESC LIMIT 1")
      .get(taskLog, mapping.upstream, task.epoch - mapping.sourceEpoch + mapping.upstreamEpoch, before);
    if (claim?.holder === boardPrincipal(actor)) return { actor };
    const delegated = this.profile(actor, task);
    if (claim?.holder === nativeActor(delegated)) return delegated;
    throw new Error('The native claim has a different holder.');
  }
  private decode(id: string, base: Task, ticket: string) {
    for (const actor of [base.assignee, base.holder])
      if (actor && id === nativeActor(this.profile(actor, base))) return actor;
    const raw = Buffer.from(id.slice(principalPrefix.length), 'base64url').toString();
    if (boardPrincipal(raw) === id && workerLauncher(this.db, this.forum, ticket, raw, base)) return raw;
    if (boardPrincipal(raw) !== id || !/^(?:discord:\d{1,20}|local:\d+\+[\w.-]{1,80})$/.test(raw))
      throw new Error('Unknown native worker identity.');
    return raw;
  }
  private previous(ticket: string, id: string): Task {
    const row = this.db
      .query<
        { view: string },
        [string, string, string]
      >('SELECT view FROM board_managed_views WHERE forum=? AND ticket=? AND id=?')
      .get(this.forum, ticket, id);
    return row ? JSON.parse(row.view) : this.tasks.get(id);
  }
  private async view(ctx: Access, id: string, base = this.previous(ctx.ticket, id)): Promise<Task> {
    const mapping = ctx.mappings.get(id);
    if (!mapping) throw new Error('Unknown managed task.');
    const res = await ctx.native.request(base.owner, '/messages/' + encodeURIComponent(mapping.upstream) + '?limit=1');
    if (!res.ok) throw new Error('The native writer could not read the task.');
    const { message } = (await res.json()) as { message: MessageView },
      t = message.task;
    if (
      !t ||
      message.id !== mapping.upstream ||
      message.channel !== 'tasks/' + this.forum ||
      message.deleted ||
      t.owner !== boardPrincipal(base.owner) ||
      t.for !== (base.assignee ? nativeActor(this.caller(base.assignee, base)) : null)
    )
      throw new Error('The native task differs from its managed binding.');
    let holder = t.claim ? this.decode(t.claim.actor, base, ctx.ticket) : null;
    if (t.state === 'completed') {
      const row = ctx.journal
        .query<
          { actor: string },
          [string, number, string]
        >("SELECT json_extract(payload,'$.by.actor') AS actor FROM a2_events WHERE session_id=? AND idx>? AND event_type='task.completed' AND json_extract(payload,'$.id')=CAST(? AS INTEGER) ORDER BY idx DESC LIMIT 1")
        .get(taskLog, ctx.baseline, mapping.upstream);
      holder = row ? this.decode(row.actor, base, ctx.ticket) : base.holder;
    }
    return {
      ...base,
      state: t.state,
      epoch: mapping.sourceEpoch + t.epoch - mapping.upstreamEpoch,
      holder,
      leaseScope: t.claim ? (base.state === 'claimed' ? base.leaseScope : base.assignmentScope) : undefined,
      until: t.claim ? Date.parse(t.claim.until) : null,
      result: t.result,
      reason: t.reason ?? undefined,
      question: t.blocked?.reason ?? undefined,
      holdKind: t.blocked?.kind ?? undefined,
      ownerHold: t.blocked ? base.ownerHold : undefined,
      review: ['failed', 'completed', 'canceled'].includes(t.state) ? undefined : base.review
    };
  }
  private saveView(ctx: Access, task: Task) {
    this.db
      .query(
        `INSERT INTO board_managed_views(forum,ticket,id,view,dirty) VALUES(?,?,?,?,?)
      ON CONFLICT(forum,ticket,id) DO UPDATE SET view=excluded.view,dirty=excluded.dirty,attempts=0,retry_at=0`
      )
      .run(this.forum, ctx.ticket, task.id, JSON.stringify(task), task.channel ? 1 : 0);
  }
  private intent(
    ctx: Access,
    actor: string,
    request: string,
    command: Control | Expiry | ManagedCreation | ManagedReply | DiscordEdit | DiscordRemoval | AuthorCorrection,
    input: unknown = command
  ) {
    const boundary = ctx.journal
      .query<{ n: number }, [string]>('SELECT MAX(idx) AS n FROM a2_events WHERE session_id=?')
      .get(taskLog)!.n;
    // Keep only the digest of the legacy command containing the lease credential. Reconciliation
    // derives it again from the authenticated actor and the stable Discordex task ID.
    this.db
      .query(
        'INSERT INTO board_managed_requests(forum,ticket,actor,request,digest,command,boundary) VALUES(?,?,?,?,?,?,?)'
      )
      .run(
        this.forum,
        ctx.ticket,
        actor,
        request,
        hash(JSON.stringify(input)),
        JSON.stringify({ ...command, token: undefined }),
        boundary
      );
  }
  private prior<T>(ctx: Access, actor: string, request: string, command: unknown): T | undefined {
    const source = this.tasks.receipt<T>(actor, request, command);
    if (source !== undefined) return source;
    const row = this.db
      .query<
        { digest: string; response: string },
        [string, string, string, string]
      >('SELECT digest,response FROM board_managed_requests WHERE forum=? AND ticket=? AND actor=? AND request=?')
      .get(this.forum, ctx.ticket, actor, request);
    if (!row) {
      const draft = this.db
        .query<
          { digest: string },
          [string, string, string, string]
        >('SELECT digest FROM board_managed_reply_inputs WHERE forum=? AND ticket=? AND actor=? AND request=?')
        .get(this.forum, ctx.ticket, actor, request);
      if (draft && draft.digest !== hash(JSON.stringify(command)))
        throw new Error('Request ID already used for another action');
      return;
    }
    if (row.digest !== hash(JSON.stringify(command))) throw new Error('Request ID already used for another action');
    return JSON.parse(row.response);
  }
  private async reconcile(ctx: Access) {
    const pending = this.db
      .query<
        Pending,
        [string, string]
      >('SELECT actor,request,digest,command,boundary FROM board_managed_requests WHERE forum=? AND ticket=? AND response IS NULL')
      .get(this.forum, ctx.ticket);
    if (!pending) return;
    const command = JSON.parse(pending.command) as
      | Control
      | Expiry
      | ManagedCreation
      | ManagedReply
      | DiscordEdit
      | DiscordRemoval
      | AuthorCorrection;
    const key = [this.forum, ctx.ticket, pending.actor, pending.request] as const;
    const read = () =>
      ctx.journal
        .query<
          JournalChange,
          [string, number]
        >("SELECT idx,created_at,event_type,event_id,payload FROM a2_events WHERE session_id=? AND idx>? AND event_type<>'actor.seen' ORDER BY idx")
        .all(taskLog, pending.boundary);
    if (command.action === 'discord-remove') {
      const task = this.previous(ctx.ticket, command.id);
      const partition = historyPartition(this.forum, ctx.ticket);
      const copy = this.incomingCopy(ctx, task, command.source, command.author);
      if (
        !copy ||
        copy.original !== command.original ||
        copy.revision !== command.revision ||
        copy.target !== command.target ||
        ctx.mappings.get(task.id)?.upstream !== command.root
      )
        throw new Error('The Discord removal lost its original delivery receipt.');
      checkRemoval(
        command,
        pending,
        task,
        this.tasks.source(command.source.channel, command.source.message, partition)
      );
      const row = await importRemoval(ctx.native, ctx.journal, this.forum, command, pending.boundary);
      const head = nativeCheckpoint(ctx.writer, undefined, auxiliaryVerifier(this.db, this.forum, ctx.ticket));
      const observer = observerReceipt(ctx.journal);
      if (!observer) throw new Error('Missing native Gateway observer registration.');
      this.db
        .transaction(() => {
          const seq = Number(
            this.db
              .query('INSERT INTO board_events(forum,root,actor,at,fact) VALUES(?,?,?,?,?)')
              .run(
                partition,
                task.id,
                pending.actor,
                row.created_at,
                JSON.stringify({ ...removalFact(command), nativePosition: row.idx, nativeEvent: row.event_id })
              ).lastInsertRowid
          );
          this.db
            .query(
              'UPDATE board_managed_requests SET event=?,response=?,native_cursor=?,native_digest=? WHERE forum=? AND ticket=? AND actor=? AND request=?'
            )
            .run(row.event_id, JSON.stringify({ seq, observer }), head.cursor, head.sha256, ...key);
        })
        .immediate();
      this.committed([task]);
      return task;
    }
    let events = read();
    if (!events.length && command.action === 'expire') {
      await deliverExpiry(command, ctx.native.deliverTask);
      events = read();
      if (!events.length) throw new Error('The native lease timer has not expired its recorded claim.');
    }
    if (!events.length) {
      this.db
        .query('DELETE FROM board_managed_requests WHERE forum=? AND ticket=? AND actor=? AND request=?')
        .run(...key);
      return;
    }
    if (command.action === 'create') return this.acceptCreation(ctx, pending, command, events);
    if (command.action === 'correct-reply') {
      const task = this.previous(ctx.ticket, command.id),
        selection = command.selection;
      const bound = authorBinding(
        this.store,
        this.forum,
        ctx.ticket,
        ctx.nativeOrigin,
        ctx.copies,
        task,
        selection,
        pending.actor
      );
      if (
        events.length !== 1 ||
        ctx.mappings.get(task.id)?.upstream !== command.root ||
        bound.target !== command.target ||
        !bound.delivered ||
        bound.tip.removed ||
        bound.message !== command.message ||
        bound.tip.revision !== command.previous ||
        bound.revision !== command.revision ||
        !isDeepStrictEqual(bound.files, command.files) ||
        pending.digest !== hash(JSON.stringify(correctionInput(selection, command.previous, command.text)))
      )
        throw new Error('The native correction lost the original contributor or accepted revision.');
      const row = events[0]!;
      const res = await ctx.native.request(
        pending.actor,
        '/events?' +
          new URLSearchParams({ channel: 'tasks/' + this.forum, after: String(row.idx - 1), all: '1', limit: '1' })
      );
      const event = res.ok && (await res.json()).events[0];
      if (!event || event.type !== row.event_type || Number(event.cursor) !== row.idx)
        throw new Error('Missing native author correction event.');
      await verifyEvidence(ctx,pending.actor,command.files);
      const fact = correctionFact(command, pending.actor, row, event.message, this.forum, bound.before);
      const head = nativeCheckpoint(ctx.writer, undefined, auxiliaryVerifier(this.db, this.forum, ctx.ticket));
      this.db
        .transaction(() => {
          const seq = Number(
            this.db
              .query('INSERT INTO board_events(forum,root,actor,at,fact) VALUES(?,?,?,?,?)')
              .run(
                historyPartition(this.forum, ctx.ticket),
                task.id,
                pending.actor,
                row.created_at,
                JSON.stringify({ ...fact, nativePosition: row.idx, nativeEvent: row.event_id })
              ).lastInsertRowid
          );
          const files = settledFiles(this.store, selection.channel, bound.message, bound.before);
          const payload = revisedDelivery(
            bound.before,
            seq,
            bound.message,
            command.previous,
            files,
            command.text,
            ctx.ticket
          );
          this.db
            .query(
              'INSERT INTO board_managed_replies(forum,ticket,entry,id,event,post,boundary,payload,message) VALUES(?,?,?,?,?,?,?,?,?)'
            )
            .run(
              this.forum,
              ctx.ticket,
              seq,
              task.id,
              row.event_id,
              selection.channel,
              selection.boundary,
              JSON.stringify(payload),
              bound.message
            );
          const digest = correctionCopyDigest(this.forum, ctx.ticket, {
            entry: seq,
            id: task.id,
            event: row.event_id,
            post: selection.channel,
            boundary: selection.boundary,
            payload: JSON.stringify(payload),
            message: bound.message
          });
          this.db
            .query('INSERT INTO board_managed_corrections(forum,ticket,entry,digest) VALUES(?,?,?,?)')
            .run(this.forum, ctx.ticket, seq, digest);
          this.db
            .query(
              'UPDATE board_managed_requests SET event=?,response=?,native_cursor=?,native_digest=? WHERE forum=? AND ticket=? AND actor=? AND request=?'
            )
            .run(row.event_id, JSON.stringify({ seq }), head.cursor, head.sha256, ...key);
        })
        .immediate();
      this.committed([task]);
      return task;
    }
    if (command.action === 'discord-edit') {
      if (events.length !== 1 || ctx.mappings.get(command.id)?.upstream !== command.root)
        throw new Error('Unexpected native events for the Discord edit.');
      const row = events[0]!;
      const page = await ctx.native.request(
        pending.actor,
        '/events?' +
          new URLSearchParams({
            channel: 'tasks/' + this.forum,
            after: String(row.idx - 1),
            all: '1',
            limit: '1'
          })
      );
      const event = page.ok && (await page.json()).events[0];
      if (!event || event.type !== row.event_type || Number(event.cursor) !== row.idx)
        throw new Error('The native edit has no matching event.');
      const task = this.previous(ctx.ticket, command.id);
      const copy = this.incomingCopy(ctx, task, command.source, pending.actor);
      if (
        !copy ||
        copy.target !== command.target ||
        copy.original !== command.original ||
        copy.revision !== command.revision ||
        !discordObservationMatches(pending.request, pending.digest, task.id, command.source)
      )
        throw new Error('The native edit is outside its original Discord post.');
      if (command.replacesFiles) await verifyEvidence(ctx,pending.actor,command.files);
      const head = nativeCheckpoint(ctx.writer, undefined, auxiliaryVerifier(this.db, this.forum, ctx.ticket));
      this.db
        .transaction(() => {
          const partition = historyPartition(this.forum, ctx.ticket);
          const prior = this.tasks.source(command.source.channel, command.source.message, partition);
          const fact = discordEditFact(command, pending.actor, task, prior, row, event.message, this.forum);
          const seq = Number(
            this.db
              .query('INSERT INTO board_events(forum,root,actor,at,fact) VALUES(?,?,?,?,?)')
              .run(
                partition,
                task.id,
                pending.actor,
                row.created_at,
                JSON.stringify({ ...fact, nativePosition: row.idx, nativeEvent: row.event_id })
              ).lastInsertRowid
          );
          this.db
            .query(
              'UPDATE board_managed_requests SET event=?,response=?,native_cursor=?,native_digest=? WHERE forum=? AND ticket=? AND actor=? AND request=?'
            )
            .run(row.event_id, JSON.stringify({ seq }), head.cursor, head.sha256, ...key);
        })
        .immediate();
      this.committed([task]);
      return task;
    }
    if (command.action === 'post') {
      if (events.length !== 1 || ctx.mappings.get(command.id)?.upstream !== command.root)
        throw new Error('Unexpected native events or task binding for this reply.');
      const row = events[0]!,
        task = this.previous(ctx.ticket, command.id);
      if (command.after && !isDeepStrictEqual(command.after, this.discussionTip(ctx, task, row.idx).condition))
        throw new Error('The guarded reply no longer identifies the reviewed native message.');
      const read = await ctx.native.request(pending.actor, '/posts/' + encodeURIComponent(command.key));
      if (!read.ok) throw new Error('Could not verify the native reply.');
      const { message } = (await read.json()) as { message: MessageView };
      const head = nativeCheckpoint(ctx.writer, undefined, auxiliaryVerifier(this.db, this.forum, ctx.ticket));
      this.db
        .transaction(() => {
          const receipt = recordManagedReply(
            this.store,
            this.forum,
            ctx.ticket,
            ctx.nativeOrigin,
            pending.actor,
            command,
            task,
            row,
            message
          );
          acceptWorkerCandidate(
            this.db,
            this.forum,
            ctx.ticket,
            pending.actor,
            pending.request,
            task,
            receipt.seq,
            command.files
          );
          this.db
            .query('DELETE FROM board_managed_reply_inputs WHERE forum=? AND ticket=? AND actor=? AND request=?')
            .run(...key);
          this.db
            .query(
              'UPDATE board_managed_requests SET event=?,response=?,native_cursor=?,native_digest=? WHERE forum=? AND ticket=? AND actor=? AND request=?'
            )
            .run(row.event_id, JSON.stringify(receipt), head.cursor, head.sha256, ...key);
        })
        .immediate();
      this.committed([task]);
      return task;
    }
    if (command.action === 'assign') return this.acceptAssignment(ctx, pending, command, events);
    const action = command.action;
    const mapping = ctx.mappings.get(command.id);
    if (!mapping) throw new Error('The pending task has no native binding.');
    const first = events[0]!,
      fact = JSON.parse(first.payload),
      base = this.previous(ctx.ticket, command.id);
    const who = isSettlement(action)
      ? this.leaseCaller(ctx, pending.actor, base, first.idx)
      : this.caller(pending.actor, base);
    const previous = this.previous(ctx.ticket, command.id);
    const expectedEpoch = previous.epoch - mapping.sourceEpoch + mapping.upstreamEpoch + (action === 'claim' ? 1 : 0);
    if (
      first.event_type !== 'task.' + effects[action] ||
      String(fact.id) !== mapping.upstream ||
      (action === 'expire'
        ? fact.by !== undefined
        : fact.by?.actor !== nativeActor(who) ||
          fact.by.principal !== boardPrincipal(who.actor) ||
          fact.by.profile !== (who.profile ?? null)) ||
      ((action === 'expire' || (managedWorkerActions.includes(action) && action !== 'ask')) &&
        fact.epoch !== expectedEpoch) ||
      (action === 'claim' && fact.token !== hash(claimCredential(this.secret, pending.actor, command.id))) ||
      (command.action === 'cancel' && fact.reason !== command.reason?.trim()) ||
      ((command.action === 'fail' || command.action === 'ask') && fact.reason !== command.result?.trim()) ||
      (command.action === 'complete' && fact.result !== (command.result ?? ''))
    )
      throw new Error('The native append cannot be attributed to its pending request.');
    const task = await this.view(ctx, command.id);
    const outcome = {
      claim: 'claimed',
      renew: 'claimed',
      release: 'ready',
      expire: 'ready',
      fail: 'failed',
      complete: 'completed',
      cancel: 'canceled',
      ask: 'blocked',
      unblock: task.state === 'waiting' ? 'waiting' : 'ready',
      reopen: task.state === 'waiting' ? 'waiting' : 'ready'
    }[action];
    if (
      task.state !== outcome ||
      (task.state === 'claimed' && (task.until !== Date.parse(fact.until) || task.holder !== pending.actor))
    )
      throw new Error('The native task does not reflect its journal receipt.');

    if (command.action === 'ask' || command.action === 'complete') {
      if (command.review) {
        const proof = verifiedReview(this.db, this.forum, ctx.ticket, pending.actor, previous, command.review);
        if (command.action === 'complete') task.reviewedPatch = proof;
        else task.review = proof;
      }
    }
    const ready = new Map<string, string>();
    if (action === 'unblock' && task.needs.length && task.state === 'ready') ready.set(mapping.upstream, task.id);
    if (action === 'complete')
      for (const { dependent } of this.db
        .query<
          { dependent: string },
          [string, string, string]
        >('SELECT dependent FROM board_needs WHERE forum IN (?,?) AND prerequisite=?')
        .all(this.forum, historyPartition(this.forum, ctx.ticket), task.id)) {
        const candidate = this.previous(ctx.ticket, dependent);
        if (
          candidate.state === 'waiting' &&
          candidate.needs.every((id) => id === task.id || this.previous(ctx.ticket, id).state === 'completed')
        )
          ready.set(ctx.mappings.get(dependent)!.upstream, dependent);
      }
    const changed = [task];
    for (const event of events.slice(1)) {
      const native = String(JSON.parse(event.payload).id),
        dependent = ready.get(native);
      if (event.event_type !== 'task.ready' || !dependent) throw new Error('Unexpected native dependent transition.');
      ready.delete(native);
      const view = await this.view(ctx, dependent);
      if (view.state !== 'ready') throw new Error('The released dependent is unavailable.');
      if (view.id !== task.id) changed.push(view);
    }
    if (ready.size) throw new Error('A dependent is missing its native ready event.');
    const head = nativeCheckpoint(ctx.writer, undefined, auxiliaryVerifier(this.db, this.forum, ctx.ticket));
    this.db
      .transaction(() => {
        for (const view of changed) this.saveView(ctx, view);
        if (command.action === 'expire')
          this.db
            .query('UPDATE board_managed_alarms SET digest=? WHERE forum=? AND ticket=? AND request=?')
            .run(confirmedAlarm(ctx.journal, command), this.forum, ctx.ticket, pending.request);
        this.db
          .query(
            'UPDATE board_managed_requests SET event=?,response=?,native_cursor=?,native_digest=? WHERE forum=? AND ticket=? AND actor=? AND request=?'
          )
          .run(first.event_id, JSON.stringify(task), head.cursor, head.sha256, ...key);
        this.indexHistory(ctx);
        if (command.action === 'ask') {
          task.holdRevision = this.db
            .query<
              { seq: number },
              [string, string]
            >("SELECT seq FROM board_events WHERE forum=? AND json_extract(fact,'$.nativeEvent')=?")
            .get(historyPartition(this.forum, ctx.ticket), first.event_id)!.seq;
          this.saveView(ctx, task);
          this.db
            .query('UPDATE board_managed_requests SET response=? WHERE forum=? AND ticket=? AND actor=? AND request=?')
            .run(JSON.stringify(task), ...key);
        }
        if (
          pending.actor.startsWith('swarm:') &&
          pending.request === pending.actor.slice(6) + '-outcome' &&
          ['complete', 'fail', 'ask'].includes(command.action)
        )
          this.db
            .query("UPDATE board_workers SET stage='ended' WHERE id=? AND forum=? AND ticket=? AND task=? AND epoch=?")
            .run(pending.actor.slice(6), this.forum, ctx.ticket, task.id, task.epoch);
      })
      .immediate();
    this.committed(changed);
    return task;
  }
  private async expireDue(ctx: Access) {
    const rows = this.db
      .query<
        { view: string },
        [string, string, number]
      >("SELECT view FROM board_managed_views WHERE forum=? AND ticket=? AND json_extract(view,'$.until')<=? ORDER BY id")
      .all(this.forum, ctx.ticket, Date.now());
    for (const row of rows) {
      const task = JSON.parse(row.view) as Task,
        m = ctx.mappings.get(task.id)!;
      const command: Expiry = {
        action: 'expire',
        id: task.id,
        native: Number(m.upstream),
        epoch: task.epoch - m.sourceEpoch + m.upstreamEpoch,
        at: task.until!
      };
      const request = JSON.stringify([task.id, command.epoch, command.at]);
      this.db
        .transaction(() => {
          this.intent(ctx, 'board', request, command);
          this.db
            .query('INSERT INTO board_managed_alarms(forum,ticket,request,command) VALUES(?,?,?,?)')
            .run(this.forum, ctx.ticket, request, JSON.stringify(command));
        })
        .immediate();
      await this.reconcile(ctx);
    }
  }
  linked(ticket: string, channel: string) {
    this.schema();
    const row = this.db
      .query<
        { view: string },
        [string, string, string]
      >("SELECT view FROM board_managed_views WHERE forum=? AND ticket=? AND json_extract(view,'$.channel')=?")
      .get(this.forum, ticket, channel);
    return row ? (JSON.parse(row.view) as Task) : this.tasks.inThread(channel);
  }
  current(ticket: string, id: string) {
    this.schema();
    return this.previous(ticket, id);
  }
  recording(ticket: string) {
    this.schema();
    const tasks = new Map(this.tasks.recording().map((task) => [task.id, task]));
    for (const { view } of this.db
      .query<{ view: string }, [string, string]>('SELECT view FROM board_managed_views WHERE forum=? AND ticket=?')
      .iterate(this.forum, ticket)) {
      const task: Task = JSON.parse(view);
      if (task.channel && task.recordAfter) tasks.set(task.id, task);
      else tasks.delete(task.id);
    }
    return [...tasks.values()];
  }
  create(
    park: Park,
    actor: string,
    request: string,
    input: TaskCreation,
    claim: boolean,
    authorize?: () => Promise<void>
  ) {
    return this.mounted(park, async (ctx) => {
      await authorize?.();
      const original = claim ? { ...input, claim: true } : input;
      const prior = this.prior<Task>(ctx, actor, request, original);
      if (prior) return prior;
      if (!input.text.trim() || input.text.length > 2000) throw new Error('Task text must be 1–2000 characters');
      if (input.channel || input.recordAfter) {
        if (
          !authorize ||
          !/^discord:\d{1,20}$/.test(actor) ||
          !/^\d{1,20}$/.test(input.channel ?? '') ||
          !/^\d{1,20}$/.test(request) ||
          input.recordAfter !== request
        )
          throw new Error('Invalid task post or adoption interaction.');
        if (this.linked(ctx.ticket, input.channel!)) throw new Error('This post already has a task');
      }
      if (claim && this.admission(ctx.ticket).draining)
        throw new Error('Board is draining. New claims can start after an operator reopens it.');
      const needs = [...new Set(input.needs)];
      const prerequisites = needs.map((id) => this.previous(ctx.ticket, id));
      if (prerequisites.some((task) => task.state === 'canceled'))
        throw new Error('A canceled task cannot be a new prerequisite');
      const ready = prerequisites.every((task) => task.state === 'completed');
      if (claim && !ready) throw new Error('Task is waiting');
      const assignee = input.assignee === undefined ? undefined : this.tasks.resolveAssignee(actor, input.assignee);
      if (assignee?.startsWith('agent:') && !input.channel)
        throw new Error('Assign this agent from an adopted forum post');
      if (claim && assignee && assignee !== actor) throw new Error('This task is assigned to another actor');
      const assigned = assignee
        ? assignmentIdentity(assignee, actor, assignee.startsWith('agent:') ? new Map([[assignee, actor]]) : new Map())
        : undefined;
      const key = randomUUID(),
        id = deterministicTask(this.forum, ctx.nativeOrigin, key);
      const command: ManagedCreation = {
        action: 'create',
        id,
        key,
        text: input.text.trim(),
        needs,
        nativeNeeds: needs.map((id) => ctx.mappings.get(id)!.upstream),
        ready,
        labels: planLabels(input.labels ?? {}),
        assignee,
        nativeAssignee: assigned ? nativeActor(assigned) : null,
        profile: assignee === actor ? assigned?.profile : undefined,
        claim,
        channel: input.channel,
        recordAfter: input.recordAfter
      };
      this.intent(ctx, actor, request, command, original);
      const response = await ctx.native.request(actor, '/tasks', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(command.profile ? { 'x-board-profile': command.profile } : {})
        },
        body: JSON.stringify({
          id: key,
          channel: 'tasks/' + this.forum,
          text: command.text,
          needs: command.nativeNeeds,
          labels: command.labels,
          for: command.nativeAssignee,
          noSync: true,
          ...(claim ? { claim: true, lease: 900, token: claimCredential(this.secret, actor, id) } : {})
        })
      });
      const applied = await this.reconcile(ctx);
      if (!applied)
        throw new Error('The native writer did not commit this task creation (HTTP ' + response.status + ').');
      return applied;
    });
  }
  private async acceptCreation(ctx: Access, pending: Pending, command: ManagedCreation, events: JournalChange[]) {
    if (command.id !== deterministicTask(this.forum, ctx.nativeOrigin, command.key))
      throw new Error('Invalid native task identity.');
    const upstream = String(events[0]!.idx);
    const result = await ctx.native.request(pending.actor, '/messages/' + upstream + '?limit=1');
    if (!result.ok) throw new Error('The newly appended native task could not be read.');
    const { message } = (await result.json()) as { message: MessageView };
    const head = nativeCheckpoint(ctx.writer, undefined, auxiliaryVerifier(this.db, this.forum, ctx.ticket));
    const task = this.db
      .transaction(() => {
        const task = recordNativeCreation(
          this.db,
          this.forum,
          ctx.ticket,
          pending.actor,
          command,
          events,
          message,
          claimCredential(this.secret, pending.actor, command.id)
        );
        this.saveView(ctx, task);
        if (task.channel)
          this.db
            .query('INSERT INTO board_managed_cards(forum,ticket,id,channel,boundary) VALUES(?,?,?,?,?)')
            .run(this.forum, ctx.ticket, task.id, task.channel, task.recordAfter!);
        this.db
          .query(
            'UPDATE board_managed_requests SET event=?,response=?,native_cursor=?,native_digest=? WHERE forum=? AND ticket=? AND actor=? AND request=?'
          )
          .run(
            events[0]!.event_id,
            JSON.stringify(task),
            head.cursor,
            head.sha256,
            this.forum,
            ctx.ticket,
            pending.actor,
            pending.request
          );
        return task;
      })
      .immediate();
    const mapping = { source: task.id, upstream, sourceEpoch: 0, upstreamEpoch: 0 };
    ctx.mappings.set(task.id, mapping);
    ctx.byNative.set(upstream, mapping);
    this.committed([task]);
    return task;
  }
  private confirmUnchangedAssignee(
    ctx: Access,
    actor: string,
    request: string,
    command: Assign,
    task: Task,
    fact: ReturnType<TaskBoard['assignment']>
  ) {
    const changed = !isDeepStrictEqual(fact.scope, task.assignmentScope);
    // Board already has the selected worker. A changed Discord delegation belongs to the bridge.
    const boundary = changed
      ? ctx.journal
          .query<{ n: number }, [string]>('SELECT MAX(idx) AS n FROM a2_events WHERE session_id=?')
          .get(taskLog)!.n
      : 0;
    const current = this.db
      .transaction(() => {
        let result = task,
          event: string | null = null;
        if (changed) {
          const entry = this.db
            .query('INSERT INTO board_events(forum,root,actor,at,fact) VALUES(?,?,?,?,?)')
            .run(historyPartition(this.forum, ctx.ticket), task.id, actor, Date.now(), JSON.stringify(fact));
          const seq = Number(entry.lastInsertRowid);
          event = 'discord-scope:' + seq;
          result = { ...task, assignmentRevision: seq, assignmentScope: fact.scope };
          this.saveView(ctx, result);
        }
        this.db
          .query(
            'INSERT INTO board_managed_requests(forum,ticket,actor,request,digest,command,boundary,event,response) VALUES(?,?,?,?,?,?,?,?,?)'
          )
          .run(
            this.forum,
            ctx.ticket,
            actor,
            request,
            hash(JSON.stringify(command)),
            JSON.stringify(command),
            boundary,
            event,
            JSON.stringify(result)
          );
        return result;
      })
      .immediate();
    if (changed) this.committed([current]);
    return current;
  }
  private async acceptAssignment(ctx: Access, pending: Pending, command: Assign, events: JournalChange[]) {
    const previous = this.previous(ctx.ticket, command.id),
      mapping = ctx.mappings.get(command.id);
    const fact = this.tasks.assignment(previous, command.assignee),
      row = events[0]!,
      payload = JSON.parse(row.payload);
    if (
      !mapping ||
      pending.actor !== previous.owner ||
      events.length !== 1 ||
      row.event_type !== 'task.assigned' ||
      String(payload.id) !== mapping.upstream ||
      (command.expectedRevision !== undefined && command.expectedRevision !== (previous.assignmentRevision ?? 0)) ||
      payload.for !== (fact.assignee ? nativeActor(this.profile(fact.assignee, previous)) : null) ||
      !isDeepStrictEqual(payload.by, {
        actor: boardPrincipal(previous.owner),
        principal: boardPrincipal(previous.owner),
        profile: null
      })
    )
      throw new Error('The native assignment differs from the owner request.');
    const task = await this.view(ctx, command.id, {
      ...previous,
      assignee: fact.assignee ?? undefined,
      assignmentScope: fact.scope
    });
    if (
      task.state !== previous.state ||
      task.holder !== previous.holder ||
      task.epoch !== previous.epoch ||
      task.until !== previous.until ||
      !isDeepStrictEqual(previous.leaseScope, task.leaseScope)
    )
      throw new Error('The native assignment changed its lease.');
    const head = nativeCheckpoint(ctx.writer, undefined, auxiliaryVerifier(this.db, this.forum, ctx.ticket));
    this.db
      .transaction(() => {
        const entry = this.db
          .query('INSERT INTO board_events(forum,root,actor,at,fact) VALUES(?,?,?,?,?)')
          .run(
            historyPartition(this.forum, ctx.ticket),
            task.id,
            previous.owner,
            row.created_at,
            JSON.stringify({ ...fact, nativePosition: row.idx, nativeEvent: row.event_id })
          );
        task.assignmentRevision = Number(entry.lastInsertRowid);
        this.saveView(ctx, task);
        this.db
          .query(
            'UPDATE board_managed_requests SET event=?,response=?,native_cursor=?,native_digest=? WHERE forum=? AND ticket=? AND actor=? AND request=?'
          )
          .run(
            row.event_id,
            JSON.stringify(task),
            head.cursor,
            head.sha256,
            this.forum,
            ctx.ticket,
            pending.actor,
            pending.request
          );
      })
      .immediate();
    this.committed([task]);
    return task;
  }
  tick(park: Park) {
    return this.mounted(park, async () => {});
  }
  private indexHistory(ctx: Access) {
    indexManagedHistory(
      this.db,
      ctx.journal,
      this.forum,
      ctx.ticket,
      ctx.baseline,
      ctx.byNative,
      (actor, task, type, index) =>
        nativeActor(
          ['task.renewed', 'task.released', 'task.completed', 'task.failed', 'task.blocked'].includes(type)
            ? this.leaseCaller(ctx, actor, task, index)
            : this.caller(actor, task)
        )
    );
  }
  private discussionTip(ctx: Access, task: Task, before?: number) {
    return nativeReplyTip(this.store, this.forum, task, {
      journal: ctx.journal,
      root: ctx.mappings.get(task.id)!.upstream,
      partition: historyPartition(this.forum, ctx.ticket),
      before,
      entryOf: (native, event) =>
        this.db
          .query<
            { entry: number },
            string[]
          >('SELECT entry FROM board_managed_replies WHERE forum=? AND ticket=? AND id=? AND event=?')
          .get(this.forum, ctx.ticket, task.id, event)?.entry ??
        ctx.copies.find((copy) => copy.task === task.id && copy.native === native)?.entry
    });
  }
  replyTip(park: Park, id: string) {
    return this.mounted(park, async (ctx) => this.discussionTip(ctx, await this.view(ctx, id)).tip);
  }
  history(park: Park, after: number, id?: string, currentDiscussion = false, before?: number) {
    return this.mounted(park, async (ctx) =>
      this.tasks.events(
        after,
        id,
        currentDiscussion,
        historyPartition(this.forum, ctx.ticket),
        before,
        id ? this.previous(ctx.ticket, id) : undefined
      )
    );
  }
  read(park: Park, id: string) {
    return this.mounted(park, (ctx) => this.view(ctx, id));
  }
  changeAdmission(park: Park, actor: string, request: string, draining: boolean, expected?: number) {
    return this.mounted(park, async (ctx) => {
      const command = { action: 'admission', draining, expected };
      const prior = this.prior<BoardAdmission>(ctx, actor, request, command);
      if (prior !== undefined) return prior;
      const current = this.admission(ctx.ticket);
      if (expected !== undefined && current.revision !== expected)
        throw new Error('Board admission changed. Refresh its status.');
      const next =
        current.draining === draining
          ? current
          : { actor, revision: current.revision + 1, draining, changedAt: Date.now() };
      this.db
        .transaction(() => {
          if (current.draining !== draining) {
            const linked = this.db
              .query<
                { id: string },
                [string]
              >("SELECT id FROM board_tasks WHERE forum=? AND json_extract(view,'$.channel') IS NOT NULL")
              .all(this.forum);
            for (const task of linked) this.saveView(ctx, this.previous(ctx.ticket, task.id));
            this.db
              .query(
                "UPDATE board_managed_views SET dirty=1,retry_at=0 WHERE forum=? AND ticket=? AND json_extract(view,'$.channel') IS NOT NULL"
              )
              .run(this.forum, ctx.ticket);
          }
          this.db
            .query(
              'INSERT INTO board_managed_requests(forum,ticket,actor,request,digest,command,boundary,response) VALUES(?,?,?,?,?,?,0,?)'
            )
            .run(
              this.forum,
              ctx.ticket,
              actor,
              request,
              hash(JSON.stringify(command)),
              JSON.stringify(command),
              JSON.stringify(next)
            );
        })
        .immediate();
      return next;
    });
  }
  async offersCorrection(park: Park, selection: ReplySelection, member: string) {
    this.schema();
    if (!originalDelivery(this.store, this.forum, park.ticket, selection, member)) return false;
    try {
      return !(await this.readCorrection(park, member, selection)).removed;
    } catch (error) {
      if (error instanceof UnavailableReply || error instanceof RetryCorrection) return false;
      throw error;
    }
  }
  readCorrection(park: Park, member: string, selection: ReplySelection, authorize?: () => Promise<void>) {
    return this.mounted(park, async (ctx) => {
      await authorize?.();
      const task = this.previous(ctx.ticket, selection.task);
      return authorBinding(
        this.store,
        this.forum,
        ctx.ticket,
        ctx.nativeOrigin,
        ctx.copies,
        task,
        selection,
        'discord:' + member
      ).tip;
    });
  }
  correct(
    park: Park,
    member: string,
    request: string,
    selection: ReplySelection,
    previous: number,
    text: string | null,
    authorize: () => Promise<void>
  ) {
    const actor = 'discord:' + member,
      input = correctionInput(selection, previous, text);
    return this.mounted(park, async (ctx) => {
      await authorize();
      const task = this.previous(ctx.ticket, selection.task);
      if (
        task.channel !== selection.channel ||
        task.recordAfter !== selection.boundary ||
        !originalDelivery(this.store, this.forum, ctx.ticket, selection, member)
      )
        throw new Error('This reply is unavailable for correction.');
      const prior = this.prior<{ seq: number }>(ctx, actor, request, input);
      if (prior) return prior;
      const bound = authorBinding(this.store, this.forum, ctx.ticket, ctx.nativeOrigin, ctx.copies, task, selection, actor);
      if (bound.tip.removed) throw new Error('This reply was withdrawn.');
      if (previous !== bound.tip.revision)
        throw new RetryCorrection('The reply changed. Review its current version before continuing.');
      if (!bound.delivered)
        throw new RetryCorrection('Wait for Discord to confirm the previous version of this reply.');
      if (text !== null && (text.length > 4000 || (!text.trim() && !bound.files.length)))
        throw new Error('Supply a reply of up to 4000 characters.');
      settledFiles(this.store, selection.channel, bound.message, bound.before);
      const command: AuthorCorrection = {
        action: 'correct-reply',
        id: selection.task,
        root: ctx.mappings.get(task.id)!.upstream,
        target: bound.target,
        revision: bound.revision,
        selection,
        previous,
        text,
        message: bound.message,
        files: bound.files
      };
      await verifyEvidence(ctx, actor, command.files);
      await authorize();
      this.intent(ctx, actor, request, command, input);
      const res = await ctx.native.request(actor, '/messages/' + bound.target + (text === null ? '/delete' : '/edit'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          revision: bound.revision,
          ...(text === null
            ? {}
            : {
                text,
                discordEvidence: {
                  attachments: bound.files.map((f) => f.native),
                  observation: observation(actor, command)
                }
              })
        })
      });
      if (!(await this.reconcile(ctx))) throw new Error('Native author correction returned HTTP ' + res.status);
      return this.prior<{ seq: number }>(ctx, actor, request, input)!;
    });
  }
  private incomingCopy(ctx: Access, task: Task, source: { channel: string; message: string }, actor: string) {
    const id = task.id;
    const managed = this.db
      .query<{ entry: number; native: number; command: string }, string[]>(
        `
        SELECT p.entry,r.native_cursor AS native,r.command FROM board_managed_replies p
        JOIN board_managed_requests r ON r.forum=p.forum AND r.ticket=p.ticket AND r.event=p.event
        WHERE p.forum=? AND p.ticket=? AND p.id=? AND p.post=? AND p.boundary=? AND p.message=? AND r.actor=? AND p.delivered=1 AND json_extract(r.command,'$.action')='post'
      `
      )
      .get(this.forum, ctx.ticket, id, source.channel, task.recordAfter!, source.message, actor);
    const staged = ctx.copies.find(
      (c) =>
        c.direction === 'incoming' &&
        c.task === id &&
        c.post === source.channel &&
        c.boundary === task.recordAfter &&
        c.message === source.message &&
        c.actor === actor
    );
    if (managed) {
      const incoming = (JSON.parse(managed.command) as ManagedReply).incoming;
      if (!incoming || incoming.source.channel !== source.channel || incoming.source.message !== source.message) return;
    }
    if (!managed && !staged) return;
    const target = managed ? String(managed.native) : staged!.native;
    const files = managed
      ? (JSON.parse(managed.command) as ManagedReply).files
      : staged!.files.map((f) => ({
          native: f.native,
          type: f.type,
          artifact: { name: f.name, kind: f.kind, hash: f.hash, size: f.size, discordId: f.discordId }
        }));
    const latest = this.db
      .query<{ native_cursor: number; command: string }, string[]>(
        `
      SELECT native_cursor,command FROM board_managed_requests WHERE forum=? AND ticket=?
      AND json_extract(command,'$.action')='discord-edit' AND json_extract(command,'$.target')=? AND response IS NOT NULL
      ORDER BY native_cursor DESC LIMIT 1`
      )
      .get(this.forum, ctx.ticket, target);
    return {
      target,
      files: latest ? (JSON.parse(latest.command) as DiscordEdit).files : files,
      revision: latest?.native_cursor ?? Number(target),
      original: managed?.entry ?? staged!.entry
    };
  }
  removeDiscord(park: Park, observed: Task, message: string) {
    return this.mounted(park, async (ctx) => {
      const task = this.previous(ctx.ticket, observed.id);
      if (
        !observed.channel ||
        !observed.recordAfter ||
        task.channel !== observed.channel ||
        task.recordAfter !== observed.recordAfter ||
        !/^\d{1,20}$/.test(message) ||
        BigInt(message) <= BigInt(observed.recordAfter)
      )
        return;
      const source = { channel: observed.channel, message };
      const previous = this.tasks.source(source.channel, message, historyPartition(this.forum, ctx.ticket));
      if (
        !previous ||
        previous.task !== task.id ||
        previous.type === 'message.deleted' ||
        !/^discord:\d{1,20}$/.test(previous.actor)
      )
        return;
      const copy = this.incomingCopy(ctx, task, source, previous.actor);
      if (!copy) return 'deferred' as const;
      const root = ctx.mappings.get(task.id)!.upstream;
      const thread = ctx.journal
        .query<
          { event_id: string },
          [string, string]
        >("SELECT event_id FROM a2_events WHERE session_id=? AND idx=? AND event_type='message.posted'")
        .get(taskLog, root);
      if (!thread) throw new Error('The native task root is unavailable.');
      const command: DiscordRemoval = {
        action: 'discord-remove',
        id: task.id,
        root,
        thread: thread.event_id,
        target: copy.target,
        original: copy.original,
        previous: previous.seq,
        revision: copy.revision,
        author: previous.actor,
        boundary: observed.recordAfter,
        source
      };
      this.intent(ctx, 'discord', 'discord-delete:' + message, command);
      await this.reconcile(ctx);
    });
  }
  editDiscord(
    park: Park,
    actor: string,
    request: string,
    input: unknown,
    id: string,
    entry: BoardEntry & { source: NonNullable<BoardEntry['source']> },
    uploads: UploadFile[],
    authorize: () => Promise<unknown>
  ) {
    return this.mounted(park, async (ctx) => {
      await authorize();
      const accepted = this.prior<{ seq: number }>(ctx, actor, request, input);
      if (accepted) return accepted;
      const task = this.previous(ctx.ticket, id);
      const source = entry.source;
      const previous = this.tasks.source(source.channel, source.message, historyPartition(this.forum, ctx.ticket));
      if (
        !previous ||
        previous.task !== id ||
        previous.actor !== actor ||
        task.channel !== source.channel ||
        !task.recordAfter
      )
        throw new Error('The edit requires its original Discord author and task post.');
      if (previous.type === 'message.deleted' || (source.editedAt ?? 0) <= previous.editedAt)
        return { seq: previous.seq };
      const copy = this.incomingCopy(ctx, task, source, actor);
      if (!copy) return 'deferred' as const;
      const { target, revision, original } = copy;
      if (
        previous.replyTo !== source.replyTo ||
        copy.files.length !== previous.files.length ||
        copy.files.some(
          ({ artifact }, i) =>
            artifact.hash !== previous.files[i]?.hash ||
            artifact.name !== previous.files[i]?.name ||
            artifact.size !== previous.files[i]?.size ||
            artifact.kind !== previous.files[i]?.kind ||
            (artifact.discordId !== undefined &&
              artifact.discordId !== discordFileId(previous.files[i]!, i, previous.files, previous.attachmentIds))
        )
      )
        throw new Error('The original Discord reply or file binding changed.');
      const replacesFiles =
        !isDeepStrictEqual(previous.files, entry.files ?? []) ||
        !isDeepStrictEqual(previous.attachmentIds, source.attachmentIds) ||
        ![entry.text, ...(entry.notices ?? [])].join('').trim();
      const files: ManagedReply['files'] = [];
      if (replacesFiles) {
        const frozen = await replyInputs(
          this.store,
          [this.forum, ctx.ticket, actor, request],
          hash(JSON.stringify(input)),
          { channel: source.channel, boundary: task.recordAfter, observation: hash(JSON.stringify(entry)) },
          async () => uploads,
          this.limits
        );
        for (const file of frozen) {
          const index = file.discordId
            ? previous.files.findIndex(
                (old, i, all) => discordFileId(old, i, all, previous.attachmentIds) === file.discordId
              )
            : -1;
          const kept = copy.files[index];
          if (
            kept &&
            kept.artifact.hash === file.hash &&
            kept.artifact.name === file.name &&
            kept.artifact.size === file.size
          ) {
            files.push({ ...kept, artifact: { ...kept.artifact, discordId: file.discordId } });
          } else {
            files.push(
              await stageReplyFile(
                this.store,
                this.forum,
                ctx.ticket,
                actor,
                file,
                ctx.native,
                ctx.writer,
                this.limits,
                { secret: this.secret, source }
              )
            );
          }
        }
        if (
          !isDeepStrictEqual(
            files.map((f) => f.artifact),
            entry.files ?? []
          )
        )
          throw new Error('The frozen edit files differ from the Discord observation.');
      } else files.push(...copy.files.map((f, i) => ({ ...f, artifact: previous.files[i]! })));
      const command: DiscordEdit = {
        action: 'discord-edit',
        ...(replacesFiles ? { replacesFiles: true as const } : {}),
        id,
        root: ctx.mappings.get(id)!.upstream,
        target,
        revision,
        original,
        previous: previous.seq,
        boundary: task.recordAfter,
        source,
        text: entry.text,
        notices: entry.notices ?? [],
        files
      };
      await authorize();
      this.intent(ctx, actor, request, command, input);
      const res = await ctx.native.request(actor, '/messages/' + target + '/edit', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          text: editBody(command),
          revision,
          ...(replacesFiles
            ? {
                discordEvidence: {
                  attachments: files.map((f) => f.native),
                  observation: editObservation(actor, command)
                }
              }
            : {})
        })
      });
      if (!(await this.reconcile(ctx))) throw new Error('Native Discord edit returned HTTP ' + res.status);
      return this.prior<{ seq: number }>(ctx, actor, request, input)!;
    });
  }
  post(
    park: Park,
    actor: string,
    request: string,
    id: string,
    text: string,
    input: unknown,
    limits: ArtifactConfig,
    files: () => Promise<UploadFile[]>,
    authorize: () => Promise<TaskScope | undefined>,
    { incoming, after, audit }: { incoming?: ManagedReply['incoming']; after?: number; audit?:true } = {}
  ) {
    return this.mounted(park, async (ctx) => {
      const scope = await authorize();
      const prior = this.prior<{ seq: number }>(ctx, actor, request, input);
      if (prior) return prior;
      const task = await this.view(ctx, id);
      const root = ctx.mappings.get(id)!.upstream;
      let condition: ManagedReply['after'];
      if (after !== undefined) {
        await authorize();
        condition = this.discussionTip(ctx, task).condition;
        if (condition.entry !== after) throw new ReplyConflict(condition.entry);
      }
      if (incoming) {
        if (
          incoming.source.channel !== task.channel ||
          !task.recordAfter ||
          BigInt(incoming.source.message) <= BigInt(task.recordAfter)
        )
          throw new Error('The recorded Discord task post has changed.');
        if (
          this.tasks.source(incoming.source.channel, incoming.source.message, historyPartition(this.forum, ctx.ticket))
        )
          throw new Error('This Discord message already has a recorded version.');
      }
      if (actor.startsWith('swarm:') && !workerLauncher(this.db, this.forum, ctx.ticket, actor, task))
        throw new Error('The worker is outside its registered task post.');

      if (
        actor.startsWith('swarm:') &&
        request === actor.slice(6) + '-candidate' &&
        (task.state !== 'claimed' ||
          task.holder !== actor ||
          !this.db
            .query('SELECT 1 FROM board_worker_reviews WHERE implementer=? AND candidate IS NULL AND reviewer IS NULL')
            .get(actor.slice(6)))
      )
        throw new Error('The candidate no longer belongs to the current implementer.');
      if (text.length > 4000) throw new Error('Supply a message or file (up to 4000 characters)');
      const binding = { channel: task.channel, boundary: task.recordAfter, scope };
      const uploads = await replyInputs(
        this.store,
        [this.forum, ctx.ticket, actor, request],
        hash(JSON.stringify(input)),
        binding,
        files,
        limits
      );
      if (!text.trim() && !uploads.length && !incoming?.notices.length)
        throw new Error('Supply a message or file (up to 4000 characters)');
      const parent = incoming?.source.replyTo;
      const mapped =
        parent &&
        (this.db
          .query<{ native: string }, string[]>(
            `
          SELECT CAST(r.native_cursor AS TEXT) AS native FROM board_managed_replies p
          JOIN board_managed_requests r ON r.forum=p.forum AND r.ticket=p.ticket AND r.event=p.event
          WHERE p.forum=? AND p.ticket=? AND p.id=? AND p.post=? AND p.boundary=? AND p.message=? AND p.delivered=1 AND json_extract(r.command,'$.action')='post'
        `
          )
          .get(this.forum, ctx.ticket, id, task.channel!, task.recordAfter!, parent)?.native ??
          ctx.copies.find(
            (copy) =>
              copy.task === id &&
              copy.post === task.channel &&
              copy.boundary === task.recordAfter &&
              copy.message === parent
          )?.native);
      const command: ManagedReply = {
        action: 'post',
        ...(audit ? {audit} : {}),
        id,
        key: randomUUID(),
        root,
        ...(condition ? { after: condition } : {}),
        text,
        channel: task.channel,
        boundary: task.recordAfter,
        scope,
        ...(incoming ? { incoming: { ...incoming, parent: mapped || undefined } } : {}),
        files: []
      };
      for (const file of uploads)
        command.files.push(
          await stageReplyFile(
            this.store,
            this.forum,
            ctx.ticket,
            actor,
            file,
            ctx.native,
            ctx.writer,
            limits,
            incoming ? { secret: this.secret, source: incoming.source } : undefined
          )
        );
      if (!isDeepStrictEqual(scope, await authorize())) throw new Error('The evidence audience changed.');
      this.intent(ctx, actor, request, command, input);
      const res = await ctx.native.request(actor, '/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: command.key,
          after: command.after?.native,
          re: command.incoming?.parent ?? command.root,
          noSync: true,
          ...replyContent(command),
          attachments: command.files.map((f) => f.native)
        })
      });
      if (!(await this.reconcile(ctx)))
        throw new Error('The native reply was not committed (HTTP ' + res.status + ').');
      const accepted = this.prior<{ seq: number }>(ctx, actor, request, input);
      if (!accepted) throw new Error('Missing accepted reply.');
      return accepted;
    });
  }
  file(park: Park, id: string, seq: number, hash: string, scope: boolean) {
    return this.mounted(park, async (ctx) => {
      this.tasks.checkEvidence(
        id,
        seq,
        hash,
        scope,
        historyPartition(this.forum, ctx.ticket),
        this.previous(ctx.ticket, id)
      );
      const item = this.db
        .query<{ command: string; actor: string }, [string, string, string, number]>(
          `SELECT r.command,r.actor FROM board_managed_replies p
        JOIN board_managed_requests r ON r.forum=p.forum AND r.ticket=p.ticket AND r.event=p.event WHERE p.forum=? AND p.ticket=? AND p.id=? AND p.entry=?`
        )
        .get(this.forum, ctx.ticket, id, seq);
      const evidence =
        item ??
        this.db
          .query<{ command: string; actor: string }, [string, string, number]>(
            `
        SELECT r.command,r.actor FROM board_managed_requests r JOIN board_events e ON json_extract(e.fact,'$.nativeEvent')=r.event
        WHERE r.forum=? AND r.ticket=? AND e.seq=? AND json_extract(r.command,'$.action')='discord-edit'
      `
          )
          .get(this.forum, ctx.ticket, seq);
      if (evidence) {
        const command = JSON.parse(evidence.command) as ManagedReply | DiscordEdit;
        const file = command.files.find((f) => f.artifact.hash === hash)!;
        const upload = await verifiedNativeUpload(ctx.writer, ctx.native, file.native, () => evidence.actor);
        if (upload.digest !== hash || upload.name !== file.artifact.name || upload.bytes.length !== file.artifact.size)
          throw new Error('The native evidence differs from the saved entry.');
        return upload.bytes;
      }
      const bytes = this.store.artifactBlob(hash);
      if (!bytes) throw new Error('The saved evidence has expired');
      return bytes;
    });
  }
  async deliver(park: Park, edit: (task: Task) => Promise<void>, reply?: ReplySender) {
    const s = this.status(park.ticket);
    if (!s.requests && !s.pendingCards && !s.pendingReplies) return;
    return this.mounted(park, async (ctx) => {
      const row = this.db
        .query<
          { id: string },
          [string, string, number]
        >('SELECT id FROM board_managed_views WHERE forum=? AND ticket=? AND dirty=1 AND retry_at<=? ORDER BY retry_at,rowid LIMIT 1')
        .get(this.forum, ctx.ticket, Date.now());
      if (!row) return reply && deliverPendingReply(this.store, this.forum, ctx, this.limits, reply);
      const key = [this.forum, ctx.ticket, row.id] as const;
      try {
        await edit(await this.view(ctx, row.id));
        this.db
          .query('UPDATE board_managed_views SET dirty=0,attempts=0,retry_at=0 WHERE forum=? AND ticket=? AND id=?')
          .run(...key);
        return true;
      } catch (error) {
        this.db
          .query(
            'UPDATE board_managed_views SET attempts=attempts+1,retry_at=?+MIN(300000,1000*(1<<MIN(attempts,9))) WHERE forum=? AND ticket=? AND id=?'
          )
          .run(Date.now(), ...key);
        throw error;
      }
    });
  }
  reserve(park: Park, id: string, prepare: (task: Task, ticket: string, draining: boolean) => void) {
    return this.mounted(park, async (ctx) => {
      const task = await this.view(ctx, id);
      this.db.transaction(() => prepare(task, ctx.ticket, this.admission(ctx.ticket).draining)).immediate();
    });
  }
  control(park: Park, actor: string, request: string, command: Control, authorize?: () => Promise<void>) {
    return this.mounted(park, (ctx) => this.execute(ctx, actor, request, command, command, authorize));
  }
  private async execute(
    ctx: Access,
    actor: string,
    request: string,
    command: Control,
    input: unknown,
    authorize?: () => Promise<void>
  ) {
    await authorize?.();
    const prior = this.prior<Task>(ctx, actor, request, input);
    if (prior !== undefined) return prior;
    const task = await this.view(ctx, command.id),
      m = ctx.mappings.get(task.id)!;
    const epoch = task.epoch - m.sourceEpoch + m.upstreamEpoch;
    let body: object;
    switch (command.action) {
      case 'assign': {
        this.tasks.checkAssignment(task, actor, command);
        const fact = this.tasks.assignment(task, command.assignee);
        if (fact.assignee === (task.assignee ?? null)) {
          await authorize?.();
          return this.confirmUnchangedAssignee(ctx, actor, request, command, task, fact);
        }
        body = { for: fact.assignee ? nativeActor(this.profile(fact.assignee, task)) : null };
        break;
      }
      case 'unblock':
        if (
          task.owner !== actor ||
          task.state !== 'blocked' ||
          task.epoch !== command.epoch ||
          (command.expectedRevision !== undefined && command.expectedRevision !== task.holdRevision)
        )
          throw new Error('Only the creator can unblock the current question.');
        body = {};
        break;
      case 'cancel':
      case 'reopen':
        if (actor !== task.owner) throw new Error('Only the task creator can ' + command.action + ' it');
        if (
          (command.expectedEpoch !== undefined && command.expectedEpoch !== task.epoch) ||
          (command.expectedState !== undefined && command.expectedState !== task.state)
        )
          throw new Error('This task control is out of date');
        if (command.action === 'reopen' && task.state !== 'failed')
          throw new Error('Only a failed task can be reopened');
        if (['completed', 'canceled'].includes(task.state)) throw new Error('Task is ' + task.state);
        if (command.action === 'cancel' && (!command.reason?.trim() || command.reason.trim().length > 2000))
          throw new Error('Supply a reason of 1–2000 characters');
        body = command.action === 'cancel' ? { reason: command.reason!.trim() } : {};
        break;
      case 'claim': {
        const reservation = reservedWorker(this.db, this.forum, ctx.ticket, task.id);
        const admitted =
          reservation &&
          actor === 'swarm:' + reservation.id &&
          reservation.epoch === task.epoch + 1 &&
          reservation.request === request;
        if ((reservation || actor.startsWith('swarm:')) && !admitted)
          throw new Error('The task has a different worker reservation.');
        if (!admitted && this.admission(ctx.ticket).draining)
          throw new Error('Board is draining. New claims can start after an operator reopens it.');
        if (task.assignee && task.assignee !== actor) throw new Error('This task is assigned to another actor');
        if (task.state !== 'ready') throw new Error('Task is ' + task.state);
        if (command.expectedEpoch !== undefined && command.expectedEpoch !== task.epoch)
          throw new Error('This claim button is out of date');
        body = { token: command.token, lease: 900 };
        break;
      }
      default:
        if (
          task.state !== 'claimed' ||
          task.holder !== actor ||
          task.epoch !== command.epoch ||
          task.until! <= Date.now()
        )
          throw new Error('This claim is no longer yours');
        if (
          (command.action === 'fail' || command.action === 'ask') &&
          (!command.result?.trim() || command.result.trim().length > 2000)
        )
          throw new Error('Supply a reason of 1–2000 characters');
        if (command.action === 'complete' && (command.result ?? '').length > 2000)
          throw new Error('Task result exceeds 2000 characters');
        if (command.action === 'complete' && task.review && !isDeepStrictEqual(command.review, task.review))
          throw new Error('Complete the pending independent review with its original candidate.');
        if (command.review) verifiedReview(this.db, this.forum, ctx.ticket, actor, task, command.review);
        body = {
          epoch,
          token: command.token,
          ...(command.action === 'renew'
            ? { lease: 900 }
            : command.action === 'fail' || command.action === 'ask'
              ? { reason: command.result!.trim() }
              : command.action === 'complete'
                ? { result: command.result ?? '' }
                : {})
        };
    }
    await authorize?.();
    this.intent(ctx, actor, request, command, input);
    const who =
      command.action === 'assign'
        ? { actor }
        : isSettlement(command.action)
          ? this.leaseCaller(ctx, actor, task)
          : this.caller(actor, task);
    const response = await ctx.native.request(
      who.actor,
      '/tasks/' + m.upstream + '/' + (command.action === 'ask' ? 'block' : command.action),
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(who.profile ? { 'x-board-profile': who.profile } : {}) },
        body: JSON.stringify(body)
      }
    );
    const applied = await this.reconcile(ctx);
    if (!applied) throw new Error('The native writer did not commit this task control (HTTP ' + response.status + ').');
    return applied;
  }
  list(park: Park, after: number, filter: TaskFilter) {
    return this.mounted(park, async (ctx) => this.tasks.list(after, 100, filter, ctx.ticket));
  }
  ready(
    park: Park,
    actor: string,
    request: string,
    owners: string[],
    filter: TaskFilter,
    signal: AbortSignal,
    access?: (task: string) => Promise<boolean>
  ) {
    return this.mounted(park, async (ctx) => {
      const input = this.tasks.claimInput(owners, filter);
      const guard = async (id: string) => {
        signal.throwIfAborted();
        if (access && !(await access(id))) throw new Error('This assignment or its original forum post is unavailable');
        signal.throwIfAborted();
      };
      const prior = this.prior<Task>(ctx, actor, request, input);
      if (prior) {
        await guard(prior.id);
        return prior;
      }
      if (this.admission(ctx.ticket).draining)
        throw new Error('Board is draining. New claims can start after an operator reopens it.');
      let cursor = 0,
        rank = 0;
      for (;;) {
        signal.throwIfAborted();
        const candidates = this.tasks.readyPage(
          actor,
          owners,
          access ? { ...filter, assignee: actor } : filter,
          cursor,
          rank,
          100,
          ctx.ticket
        );
        for (const candidate of candidates) {
          cursor = candidate.cursor;
          rank = candidate.assignee ? 0 : 1;
          if (
            reservedWorker(this.db, this.forum, ctx.ticket, candidate.id) ||
            (access && !(await access(candidate.id)))
          )
            continue;
          const command = {
            action: 'claim' as const,
            id: candidate.id,
            token: claimCredential(this.secret, actor, candidate.id)
          };
          const task = await this.execute(ctx, actor, request, command, input, () => guard(candidate.id));
          await guard(task.id);
          return task;
        }
        if (candidates.length < 100) return;
      }
    });
  }
  async seal(ticket: string) {
    const park = writerHandoff(this.db, this.forum);
    if (park?.ticket !== ticket || !['native', 'sealed'].includes(park.state))
      throw new Error('Supply the active native writer ticket.');
    const where = paths(this.db, this.forum, park);
    if (park.state === 'sealed') return { ...park, stage: where.stage, writer: where.writer };
    return this.mounted(park, async () => {
      if (!this.admission(park.ticket).draining || this.leases(park.ticket).n)
        throw new Error('Drain native worker admission and finish or expire outstanding claims before sealing.');
      if (
        this.db
          .query('SELECT 1 FROM board_managed_cards WHERE forum=? AND ticket=? AND message IS NULL LIMIT 1')
          .get(this.forum, park.ticket)
      )
        throw new Error('Confirm the new Discord task cards before sealing.');
      if (this.status(park.ticket).pendingReplies)
        throw new Error('Confirm the Discord evidence deliveries before sealing.');
      if (
        hasNativeWorkers(this.db) &&
        this.db
          .query("SELECT 1 FROM board_workers WHERE forum=? AND ticket=? AND stage!='ended' LIMIT 1")
          .get(this.forum, ticket)
      )
        throw new Error('Finish the supervised workers before sealing.');
      const head = nativeCheckpoint(where.writer, undefined, auxiliaryVerifier(this.db, this.forum, park.ticket));
      return {
        ...this.db.transaction(() => transferWriter(this.db, this.forum, ticket, park.directory!, head)).immediate(),
        stage: where.stage,
        writer: where.writer
      };
    });
  }
}
