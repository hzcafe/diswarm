import { z } from 'zod';
import type { Binding } from './types.js';
import { OutboxStore } from './store-outbox.js';
import { openApprovalStates, type Approval, type PendingSteerTarget, type SteerStatus } from './store-schema.js';

const savedTurn = z.looseObject({ turn: z.looseObject({ status: z.unknown() }) });
const inProgress = (json: string) => savedTurn.safeParse(JSON.parse(json)).data?.turn.status === 'inProgress';
/** Session bindings, steers and approvals, on top of the outbox. */
export class SessionStore extends OutboxStore {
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
  /** The cards of a moved session that are shown again in its new channel. */
  private movedCards(binding: Binding): string[] {
    const keys = [`attached:${binding.threadId}`];
    const goal = this.goalCard(binding.threadId);
    if (goal?.deliveryKey) keys.push(goal.deliveryKey);
    const turns = this.db.query<{ turnId: string; json: string }, [string]>('SELECT turnId, json FROM turn_cards WHERE threadId = ?').all(binding.threadId);
    for (const turn of turns) if (inProgress(turn.json)) keys.push(`turn:${binding.threadId}:${turn.turnId}`);
    return keys;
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
        for (const key of this.movedCards(binding)) refresh.add(key);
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
    return this.db.query('SELECT 1 FROM pending_steers WHERE id = ?').get(id) ? 'Unconfirmed' : undefined;
  }
  confirmSteer(id: string, binding: Binding, turnId: string): void {
    if (!this.pendingSteer(id, binding.threadId, turnId)) return;
    const runChanged = this.db.transaction(() => {
      const row = this.db.query<{ payload: string }, [string, string, string]>(
        'DELETE FROM pending_steers WHERE id = ? AND threadId = ? AND turnId = ? RETURNING payload').get(id, binding.threadId, turnId);
      if (!row) return false;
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
      return false;
    })();
    if (runChanged) this.runSteerChanged.dispatchEvent(new Event('change'));
  }
  rejectSteer(id: string): void {
    this.db.query('DELETE FROM pending_steers WHERE id = ?').run(id);
  }
  steerReplyDelivered(id: string, messageId: string): void {
    this.db.query('UPDATE outbox SET pending = 0 WHERE key = ? AND message = ?').run(`steer-reply:${id}`, messageId);
  }
  approval(token: string): Approval | undefined { return this.db.query<Approval, [string]>('SELECT * FROM approvals WHERE token = ?').get(token) ?? undefined; }
  protected savedApproval(token: string): Approval {
    const saved = this.approval(token);
    if (!saved) throw new Error('The approval was not saved.');
    return saved;
  }
  pendingApprovals(...thread: [] | [threadId: string]): Approval[] {
    const scope = thread.length ? ' AND threadId = ?' : '';
    return this.db.query<Approval, typeof thread>(`SELECT * FROM approvals WHERE ${openApprovalStates}${scope} ORDER BY rowid`).all(...thread);
  }
  pendingApprovalTokens(threadId: string, turnId: string): string[] {
    return this.db.query<Pick<Approval, 'token'>, [string, string]>(`SELECT token FROM approvals WHERE ${openApprovalStates} AND threadId = ?
      AND json_type(packet, '$.params.turnId') = 'text' AND json_extract(packet, '$.params.turnId') = ? ORDER BY rowid`).all(threadId, turnId).map(a => a.token);
  }
  resolveApproval(epoch: string, rpcId: unknown): Approval | undefined {
    return this.db.query<Approval, [string, string]>('SELECT * FROM approvals WHERE epoch = ? AND rpcId = ?').get(epoch, JSON.stringify(rpcId)) ?? undefined;
  }
}
