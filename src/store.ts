import { addColumns } from './sqlite-columns.js';
import { sha256Json } from './digest.js';
import { Database } from 'bun:sqlite';
import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { responseStates, storedApproval, type Binding, type Delivery, type GoalCardState, type InputImage, type Item, type ApprovalRequest, type SessionResponse, type TokenUsageSnapshot, type TurnState } from './types.js';
import { inputNotice, responseDelivery } from './render.js';

export interface Outgoing { key: string; channel: string; payload: string; message: string | null; attempts: number; revision: number; generation: number; partial: number; firstSendRevision: number | null }

export interface OutboxRow extends Outgoing {
  nextAttempt: number;
  pending: number;
  blocked: number;
  failure: string | null;
}
const deliveryVersion = 'key = ? AND channel = ? AND generation = ? AND revision = ?';
const pendingDelivery = deliveryVersion + ' AND pending = 1 AND blocked = 0';
const versionOf = ({ key, channel, generation, revision }: Outgoing) => [key, channel, generation, revision] as const;
export function outboxDelivery(db: Database, key: string, channel: string) {
  return db.query<OutboxRow & { delivered: number }, [string, string]>(`
    SELECT *, (pending=0 AND partial=0 AND blocked=0 AND failure IS NULL) AS delivered
    FROM outbox WHERE key=? AND channel=?`).get(key, channel);
}
export const retryDelay = (attempts: number) => Math.min(300_000, 1000 * 2 ** Math.min(attempts, 8));
export type ApprovalState = 'pending' | 'submitted' | 'uncertain' | 'resolved' | 'expired';
const openApprovalStates = "state IN ('pending', 'submitted', 'uncertain')";
export interface DiscordDecision { interaction: string; actor: string; action: string }
export type ApprovalChange = [state: Exclude<ApprovalState, 'pending'>] | [state: 'submitted', decision: DiscordDecision | undefined];
const endedResponseStates = Object.entries(responseStates).filter(([, state]) => state.phase === 'ended').map(([status]) => status);
const endedResponseReceipt = 'SELECT 1 FROM response_receipts WHERE responseKey = ? AND status IN (' + endedResponseStates.map(() => '?').join(',') + ')';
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
const sources = <S extends string>(table: Record<S, readonly S[]>, target: S) => (Object.keys(table) as S[]).filter(from => table[from].includes(target));
export type SteerStatus = 'Accepted' | 'Unconfirmed';
type PendingSteerTarget = { channelId: string; responseId: string } | {runSteer:true} | Delivery;
export interface Approval { token: string; epoch: string; rpcId: string; threadId: string; channel: string; packet: string; state: ApprovalState;
  reviewDelivery?: 'pending' | 'ready' | 'unavailable' }
export interface Input { id: string; threadId: string; text: string; images: string; state: InputState; queueId: string | null;
  source: string | null; retryUntil: number | null }

export class InputCapacityError extends Error {
  constructor() { super('Pending image storage is full'); }
}

function lockStateDirectory(path: string): Database {
  const lock = new Database(path, { create: true });
  try {
    chmodSync(path, 0o600);
    lock.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE');
    return lock;
  } catch (error) {
    lock.close();
    if ((error as { code?: string }).code === 'SQLITE_BUSY') throw new Error('Diswarm is already running in this state directory.');
    throw error;
  }
}

export class Store {
  readonly db: Database;
  private ownerLock?: Database;
  constructor(path: string, bridgeContext?: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new Database(path, { create: true, strict: true });
    try {
      if (bridgeContext !== undefined && path !== ':memory:') this.ownerLock = lockStateDirectory(`${path}.owner.sqlite`);
      if (path !== ':memory:') chmodSync(path, 0o600);
      this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL');
      this.db.transaction(() => {
        this.db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
        if (bridgeContext !== undefined) this.claimContext(bridgeContext);
        this.migrate();
      }).immediate();
    } catch (error) {
      try { this.db.close(); } finally { this.ownerLock?.close(); }
      throw error;
    }
  }
  private migrate(): void {
    this.db.exec(`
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
    `);
    addColumns(this.db, 'artifact_blobs', { retainUntil: 'INTEGER NOT NULL DEFAULT 0' });
    const outbox = addColumns(this.db, 'outbox', {
      generation: 'INTEGER NOT NULL DEFAULT 0', blocked: 'INTEGER NOT NULL DEFAULT 0', failure: 'TEXT',
      partial: 'INTEGER NOT NULL DEFAULT 0', firstSendRevision: 'INTEGER',
    });
    // The pending slice stays in rowid order for delivery and the earlier-message check.
    this.db.exec('CREATE INDEX IF NOT EXISTS outbox_pending ON outbox(pending) WHERE pending = 1 AND blocked = 0');
    // A legacy row without a delivery receipt could have used its nonce as early as revision 1.
    if (outbox.includes('firstSendRevision')) this.db.exec('UPDATE outbox SET firstSendRevision = 1 WHERE message IS NULL');
    addColumns(this.db, 'approvals', { reviewDelivery: "TEXT NOT NULL DEFAULT 'pending'" });
    const inputs = addColumns(this.db, 'inputs', { images: "TEXT NOT NULL DEFAULT '[]'", source: 'TEXT', retryUntil: 'INTEGER' });
    if (inputs.includes('source')) {this.db.exec(`UPDATE outbox
      SET payload = '{"content":"The message is saved for Codex.","card":{"title":"Message received"}}', pending = 1,
        revision = revision + 1, attempts = 0, nextAttempt = 0, blocked = 0, partial = 0, failure = NULL
      WHERE key LIKE 'input-media-retry:%' AND json_extract(payload, '$.card.title') = 'Media delayed'
        AND EXISTS (SELECT 1 FROM inputs WHERE inputs.id = substr(outbox.key, length('input-media-retry:') + 1))`);}
    for (const row of this.db.query<{ key: string; moveKey: string }, []>(`SELECT key, json_extract(value, '$.move.key') AS moveKey
      FROM meta WHERE key GLOB 'goal-card:*' AND json_extract(value, '$.move.key') IS NOT NULL`).all()) {
      this.db.query('DELETE FROM outbox WHERE key = ? AND message IS NULL').run(row.moveKey);
      this.revise(row.moveKey, { content: 'Run `/diswarm goal` to see the current goal.' });
      this.db.query("UPDATE meta SET value = json_remove(value, '$.move') WHERE key = ?").run(row.key);
    }
  }
  getMeta(key: string): string | null { return this.db.query<{ value: string }, [string]>('SELECT value FROM meta WHERE key = ?').get(key)?.value ?? null; }
  setMeta(key: string, value: string): void { this.db.query('INSERT OR REPLACE INTO meta VALUES (?, ?)').run(key, value); }
  artifactResult(id: string): string | undefined {
    return this.db.query<{ json: string }, [string]>('SELECT json FROM artifact_results WHERE id = ?').get(id)?.json;
  }
  saveArtifactResult(id: string, deliveryKey: string, json: string, hash: string | null = null): void {
    this.db.query('INSERT OR REPLACE INTO artifact_results VALUES (?, ?, ?, ?)').run(id, deliveryKey, hash, json);
  }
  artifactBlob(hash: string): Buffer | undefined {
    const row = this.db.query<{ content: Uint8Array }, [string]>('SELECT content FROM artifact_blobs WHERE hash = ?').get(hash);
    if (!row) return;
    this.db.query('UPDATE artifact_blobs SET touchedAt = ? WHERE hash = ?').run(Date.now(), hash);
    return Buffer.from(row.content);
  }
  private evictArtifact(before: number): boolean {
    const row = this.db.query<{ hash: string }, [number, number]>(`SELECT hash FROM artifact_blobs WHERE touchedAt < ? AND retainUntil <= ?
      AND hash NOT IN (SELECT r.hash FROM artifact_results r JOIN outbox o ON o.key = r.deliveryKey
        WHERE o.pending = 1 AND r.hash IS NOT NULL) ORDER BY touchedAt LIMIT 1`).get(before, Date.now());
    if (!row) return false;
    this.db.query('DELETE FROM artifact_blobs WHERE hash = ?').run(row.hash); return true;
  }
  pruneArtifacts(before: number): void { while (this.evictArtifact(before)) { /* Pending uploads remain pinned. */ } }
  saveArtifact(id: string, deliveryKey: string, json: string, hash: string, data: Buffer, maxBytes: number, retainUntil = 0): boolean {
    return this.db.transaction(() => {
      if (!this.db.query('SELECT 1 FROM artifact_blobs WHERE hash = ?').get(hash)) {
        const used = () => this.db.query<{ bytes: number }, []>('SELECT COALESCE(SUM(length(content)), 0) AS bytes FROM artifact_blobs').get()!.bytes;
        while (used() + data.length > maxBytes) if (!this.evictArtifact(Number.MAX_SAFE_INTEGER)) return false;
        this.db.query('INSERT INTO artifact_blobs(hash,content,touchedAt,retainUntil) VALUES (?,?,?,?)').run(hash, data, Date.now(), retainUntil);
      } else if (retainUntil) this.db.query('UPDATE artifact_blobs SET retainUntil=MAX(retainUntil,?) WHERE hash=?').run(retainUntil, hash);
      this.saveArtifactResult(id, deliveryKey, json, hash);
      return true;
    })();
  }
  tokenUsage(threadId: string): TokenUsageSnapshot | null {
    const value = this.getMeta(`token-usage:${threadId}`);
    return value ? JSON.parse(value) : null;
  }
  saveTokenUsage(threadId: string, usage: TokenUsageSnapshot): void { this.setMeta(`token-usage:${threadId}`, JSON.stringify(usage)); }
  goalCard(threadId: string): GoalCardState | null {
    const value = this.getMeta(`goal-card:${threadId}`);
    if (!value) return null;
    const legacySessionGoalKey = `goal:${threadId}`;
    // Cards saved before Claude goals had a budget and pause carried `limited` for the same agent.
    const { limited, ...state } = JSON.parse(value);
    return { deliveryKey: legacySessionGoalKey, ...state, ...(limited ? { selfChecked: true as const } : {}) };
  }
  messageId(key: string): string | null {
    return this.db.query<{ message: string | null }, [string]>('SELECT message FROM outbox WHERE key = ?').get(key)?.message ?? null;
  }
  publishGoal(binding: Binding, state: GoalCardState, delivery: Delivery | null,
    retired?: { key: string; delivery: Delivery }, replyId?: string): void {
    this.db.transaction(() => {
      if (retired) {
        const unsent = replyId && this.db.query('DELETE FROM outbox WHERE key = ? AND message IS NULL AND firstSendRevision IS NULL').run(retired.key).changes;
        if (!unsent) this.publishLatest(retired.key, binding.channelId, retired.delivery);
      }
      this.setMeta(`goal-card:${binding.threadId}`, JSON.stringify(state));
      if (!state.deliveryKey || !delivery) return;
      if (replyId) {
        this.db.query('INSERT INTO outbox (key, channel, payload, message, pending) VALUES (?, ?, ?, ?, 0)')
          .run(state.deliveryKey, binding.channelId, JSON.stringify(delivery), replyId);
      } else this.publishLatest(state.deliveryKey, binding.channelId, delivery);
    })();
  }
  private claimContext(context: string): void {
    const previous = this.getMeta('context');
    if (previous && previous !== context) throw new Error('This state directory belongs to a different Discord channel or Codex socket. Use a separate stateDir.');
    const legacyPid = !this.getMeta('pidUsesOwnerLock') && Number(this.getMeta('pid'));
    if (legacyPid) {
      try { process.kill(legacyPid, 0); throw new Error(`A legacy Discordex process may still own this state directory (PID ${legacyPid}). Stop the older bridge before upgrading.`); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
    }
    // Older binaries replace the PID row on startup, which removes the modern ownership marker.
    this.db.exec(`CREATE TRIGGER IF NOT EXISTS legacy_pid_claim AFTER INSERT ON meta WHEN NEW.key = 'pid'
      BEGIN DELETE FROM meta WHERE key = 'pidUsesOwnerLock'; END`);
    this.setMeta('context', context); this.setMeta('pid', String(process.pid));
    this.setMeta('pidUsesOwnerLock', '1');
  }
  bindings(): Binding[] { return this.db.query<{ json: string }, []>('SELECT json FROM bindings').all().map(row => JSON.parse(row.json)); }
  binding(id: string): Binding | undefined {
    const row = this.db.query<{ json: string }, [string]>('SELECT json FROM bindings WHERE threadId = ?').get(id);
    return row ? JSON.parse(row.json) : undefined;
  }
  byChannel(channelId: string): Binding | undefined {
    const rows = this.db.query<{ json: string }, [string]>('SELECT json FROM bindings WHERE channelId = ? ORDER BY rowid');
    for (const row of rows.iterate(channelId)) {
      const binding: Binding = JSON.parse(row.json);
      if (binding.channelId === channelId && !binding.parentThreadId) return binding;
    }
    return undefined;
  }
  saveBinding(binding: Binding): void {
    this.db.query('INSERT OR REPLACE INTO bindings VALUES (?, ?, ?)').run(binding.threadId, binding.channelId, JSON.stringify(binding));
  }
  replaceChannel(previous: string, replacement: string): void {
    this.db.transaction(() => {
      const bindings = this.bindings().filter(b => b.channelId === previous);
      const refresh = new Set<string>();
      const pending = this.db.query<{ key: string }, [string]>('SELECT key FROM outbox WHERE channel = ? AND pending = 1').all(previous);
      for (const { key } of pending) {
        if (!this.canRecreateDelivery(key)) this.db.query('UPDATE outbox SET pending = 0 WHERE key = ?').run(key);
      }
      for (const binding of bindings) {
        this.saveBinding({ ...binding, channelId: replacement });
        refresh.add(`attached:${binding.threadId}`);
        const goal = this.goalCard(binding.threadId);
        if (goal?.deliveryKey) refresh.add(goal.deliveryKey);
        const turns = this.db.query<{ turnId: string; json: string }, [string]>('SELECT turnId, json FROM turn_cards WHERE threadId = ?').all(binding.threadId);
        for (const turn of turns) {if ((JSON.parse(turn.json) as TurnState).turn.status === 'inProgress') {
          refresh.add(`turn:${binding.threadId}:${turn.turnId}`);
        }}
      }
      for (const approval of this.pendingApprovals()) if (approval.channel === previous) refresh.add(`approval:${approval.token}`);
      this.db.query("UPDATE approvals SET channel = ?, reviewDelivery = 'pending' WHERE channel = ?").run(replacement, previous);
      // Keep pending output and current controls, without replaying delivered history.
      this.db.query(`UPDATE outbox SET channel = ?, message = NULL, attempts = 0, nextAttempt = 0,
        revision = revision + 1, generation = generation + 1, firstSendRevision = NULL, blocked = 0, failure = NULL, partial = 0 WHERE channel = ?`).run(replacement, previous);
      for (const key of refresh) this.db.query('UPDATE outbox SET pending = 1 WHERE key = ? AND channel = ?').run(key, replacement);
      this.db.query('DELETE FROM meta WHERE key = ?').run(`inbox-cursor:${previous}`);
    })();
  }
  enqueue(key: string, channel: string, payload: Delivery): void {
    this.db.query('INSERT OR IGNORE INTO outbox (key, channel, payload) VALUES (?, ?, ?)').run(key, channel, JSON.stringify(payload));
  }
  readonly runSteerChanged = new EventTarget();
  beginSteer(id: string, binding: Binding, turnId: string, target: string | {runSteer:true}): boolean {
    return Boolean(this.db.query(`INSERT OR IGNORE INTO pending_steers (id,threadId,turnId,payload)
      SELECT ?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM outbox WHERE key IN (?,?))`)
      .run(id, binding.threadId, turnId, JSON.stringify(typeof target==='string' ? {channelId:binding.channelId,responseId:target} : target), `steer-reply:${id}`, `steer:${id}`).changes);
  }
  pendingSteer(id: string, threadId: string, turnId: string): boolean {
    return Boolean(this.db.query('SELECT 1 FROM pending_steers WHERE id = ? AND threadId = ? AND turnId = ?').get(id, threadId, turnId));
  }
  steerStatus(id: string): SteerStatus | undefined {
    const accepted = this.db.query('SELECT 1 FROM outbox WHERE key IN (?, ?)').get(`steer-reply:${id}`, `steer:${id}`);
    if (accepted) return 'Accepted';
    if (this.db.query('SELECT 1 FROM pending_steers WHERE id = ?').get(id)) return 'Unconfirmed';
  }
  confirmSteer(id: string, binding: Binding, turnId: string): void {
    if (!this.pendingSteer(id, binding.threadId, turnId)) return;
    const runChanged = this.db.transaction(() => {
      const row = this.db.query<{ payload: string }, [string, string, string]>(
        'DELETE FROM pending_steers WHERE id = ? AND threadId = ? AND turnId = ? RETURNING payload').get(id, binding.threadId, turnId);
      if (!row) return;
      const target: PendingSteerTarget = JSON.parse(row.payload);
      if ('runSteer' in target) {
        this.db.query("UPDATE board_run_steers SET outcome='Accepted', nextAttempt=0 WHERE id=? AND thread=? AND turn=? AND outcome='Unconfirmed'").run(id,binding.threadId,turnId);
        return true;
      }
      if ('responseId' in target) {
        this.db.query('INSERT OR IGNORE INTO outbox (key,channel,message,payload,pending) VALUES (?,?,?,?,?)')
          .run(`steer-reply:${id}`, target.channelId, target.responseId, JSON.stringify({ content: 'Accepted', interactionReceipt: true }), Number(target.channelId === binding.channelId));
      } else {
        this.enqueue(`steer:${id}`, binding.channelId, target);
      }
    })();
    if (runChanged) this.runSteerChanged.dispatchEvent(new Event('change'));
  }
  rejectSteer(id: string): void {
    this.db.query('DELETE FROM pending_steers WHERE id = ?').run(id);
  }
  steerReplyDelivered(id: string, messageId: string): void {
    this.db.query('UPDATE outbox SET pending = 0 WHERE key = ? AND message = ?').run(`steer-reply:${id}`, messageId);
  }
  revise(key: string, payload: Delivery): void {
    const json = JSON.stringify(payload);
    this.db.query('UPDATE outbox SET payload = ?, pending = 1, nextAttempt = 0, attempts = 0, blocked = 0, failure = NULL, partial = 0, revision = revision + 1 WHERE key = ? AND payload != ?').run(json, key, json);
  }
  /** Let a card that is waiting out its short edit cooldown be sent at once. A delivery backing off after a failure waits longer and is left alone. */
  skipEditCooldowns(): void {
    const now = Date.now();
    this.db.query('UPDATE outbox SET nextAttempt = 0 WHERE pending = 1 AND blocked = 0 AND attempts = 0 AND nextAttempt > ? AND nextAttempt <= ?').run(now, now + 1500);
  }
  outgoing(): Outgoing[] {
    return this.db.query<Outgoing, [number, number]>(`SELECT * FROM outbox AS o WHERE pending = 1 AND blocked = 0 AND nextAttempt <= ?
      AND NOT EXISTS (SELECT 1 FROM outbox AS prior WHERE prior.channel = o.channel AND prior.rowid < o.rowid
        AND prior.pending = 1 AND prior.blocked = 0 AND prior.partial = 0 AND prior.nextAttempt > ?
        AND (o.key NOT GLOB 'approval:*' OR prior.message IS NULL OR prior.attempts > 0))
      ORDER BY rowid LIMIT 50`).all(Date.now(), Date.now());
  }
  beginSend(row: Outgoing): number | undefined {
    return this.db.query<{ firstSendRevision: number }, [string, string, number, number]>(`UPDATE outbox
      SET firstSendRevision = COALESCE(firstSendRevision, revision)
      WHERE ${deliveryVersion} AND message IS NULL
      RETURNING firstSendRevision`).get(...versionOf(row))?.firstSendRevision;
  }
  rememberMessage(row: Outgoing, id: string): void {
    this.db.query('UPDATE outbox SET message = ? WHERE key = ? AND channel = ? AND generation = ?')
      .run(id, row.key, row.channel, row.generation);
  }
  restoreDelivery(key: string, channel: string, message: string, payload: Delivery): void {
    this.db.transaction(() => {
      this.db.query('INSERT INTO outbox(key,channel,message,payload,pending,firstSendRevision) VALUES(?,?,?,?,0,1)')
        .run(key, channel, message, JSON.stringify(payload));
      for (const { hash, name } of payload.artifacts ?? [])
        {this.saveArtifactResult(key + ':' + hash, key, JSON.stringify({ name }), hash);}
    })();
  }
  delivered(row: Outgoing, message: string, review?: Delivery['approvalReview'], retryAttachments = false): void {
    // A resolution may revise an approval while Discord's send is in flight.
    this.db.transaction(() => {
      const nextAttempt = retryAttachments ? this.retryAt(row) : /^(turn|goal|harness-reply):/.test(row.key) ? Date.now() + 1000 : 0;
      const saved = this.db.query(`UPDATE outbox SET pending=?1, partial=?1, attempts=?, nextAttempt=?, message=? WHERE ${pendingDelivery}`)
        .run(Number(retryAttachments), retryAttachments ? row.attempts + 1 : 0, nextAttempt, message, ...versionOf(row));
      if (!saved.changes) return this.rememberMessage(row, message);
      if (review && row.key === `approval:${review.token}`) {this.db.query(
        "UPDATE approvals SET reviewDelivery = ? WHERE token = ? AND channel = ? AND state = 'pending'"
      ).run(review.state, review.token, row.channel);}
    })();
  }
  private retryAt(row: Outgoing): number { return Date.now() + retryDelay(row.attempts); }
  retry(row: Outgoing): void {
    this.db.query(`UPDATE outbox SET attempts = attempts + 1, nextAttempt = ? WHERE ${deliveryVersion}`)
      .run(this.retryAt(row), ...versionOf(row));
  }
  blockDelivery(row: Outgoing, reason: string): boolean {
    return this.db.transaction(() => {
      const blocked = this.db.query(`UPDATE outbox SET blocked = 1, partial = 0, failure = ? WHERE ${pendingDelivery}`)
        .run(reason.slice(0, 1000), ...versionOf(row));
      if (!blocked.changes) return false;
      if (row.key.startsWith('approval:')) this.db.query("UPDATE approvals SET reviewDelivery = 'unavailable' WHERE token = ? AND state = 'pending'").run(row.key.slice('approval:'.length));
      return true;
    })();
  }
  blockedDeliveries(channel?: string): Outgoing[] {
    return channel ? this.db.query<Outgoing, [string]>('SELECT * FROM outbox WHERE blocked = 1 AND channel = ?').all(channel)
      : this.db.query<Outgoing, []>('SELECT * FROM outbox WHERE blocked = 1').all();
  }
  currentDelivery(row: Outgoing): boolean {
    return Boolean(this.db.query(`SELECT 1 FROM outbox WHERE ${pendingDelivery}`).get(...versionOf(row)));
  }
  private canRecreateDelivery(key: string): boolean {
    // An interaction response belongs to its original Discord thread.
    if (key.startsWith('steer-reply:')) return false;
    if (!key.startsWith('goal:')) return true;
    const threadId = key.split(':')[1]!;
    return this.goalCard(threadId)?.deliveryKey === key;
  }
  recreateMessage(row: Outgoing): void {
    this.db.transaction(() => {
      if (!this.canRecreateDelivery(row.key)) {
        this.db.query('UPDATE outbox SET message = NULL, pending = 0, generation = generation + 1 WHERE key = ? AND channel = ? AND generation = ?')
          .run(row.key, row.channel, row.generation);
        return;
      }
      const result = this.db.query(`UPDATE outbox SET message = NULL, pending = 1, attempts = 0, nextAttempt = 0,
        revision = revision + 1, generation = generation + 1, firstSendRevision = NULL, blocked = 0, failure = NULL, partial = 0 WHERE key = ? AND channel = ? AND generation = ?`)
        .run(row.key, row.channel, row.generation);
      if (result.changes && row.key.startsWith('approval:')) this.db.query("UPDATE approvals SET reviewDelivery = 'pending' WHERE token = ? AND state = 'pending'").run(row.key.slice('approval:'.length));
    })();
  }
  approval(token: string): Approval | undefined { return this.db.query<Approval, [string]>('SELECT * FROM approvals WHERE token = ?').get(token) ?? undefined; }
  pendingApprovals(...thread: [] | [threadId: string]): Approval[] {
    const scope = thread.length ? ' AND threadId = ?' : '';
    return this.db.query<Approval, typeof thread>(`SELECT * FROM approvals WHERE ${openApprovalStates}${scope} ORDER BY rowid`).all(...thread);
  }
  pendingApprovalTokens(threadId: string, turnId: string): string[] {
    return this.db.query<Pick<Approval, 'token'>, [string, string]>(`SELECT token FROM approvals WHERE ${openApprovalStates} AND threadId = ?
      AND json_type(packet, '$.params.turnId') = 'text' AND json_extract(packet, '$.params.turnId') = ? ORDER BY rowid`).all(threadId, turnId).map(a => a.token);
  }
  addApproval(epoch: string, packet: ApprovalRequest, channel: string): Approval {
    return this.db.transaction(() => this.recordApproval(epoch, packet, channel))();
  }
  private recordApproval(epoch: string, packet: ApprovalRequest, channel: string): Approval {
    const existing = this.resolveApproval(epoch, packet.id);
    if (existing) {
      // A fresh daemon replay is evidence the uncertain request is still pending.
      if (existing.state === 'uncertain') this.db.query("UPDATE approvals SET state = 'pending', reviewDelivery = 'pending' WHERE token = ?").run(existing.token);
      if (existing.state !== 'pending' && existing.state !== 'uncertain') return existing;
      const old = storedApproval(existing);
      // Replays can fill omitted review details. A different callback, scope or set of choices is a different request.
      const fields = Object.entries(packet.params).filter(([, value]) => value != null);
      const enrichable = ['command', 'cwd', 'discordexDiff', 'permissions'];
      const changed = old.method !== packet.method || existing.channel !== channel || fields.some(([key, value]) =>
        (old.params[key] != null || !enrichable.includes(key))
        && JSON.stringify(old.params[key]) !== JSON.stringify(value))
        || Object.keys(old.params).some(key => !enrichable.includes(key) && old.params[key] != null && packet.params[key] == null);
      if (!changed) {
        for (const [key, value] of fields) old.params[key] ??= value;
        this.updateApprovalPacket(existing.token, old);
        return this.approval(existing.token)!;
      }
      this.db.query("UPDATE approvals SET state='expired', epoch=? WHERE token=?").run('superseded:' + existing.token, existing.token);
    }
    const token = crypto.randomUUID();
    this.db.query('INSERT INTO approvals (token, epoch, rpcId, threadId, channel, packet) VALUES (?, ?, ?, ?, ?, ?)')
      .run(token, epoch, JSON.stringify(packet.id), packet.params.threadId, channel, JSON.stringify(packet));
    return this.approval(token)!;
  }
  updateApprovalPacket(token: string, packet: ApprovalRequest): boolean {
    const json = JSON.stringify(packet);
    return this.db.query("UPDATE approvals SET packet = ?, reviewDelivery = 'pending' WHERE token = ? AND state = 'pending' AND packet != ?").run(json, token, json).changes > 0;
  }
  approvalState(token: string, ...[state, decision]: ApprovalChange): boolean {
    const from = sources<ApprovalState>(approvalTransitions, state);
    const move = () => this.db.query(`UPDATE approvals SET state=? WHERE token=? AND state IN (${from.map(() => '?').join(',')})
      AND NOT EXISTS (SELECT 1 FROM discord_approval_decisions WHERE interaction=?)`)
      .run(state, token, ...from, decision?.interaction ?? null).changes > 0;
    if (!decision) return move();
    return this.db.transaction(() => {
      if (!move()) return false;
      if (state !== 'submitted') throw new Error('A Discord decision must submit a pending approval');
      this.db.query('INSERT INTO discord_approval_decisions(interaction,token,actor,action,at) VALUES (?,?,?,?,?)')
        .run(decision.interaction, token, decision.actor, decision.action, Date.now());
      return true;
    }).immediate();
  }
  resolveApproval(epoch: string, rpcId: unknown): Approval | undefined {
    return this.db.query<Approval, [string, string]>('SELECT * FROM approvals WHERE epoch = ? AND rpcId = ?').get(epoch, JSON.stringify(rpcId)) ?? undefined;
  }
  hasInput(id: string, threadId?: string): boolean {
    return threadId === undefined
      ? Boolean(this.db.query('SELECT 1 FROM inputs WHERE id = ?').get(id))
      : Boolean(this.db.query('SELECT 1 FROM inputs WHERE id = ? AND threadId = ?').get(id, threadId));
  }
  input(id: string): Input | undefined { return this.db.query<Input, [string]>('SELECT * FROM inputs WHERE id = ?').get(id) ?? undefined; }
  requireOfferedInput(id: string, threadId: string): void {
    const offered = this.db.query("SELECT 1 FROM inputs WHERE id = ? AND threadId = ? AND state IN ('queued','unknown','delivered','submitting')").get(id, threadId);
    if (!offered) throw new Error('This message was not offered to this session.');
  }
  inputPreparation(id: string) {
    return this.db.query<Pick<Input, 'state' | 'source' | 'retryUntil' | 'threadId'>, [string]>(
      'SELECT state, source, retryUntil, threadId FROM inputs WHERE id = ?').get(id);
  }
  pendingInputs(threadId?: string): Input[] {
    return threadId
      ? this.db.query<Input, [string]>("SELECT * FROM inputs WHERE threadId = ? AND state != 'delivered' ORDER BY rowid").all(threadId)
      : this.db.query<Input, []>("SELECT * FROM inputs WHERE state != 'delivered' ORDER BY rowid").all();
  }
  readyInputs(threadId: string): Input[] {
    return this.db.query<Input, [string, string]>(`SELECT * FROM inputs WHERE threadId = ? AND state != 'delivered'
      AND rowid < COALESCE((SELECT MIN(rowid) FROM inputs WHERE threadId = ? AND state = 'preparing'), 9223372036854775807)
      ORDER BY rowid`).all(threadId, threadId);
  }
  reserveInput(id: string, threadId: string, source: string): void {
    this.db.query("INSERT OR IGNORE INTO inputs (id,threadId,text,state,source) VALUES (?,?,'','preparing',?)").run(id, threadId, source);
  }
  preparingInputIds(threadId: string): string[] {
    return this.db.query<{ id: string }, [string]>("SELECT id FROM inputs WHERE threadId = ? AND state = 'preparing' ORDER BY rowid")
      .all(threadId).map(row => row.id);
  }
  dropPreparingInput(id: string): void {
    this.db.transaction(() => {
      if (this.db.query("DELETE FROM inputs WHERE id = ? AND state = 'preparing'").run(id).changes) {
        this.revise(`input-media-retry:${id}`, { content: 'This message was skipped because the sender no longer has access.' });
      }
    })();
  }
  delayInput(id: string, channel: string, deadline: number, notice: Delivery): void {
    this.db.transaction(() => {
      const updated = this.db.query("UPDATE inputs SET retryUntil = ? WHERE id = ? AND state = 'preparing' AND retryUntil IS NULL").run(deadline, id);
      if (updated.changes) this.enqueue(`input-media-retry:${id}`, channel, notice);
    })();
  }
  addInput(id: string, threadId: string, text: string, images: InputImage[] = []): boolean {
    return this.db.transaction(() => {
      const prior = this.inputPreparation(id);
      if (prior && (prior.state !== 'preparing' || prior.threadId !== threadId)) return false;
      const encoded = JSON.stringify(images);
      if (images.length) {
        const used = this.db.query<{ bytes: number }, []>('SELECT COALESCE(SUM(length(images)), 0) AS bytes FROM inputs WHERE images != \'[]\'').get()!.bytes;
        if (used + encoded.length > 128 * 1024 * 1024) throw new InputCapacityError();
      }
      if (prior) {return this.db.query("UPDATE inputs SET text = ?, images = ?, state = 'new', source = NULL, retryUntil = NULL WHERE id = ? AND state = 'preparing'")
        .run(text, encoded, id).changes > 0;}
      return this.db.query('INSERT INTO inputs (id, threadId, text, images) VALUES (?, ?, ?, ?)').run(id, threadId, text, encoded).changes > 0;
    })();
  }
  inputs(threadId?: string): Input[] {
    return threadId
      ? this.db.query<Input, [string]>('SELECT * FROM inputs WHERE threadId = ? ORDER BY rowid').all(threadId)
      : this.db.query<Input, []>('SELECT * FROM inputs ORDER BY rowid').all();
  }
  /** Move an input along `inputTransitions`. Returns false, changing nothing, for a move the table does not allow. */
  inputState(id: string, state: InputState, queueId: string | null = null, retainPreviews = false): boolean {
    const from = sources<InputState>(inputTransitions, state);
    return this.db.transaction(() => {
      if (state === 'delivered') {this.db.query(`UPDATE inbound_media SET retainedAt = ? WHERE hash IN
        (SELECT hash FROM inbound_media_refs WHERE inputId = ?) AND EXISTS
        (SELECT 1 FROM inputs WHERE id = ? AND state != 'delivered')`).run(Date.now(), id, id);}
      return this.db.query(`UPDATE inputs SET state = ?, queueId = COALESCE(?, queueId),
        images = CASE WHEN ? THEN '[]' ELSE images END WHERE id = ? AND state IN (${from.map(() => '?').join(',')})`)
        .run(state, queueId, state === 'delivered' && !retainPreviews, id, ...from).changes > 0;
    })();
  }
  uncertainInput(id: string, channel: string, agent: string): void {
    this.db.transaction(() => {
      this.inputState(id, 'unknown');
      this.enqueue('uncertain:' + id, channel, inputNotice(id, `Could not confirm that ${agent} received this message. It may already have acted on it. Check its latest reply before sending it again.`));
    })();
  }
  confirmInput(id: string, turnId?: string): void {
    this.db.transaction(() => {
      this.inputState(id, 'delivered');
      if (turnId !== undefined) this.bindInputMediaTurn(id, turnId);
      this.revise('uncertain:' + id, inputNotice(id, 'Delivery of this message is confirmed. No need to resend it.'));
    })();
  }
  bindInputMediaTurn(id: string, turnId: string): void {
    this.db.query('UPDATE inbound_media_refs SET turnId = COALESCE(turnId, ?) WHERE inputId = ?').run(turnId, id);
  }
  saveItem(threadId: string, item: Item): void { this.db.query('INSERT OR REPLACE INTO items VALUES (?, ?, ?)').run(threadId, item.id, JSON.stringify(item)); }
  item(threadId: string, itemId: string): Item | undefined {
    const row = this.db.query<{ json: string }, [string, string]>('SELECT json FROM items WHERE threadId = ? AND itemId = ?').get(threadId, itemId);
    return row ? JSON.parse(row.json) : undefined;
  }
  turnState(threadId: string, turnId: string): TurnState | undefined {
    const row = this.db.query<{ json: string }, [string, string]>('SELECT json FROM turn_cards WHERE threadId = ? AND turnId = ?').get(threadId, turnId);
    return row ? JSON.parse(row.json) : undefined;
  }
  publishTurn(binding: Binding, state: TurnState, response: SessionResponse | Delivery): void {
    this.db.transaction(() => {
      this.db.query('INSERT OR REPLACE INTO turn_cards VALUES (?, ?, ?)').run(binding.threadId, state.turn.id, JSON.stringify(state));
      if ('content' in response) this.publishLatest(`turn:${binding.threadId}:${state.turn.id}`, binding.channelId, response);
      else this.publishResponse(binding, { turnId: state.turn.id }, response);
    })();
  }
  /**
   * A card keyed by `messageId` answers one Discord input and confirms its delivery. Its updates
   * are deduplicated by content unless `repeatProgress` is set, which lets the same working or
   * waiting text show again, such as returning to "Working…" after an approval.
   */
  publishResponse(binding: Binding, source: { turnId: string } | { messageId: string }, response: SessionResponse, repeatProgress = false): void {
    const key = 'turnId' in source ? `turn:${binding.threadId}:${source.turnId}` : 'harness-reply:' + source.messageId;
    const { phase } = responseStates[response.status];
    this.db.transaction(() => {
      if ('messageId' in source) this.requireOfferedInput(source.messageId, binding.threadId);
      if (phase !== 'ended' && this.db.query(endedResponseReceipt).get(key, ...endedResponseStates)) return;
      if ('messageId' in source) {
        const digest = sha256Json([response.text, response.model?.name, response.model?.effort, response.error]);
        if (!(repeatProgress && phase !== 'ended') && !this.recordResponse(key, response.status, digest)) return;
        const id = source.messageId;
        this.inputState(id, 'delivered', null, phase === 'running');
        this.revise('uncertain:' + id, inputNotice(id, 'The session replied to this message.'));
      } else if (phase === 'ended') {
        this.recordResponse(key, response.status, '');
      }
      this.publishLatest(key, binding.channelId, responseDelivery(binding, response));
    })();
  }
  /** Let a turn that was reported as failed or interrupted, and is now being continued, show its progress and answer on the same card. */
  reopenResponse(messageId: string): void {
    this.db.query("DELETE FROM response_receipts WHERE responseKey = ? AND status IN ('failed','interrupted')").run('harness-reply:' + messageId);
  }
  private recordResponse(key: string, status: SessionResponse['status'], digest: string): boolean {
    return !!this.db.query('INSERT OR IGNORE INTO response_receipts (responseKey,status,digest) VALUES (?,?,?)').run(key, status, digest).changes;
  }
  private publishLatest(key: string, channelId: string, delivery: Delivery): void {
    // Coalesce edits without resetting rate-limit cooldowns or failure backoff.
    this.db.query(`INSERT INTO outbox (key, channel, payload) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET payload = excluded.payload, pending = 1, revision = outbox.revision + 1,
        nextAttempt = CASE WHEN outbox.blocked = 1 OR outbox.partial = 1 THEN 0 ELSE outbox.nextAttempt END,
        attempts = CASE WHEN outbox.partial = 1 THEN 0 ELSE outbox.attempts END, blocked = 0, failure = NULL, partial = 0
      WHERE outbox.payload != excluded.payload`)
      .run(key, channelId, JSON.stringify(delivery));
  }
  close(): void {
    try {
      if (this.ownerLock) this.db.exec("DELETE FROM meta WHERE key IN ('pid', 'pidUsesOwnerLock')");
    } finally {
      try { this.db.close(); } finally {
        this.ownerLock?.close();
        this.ownerLock = undefined;
      }
    }
  }
}
