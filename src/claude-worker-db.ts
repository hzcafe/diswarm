import type { Database } from 'bun:sqlite';
import { z } from 'zod';
import { restartSettledMs } from './claude-query.js';
import { addColumns } from './sqlite-columns.js';
import { workerMarker, type WorkerSpec } from './swarm-provider.js';
import type { Item, Thread, Turn } from './types.js';
import type { WorkerTurnRequest } from './worker-launcher.js';

export interface WorkerRow { thread: string; worker: string; cwd: string; session: string; model: string | null; effort: string | null }
export interface TurnRow { turn: string; thread: string; client: string; status: Turn['status']; items: string; error: string | null;
  tokens: number; usdMicros: number; request: string | null; resumes: number; resumedAt: number | null }
/**
 * How many times in a row a turn that a bridge restart cut off is picked up again before it is reported as interrupted.
 * A turn that worked for a while after a pickup starts the count again, so a long task outlives any number of restarts.
 */
export const maxResumes = 2;
/** SQL for a turn that the next start still picks up. Its parameters are `maxResumes` and the time before which a pickup counts as settled. */
export const resumable = '(resumes < ? OR COALESCE(resumedAt, 9e18) <= ?)';

export function createWorkerTables(db: Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS claude_workers(thread TEXT PRIMARY KEY, worker TEXT NOT NULL UNIQUE, cwd TEXT NOT NULL, session TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS claude_worker_turns(turn TEXT PRIMARY KEY, thread TEXT NOT NULL, client TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL, items TEXT NOT NULL, error TEXT, at INTEGER NOT NULL);`);
  addColumns(db, 'claude_workers', { model: 'TEXT', effort: 'TEXT' });
  addColumns(db, 'claude_worker_turns', {
    tokens: 'INTEGER NOT NULL DEFAULT 0', usdMicros: 'INTEGER NOT NULL DEFAULT 0', request: 'TEXT', resumes: 'INTEGER NOT NULL DEFAULT 0', resumedAt: 'INTEGER',
  });
  // The Claude process of a running turn ended with the earlier bridge process. Its session and checkout remain,
  // so the turn is picked up again by `recover`.
  db.query("UPDATE claude_worker_turns SET status='interrupted', error='The bridge restarted during the turn.' WHERE status='inProgress' AND (request IS NULL OR NOT " + resumable + ')')
    .run(maxResumes, Date.now() - restartSettledMs);
}

const storedItem = z.custom<Item>(value => z.looseObject({ id: z.string(), type: z.string() }).safeParse(value).success);
const storedItems = z.array(storedItem);
const storedRequest = z.custom<WorkerTurnRequest>(value => z.looseObject({
  clientId: z.string(), text: z.string(), spec: z.looseObject({ id: z.string(), cwd: z.string() }), outputSchema: z.record(z.string(), z.unknown()),
}).safeParse(value).success);

export function turnItems(row: Pick<TurnRow, 'items'>): Item[] {
  return storedItems.parse(JSON.parse(row.items));
}

/** The user input item every stored turn starts with. */
export function turnInput(row: Pick<TurnRow, 'items'>): Item {
  const [user] = turnItems(row);
  if (!user) throw new Error('A stored worker turn has no input item.');
  return user;
}

export function turnRequest(row: Pick<TurnRow, 'request'>): WorkerTurnRequest {
  if (row.request === null) throw new Error('A stored worker turn has no request.');
  return storedRequest.parse(JSON.parse(row.request));
}

export function workerByThread(db: Database, thread: string): WorkerRow | undefined {
  return db.query<WorkerRow, [string]>('SELECT * FROM claude_workers WHERE thread=?').get(thread) ?? undefined;
}

export function workerBySpec(db: Database, spec: WorkerSpec): WorkerRow | undefined {
  return db.query<WorkerRow, [string]>('SELECT * FROM claude_workers WHERE worker=?').get(spec.id) ?? undefined;
}

export function threadUsage(db: Database, thread: string) {
  return db.query<{ tokens: number; usdMicros: number; turns: number }, [string]>(
    'SELECT TOTAL(tokens) tokens, TOTAL(usdMicros) usdMicros, COUNT(*) turns FROM claude_worker_turns WHERE thread=?').get(thread)
    ?? { tokens: 0, usdMicros: 0, turns: 0 };
}

export function workerThread(spec: WorkerSpec | undefined, row: WorkerRow, live: boolean): Thread {
  // A thread that does not belong to this spec fails the swarm's ownership check.
  const owned = spec && spec.id === row.worker && spec.cwd === row.cwd;
  return { id: row.thread, sessionId: row.session, cwd: row.cwd, threadSource: owned ? workerMarker(spec) : null, ephemeral: false,
    parentThreadId: null, name: spec && !spec.readOnly ? 'Claude worker' : 'Claude Review worker', status: { type: live ? 'active' : 'idle' },
    // The requested settings. Claude confirms the model when the turn starts, and the turn fails if it differs.
    ...(row.model ? { model: row.model, reasoningEffort: row.effort } : {}) };
}

/** True when the next start picks this turn up again. */
export function resumesAfterRestart(db: Database, turn: string): boolean {
  return !!db.query<{ turn: string }, [string, number, number]>("SELECT turn FROM claude_worker_turns WHERE turn=? AND status='inProgress' AND request IS NOT NULL AND " + resumable)
    .get(turn, maxResumes, Date.now() - restartSettledMs);
}

export function turnStatus(db: Database, turn: string) {
  return db.query<{ status: string }, [string]>('SELECT status FROM claude_worker_turns WHERE turn=?').get(turn)?.status;
}
