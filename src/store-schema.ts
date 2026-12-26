import { addColumns } from './sqlite-columns.js';
import { Database } from 'bun:sqlite';
import { chmodSync } from 'node:fs';
import { responseStates, type Delivery } from './types.js';

export interface Outgoing { key: string; channel: string; payload: string; message: string | null; attempts: number; revision: number; generation: number; partial: number; firstSendRevision: number | null }

export interface OutboxRow extends Outgoing {
  nextAttempt: number;
  pending: number;
  blocked: number;
  failure: string | null;
}
export const deliveryVersion = 'key = ? AND channel = ? AND generation = ? AND revision = ?';
export const pendingDelivery = deliveryVersion + ' AND pending = 1 AND blocked = 0';
export const versionOf = ({ key, channel, generation, revision }: Outgoing) => [key, channel, generation, revision] as const;
export function outboxDelivery(db: Database, key: string, channel: string) {
  return db.query<OutboxRow & { delivered: number }, [string, string]>(`
    SELECT *, (pending=0 AND partial=0 AND blocked=0 AND failure IS NULL) AS delivered
    FROM outbox WHERE key=? AND channel=?`).get(key, channel);
}
export const retryDelay = (attempts: number) => Math.min(300_000, 1000 * 2 ** Math.min(attempts, 8));
export type ApprovalState = 'pending' | 'submitted' | 'uncertain' | 'resolved' | 'expired';
export const openApprovalStates = "state IN ('pending', 'submitted', 'uncertain')";
export interface DiscordDecision { interaction: string; actor: string; action: string }
export type ApprovalChange = [state: Exclude<ApprovalState, 'pending'>] | [state: 'submitted', decision: DiscordDecision | undefined];
export const endedResponseStates = Object.entries(responseStates).filter(([, state]) => state.phase === 'ended').map(([status]) => status);
export const endedResponseReceipt = 'SELECT 1 FROM response_receipts WHERE responseKey = ? AND status IN (' + endedResponseStates.map(() => '?').join(',') + ')';
export type InputState = 'preparing' | 'new' | 'submitting' | 'unknown' | 'queued' | 'delivered';
/**
 * Where an approval may go from each state. `resolved` and `expired` are final. An uncertain
 * decision returns to `pending` only when the agent replays the same request (`addApproval`).
 */
export const approvalTransitions = {
  pending: ['submitted', 'resolved', 'expired'],
  submitted: ['uncertain', 'resolved', 'expired'],
  uncertain: ['pending', 'resolved', 'expired'],
  resolved: [],
  expired: [],
} as const satisfies Record<ApprovalState, readonly ApprovalState[]>;
/** Where a Discord input may go from each state. Replaying an input whose delivery is `unknown` could run the instruction twice. */
export const inputTransitions = {
  preparing: ['new'],
  new: ['submitting', 'queued', 'delivered'],
  submitting: ['queued', 'unknown', 'delivered'],
  queued: ['queued', 'unknown', 'delivered'],
  unknown: ['unknown', 'queued', 'delivered'],
  delivered: ['delivered'],
} as const satisfies Record<InputState, readonly InputState[]>;
export function sources<S extends string>(table: Record<S, readonly S[]>, target: S): S[] {
  const known = (key: string): key is S => Object.hasOwn(table, key);
  return Object.keys(table).filter(known).filter(from => table[from].includes(target));
}
export type SteerStatus = 'Accepted' | 'Unconfirmed';
export type PendingSteerTarget = { channelId: string; responseId: string } | {runSteer:true} | Delivery;
export interface Approval { token: string; epoch: string; rpcId: string; threadId: string; channel: string; packet: string; state: ApprovalState;
  reviewDelivery?: 'pending' | 'ready' | 'unavailable' }
export interface Input { id: string; threadId: string; text: string; images: string; state: InputState; queueId: string | null;
  source: string | null; retryUntil: number | null }

export class InputCapacityError extends Error {
  constructor() { super('Pending image storage is full'); }
}

export const errorCode = (error: unknown) => error instanceof Error && 'code' in error ? error.code : undefined;

export function lockStateDirectory(path: string): Database {
  const lock = new Database(path, { create: true });
  try {
    chmodSync(path, 0o600);
    lock.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE');
    return lock;
  } catch (error) {
    lock.close();
    if (errorCode(error) === 'SQLITE_BUSY') throw new Error('Diswarm is already running in this state directory.', { cause: error });
    throw error;
  }
}

const tables = `
  CREATE TABLE IF NOT EXISTS bindings (threadId TEXT PRIMARY KEY, channelId TEXT NOT NULL, json TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS bindings_channel ON bindings(channelId);
  CREATE TABLE IF NOT EXISTS outbox (
    key TEXT PRIMARY KEY, channel TEXT NOT NULL, payload TEXT NOT NULL, message TEXT,
    pending INTEGER NOT NULL DEFAULT 1, attempts INTEGER NOT NULL DEFAULT 0,
    nextAttempt INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 1,
    generation INTEGER NOT NULL DEFAULT 0, firstSendRevision INTEGER
  );
  CREATE TABLE IF NOT EXISTS approvals (
    token TEXT PRIMARY KEY, epoch TEXT NOT NULL, rpcId TEXT NOT NULL, threadId TEXT NOT NULL,
    channel TEXT NOT NULL, packet TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending',
    UNIQUE(epoch, rpcId)
  );
  CREATE INDEX IF NOT EXISTS approvals_open_by_thread ON approvals(threadId) WHERE ${openApprovalStates};
  CREATE TABLE IF NOT EXISTS discord_approval_decisions (
    interaction TEXT PRIMARY KEY, token TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS discord_decisions_by_prompt ON discord_approval_decisions(token);
  CREATE TABLE IF NOT EXISTS inputs (
    id TEXT PRIMARY KEY, threadId TEXT NOT NULL, text TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'new', queueId TEXT
  );
  CREATE INDEX IF NOT EXISTS inputs_pending ON inputs(threadId) WHERE state != 'delivered';
  CREATE INDEX IF NOT EXISTS inputs_preparing ON inputs(threadId) WHERE state = 'preparing';
  CREATE INDEX IF NOT EXISTS inputs_session_sequence ON inputs(threadId, length(id), id);
  CREATE TABLE IF NOT EXISTS usage_continuations (
    threadId TEXT PRIMARY KEY, inputId TEXT NOT NULL, owner TEXT NOT NULL, cwd TEXT NOT NULL,
    channelId TEXT NOT NULL, cursor TEXT NOT NULL, token TEXT NOT NULL UNIQUE, resetsAt INTEGER NOT NULL,
    attempt INTEGER NOT NULL, phase TEXT NOT NULL CHECK (phase IN ('waiting','dispatched'))
  );
  CREATE TABLE IF NOT EXISTS response_receipts (
    responseKey TEXT NOT NULL, status TEXT NOT NULL, digest TEXT NOT NULL,
    PRIMARY KEY(responseKey, status, digest)
  );
  CREATE TABLE IF NOT EXISTS pending_steers (
    id TEXT PRIMARY KEY, threadId TEXT NOT NULL, turnId TEXT NOT NULL, payload TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS items (threadId TEXT, itemId TEXT, json TEXT, PRIMARY KEY(threadId, itemId));
  CREATE TABLE IF NOT EXISTS turn_cards (threadId TEXT, turnId TEXT, json TEXT NOT NULL, PRIMARY KEY(threadId, turnId));
  CREATE TABLE IF NOT EXISTS artifact_results (id TEXT PRIMARY KEY, deliveryKey TEXT NOT NULL, hash TEXT, json TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS artifact_result_delivery ON artifact_results(deliveryKey);
  CREATE TABLE IF NOT EXISTS artifact_blobs (hash TEXT PRIMARY KEY, content BLOB NOT NULL, touchedAt INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS inbound_media (hash TEXT PRIMARY KEY, extension TEXT NOT NULL, bytes INTEGER NOT NULL, retainedAt INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS inbound_media_refs (inputId TEXT, sourceKey TEXT, hash TEXT NOT NULL, turnId TEXT,
    PRIMARY KEY(inputId, sourceKey));
  CREATE INDEX IF NOT EXISTS inbound_media_retention ON inbound_media(retainedAt);
  CREATE INDEX IF NOT EXISTS inbound_media_refs_hash ON inbound_media_refs(hash);
`;

/** Bring an older state database up to the current tables and columns. `revise` replaces a delivery's payload. */
export function migrate(db: Database, revise: (key: string, payload: Delivery) => void): void {
  db.exec(tables);
  addColumns(db, 'artifact_blobs', { retainUntil: 'INTEGER NOT NULL DEFAULT 0' });
  const outbox = addColumns(db, 'outbox', {
    generation: 'INTEGER NOT NULL DEFAULT 0', blocked: 'INTEGER NOT NULL DEFAULT 0', failure: 'TEXT',
    partial: 'INTEGER NOT NULL DEFAULT 0', firstSendRevision: 'INTEGER',
  });
  // The pending slice stays in rowid order for delivery and the earlier-message check.
  db.exec('CREATE INDEX IF NOT EXISTS outbox_pending ON outbox(pending) WHERE pending = 1 AND blocked = 0');
  // A legacy row without a delivery receipt could have used its nonce as early as revision 1.
  if (outbox.includes('firstSendRevision')) db.exec('UPDATE outbox SET firstSendRevision = 1 WHERE message IS NULL');
  addColumns(db, 'approvals', { reviewDelivery: "TEXT NOT NULL DEFAULT 'pending'" });
  const inputs = addColumns(db, 'inputs', { images: "TEXT NOT NULL DEFAULT '[]'", source: 'TEXT', retryUntil: 'INTEGER' });
  if (inputs.includes('source')) {db.exec(`UPDATE outbox
    SET payload = '{"content":"The message is saved for Codex.","card":{"title":"Message received"}}', pending = 1,
      revision = revision + 1, attempts = 0, nextAttempt = 0, blocked = 0, partial = 0, failure = NULL
    WHERE key LIKE 'input-media-retry:%' AND json_extract(payload, '$.card.title') = 'Media delayed'
      AND EXISTS (SELECT 1 FROM inputs WHERE inputs.id = substr(outbox.key, length('input-media-retry:') + 1))`);}
  for (const row of db.query<{ key: string; moveKey: string }, []>(`SELECT key, json_extract(value, '$.move.key') AS moveKey
    FROM meta WHERE key GLOB 'goal-card:*' AND json_extract(value, '$.move.key') IS NOT NULL`).all()) {
    db.query('DELETE FROM outbox WHERE key = ? AND message IS NULL').run(row.moveKey);
    revise(row.moveKey, { content: 'Run `/diswarm goal` to see the current goal.' });
    db.query("UPDATE meta SET value = json_remove(value, '$.move') WHERE key = ?").run(row.key);
  }
}
