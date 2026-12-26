import { Database } from 'bun:sqlite';
import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Binding, Delivery, GoalCardState, TokenUsageSnapshot } from './types.js';
import {
  deliveryVersion, errorCode, lockStateDirectory, migrate, pendingDelivery, retryDelay, versionOf, type Outgoing,
} from './store-schema.js';

/** One artifact to keep for a delivery, and the most bytes the blob cache may then hold. `retainUntil` pins it until then. */
export interface StoredArtifact {
  id: string; deliveryKey: string; json: string; hash: string; data: Buffer; maxBytes: number; retainUntil?: number;
}
/** A goal card that replaced an earlier card, and the Discord reply the new card already went out as. */
export interface GoalChange { retired?: { key: string; delivery: Delivery }; replyId?: string }

/** The state database, its ownership, and the outbox of Discord deliveries. */
export class OutboxStore {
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
        migrate(this.db, (key, payload) => this.revise(key, payload));
      }).immediate();
    } catch (error) {
      try { this.db.close(); } finally { this.ownerLock?.close(); }
      throw error;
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
    if (!row) return undefined;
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
  private blobBytes(): number {
    return this.db.query<{ bytes: number }, []>('SELECT COALESCE(SUM(length(content)), 0) AS bytes FROM artifact_blobs').get()?.bytes ?? 0;
  }
  saveArtifact(artifact: StoredArtifact): boolean {
    const { id, deliveryKey, json, hash, data, maxBytes, retainUntil = 0 } = artifact;
    return this.db.transaction(() => {
      if (!this.db.query('SELECT 1 FROM artifact_blobs WHERE hash = ?').get(hash)) {
        while (this.blobBytes() + data.length > maxBytes) if (!this.evictArtifact(Number.MAX_SAFE_INTEGER)) return false;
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
  publishGoal(binding: Binding, state: GoalCardState, delivery: Delivery | null, change: GoalChange = {}): void {
    const { retired, replyId } = change;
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
      catch (error) { if (errorCode(error) !== 'ESRCH') throw error; }
    }
    // Older binaries replace the PID row on startup, which removes the modern ownership marker.
    this.db.exec(`CREATE TRIGGER IF NOT EXISTS legacy_pid_claim AFTER INSERT ON meta WHEN NEW.key = 'pid'
      BEGIN DELETE FROM meta WHERE key = 'pidUsesOwnerLock'; END`);
    this.setMeta('context', context); this.setMeta('pid', String(process.pid));
    this.setMeta('pidUsesOwnerLock', '1');
  }
  enqueue(key: string, channel: string, payload: Delivery): void {
    this.db.query('INSERT OR IGNORE INTO outbox (key, channel, payload) VALUES (?, ?, ?)').run(key, channel, JSON.stringify(payload));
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
  protected canRecreateDelivery(key: string): boolean {
    // An interaction response belongs to its original Discord thread.
    if (key.startsWith('steer-reply:')) return false;
    if (!key.startsWith('goal:')) return true;
    const [, threadId = ''] = key.split(':');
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
  protected publishLatest(key: string, channelId: string, delivery: Delivery): void {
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
