import { Database, SQLiteError } from 'bun:sqlite';
import { dirname, join } from 'node:path';
import type { MessageView } from '@vercel/board';
import { taskLog } from './board-journal.js';
import { hasTable } from './sqlite-columns.js';
import { historyIndex, latestAdmission, type nativeFactWriter } from './board-managed-history.js';
import { replyTables } from './board-managed-replies.js';
import type { ManagedUploads } from './board-managed-uploads.js';
import type { ManagedFile } from './board-recovered-files.js';
import type { BoardAuthority } from './board-authority.js';
import type { Mapping } from './board-task-stage.js';
import type { DiscussionCopy } from './board-task-discussion.js';
import type { Park } from './board-writer-park.js';
import { TaskViews, type BoardAdmission, type Task } from './board.js';
import type { WriterOptions } from './board-managed-writer-types.js';

const requestTables = `CREATE TABLE IF NOT EXISTS board_managed_requests (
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
        CREATE TABLE IF NOT EXISTS board_managed_alarms(forum TEXT,ticket TEXT,request TEXT,command TEXT NOT NULL,digest TEXT,PRIMARY KEY(forum,ticket,request));`;
const cardTables = `CREATE TABLE IF NOT EXISTS board_managed_cards(forum TEXT NOT NULL,ticket TEXT NOT NULL,id TEXT NOT NULL,
          channel TEXT NOT NULL,boundary TEXT NOT NULL,attempted INTEGER NOT NULL DEFAULT 0,message TEXT,payload TEXT,
          PRIMARY KEY(forum,ticket,id),UNIQUE(forum,ticket,channel));`;
const checkpointIndex =
  'CREATE INDEX IF NOT EXISTS board_managed_checkpoints ON board_managed_requests(forum,ticket,native_cursor) WHERE native_cursor IS NOT NULL';
// Databases transferred before worker routing kept card deliveries on their owner request rows.
const routedCards = `INSERT OR IGNORE INTO board_managed_views(forum,ticket,id,view,dirty,attempts,retry_at)
        SELECT forum,ticket,json_extract(response,'$.id'),response,
        (delivered=0 AND json_extract(response,'$.channel') IS NOT NULL),attempts,retry_at
        FROM board_managed_requests WHERE json_extract(response,'$.id') IS NOT NULL ORDER BY native_cursor DESC`;

export function present<T>(value: T | null | undefined, missing: string): T {
  if (value === null || value === undefined) throw new Error(missing);
  return value;
}

export class WriterCore {
  settled: Promise<void> = Promise.resolve();
  closed = false;
  private initialized = false;
  constructor(readonly options: WriterOptions) {}
  get store() {
    return this.options.store;
  }
  get tasks() {
    return this.options.tasks;
  }
  get secret() {
    return this.options.secret;
  }
  get limits() {
    return this.options.limits;
  }
  get db() {
    return this.options.store.db;
  }
  get forum() {
    return this.options.tasks.forum;
  }
  committed(tasks: readonly Task[]) {
    this.options.committed(tasks);
  }
  schema() {
    if (this.initialized) return;
    this.db
      .transaction(() => {
        const migrate = !hasTable(this.db, 'board_managed_views');
        this.db.exec(requestTables);
        this.db.exec(historyIndex);
        this.db.exec(replyTables);
        this.db.exec(cardTables);
        this.db.exec(checkpointIndex);
        if (migrate) this.db.query(routedCards).run();
      })
      .immediate();
    this.initialized = !this.db.inTransaction;
  }
  status(ticket: string) {
    this.schema();
    type Counts = { requests: number; replies: number; pendingCards: number; retryingCards: number };
    const { requests, replies, pendingCards, retryingCards } = present(this.db.query<Counts, { forum: string; ticket: string }>(`
      SELECT (SELECT COUNT(*) FROM board_managed_requests WHERE forum=$forum AND ticket=$ticket AND response IS NULL) AS requests,
        (SELECT COUNT(*) FROM board_managed_replies WHERE forum=$forum AND ticket=$ticket AND delivered=0) AS replies,
        COUNT(*) AS pendingCards, COUNT(*) FILTER (WHERE attempts>0) AS retryingCards
      FROM board_managed_views WHERE forum=$forum AND ticket=$ticket AND dirty=1
    `).get({ forum: this.forum, ticket }), 'The managed writer status is unavailable.');
    return { requests, ...(replies ? { pendingReplies: replies } : {}), pendingCards, retryingCards };
  }
  admission(ticket: string): BoardAdmission {
    this.schema();
    const row = latestAdmission(this.db, this.forum, ticket);
    return row ? JSON.parse(row.response) : this.tasks.admission();
  }
  leases(ticket: string) {
    this.schema();
    return present(this.db
      .query<
        { n: number; next: number | null },
        [string, string]
      >("SELECT COUNT(*) AS n,MIN(json_extract(view,'$.until')) AS next FROM board_managed_views WHERE forum=? AND ticket=? AND json_extract(view,'$.until') IS NOT NULL")
      .get(this.forum, ticket), 'The managed lease summary is unavailable.');
  }
  views(ticket: string) {
    this.schema();
    return new TaskViews(this.db, this.forum, ticket);
  }
}

export type Access = {
  core: WriterCore;
  tasks: TaskViews;
  uploads: ManagedUploads;
  partition: string;
  appendFact: ReturnType<typeof nativeFactWriter>;
  native: BoardAuthority;
  journal: Database;
  mappings: Map<string, Mapping>;
  byNative: Map<string, Mapping>;
  ticket: string;
  writer: string;
  baseline: number;
  nativeOrigin: string;
  copies: readonly DiscussionCopy[];
};

export function mappingOf(ctx: Access, id: string) {
  return present(ctx.mappings.get(id), 'The task has no native binding.');
}
export function upstreamOf(ctx: Access, id: string) {
  return mappingOf(ctx, id).upstream;
}

export async function readMessage(ctx: Access, actor: string, path: string, missing: string) {
  const response = await ctx.native.request(actor, path);
  if (!response.ok) throw new Error(missing);
  const { message }: { message: MessageView } = await response.json();
  return message;
}

export function journalBoundary(ctx: Access) {
  const row = ctx.journal.query<{ n: number }, [string]>('SELECT MAX(idx) AS n FROM a2_events WHERE session_id=?').get(taskLog);
  return present(row, 'The native journal is unavailable.').n;
}

export async function verifyEvidence(ctx: Access, actor: string, files: ManagedFile[]) {
  const mismatch = 'The native edit references different evidence from the Discord observation.';
  for (const { native, artifact, type } of files) {
    const saved = await ctx.uploads.read(actor, native, artifact, mismatch);
    if (saved.type !== type) throw new Error(mismatch);
  }
}

export function paths(db: Database, forum: string, park: Extract<Park, { directory: string }>) {
  if (!park.directory || !/^writer-[a-zA-Z0-9]+$/.test(park.directory) || !/^\d{1,20}$/.test(forum))
    {throw new Error('Invalid managed writer binding.');}
  const root = join(dirname(db.filename), 'board', 'task-writers', forum, park.directory);
  return { stage: join(root, 'stage'), writer: join(root, 'upstream'), lock: join(root, 'control.sqlite') };
}

// Each native request and its receipt share one exclusive writer, across bridge and operator processes.
// This lock is independent of the bridge database so unrelated Discord activity can commit during native I/O.
export async function exclusive<T>(file: string, work: () => Promise<T>) {
  using lock = new Database(file, { create: true });
  const deadline = performance.now() + 5000;
  for (;;) {
    try {
      lock.exec('BEGIN IMMEDIATE');
      break;
    } catch (error) {
      if (!(error instanceof SQLiteError) || error.code !== 'SQLITE_BUSY' || performance.now() >= deadline) throw error;
      await Bun.sleep(15);
    }
  }
  return await work();
}
