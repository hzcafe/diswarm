import { sha256Json } from './digest.js';
import { responseStates, storedApproval, type ApprovalRequest, type Binding, type Delivery, type InputImage, type Item, type SessionResponse, type TurnState } from './types.js';
import { inputNotice, responseDelivery } from './render.js';
import { SessionStore } from './store-sessions.js';
import {
  approvalTransitions, endedResponseReceipt, endedResponseStates, InputCapacityError, inputTransitions, sources,
  type Approval, type ApprovalChange, type ApprovalState, type Input, type InputState,
} from './store-schema.js';
export {
  approvalTransitions, InputCapacityError, inputTransitions, outboxDelivery, retryDelay,
  type Approval, type ApprovalChange, type ApprovalState, type DiscordDecision, type Input, type InputState, type OutboxRow, type Outgoing, type SteerStatus,
} from './store-schema.js';
export type { GoalChange, StoredArtifact } from './store-outbox.js';

type ResponsePhase = (typeof responseStates)[keyof typeof responseStates]['phase'];

const enrichable = new Set(['command', 'cwd', 'discordexDiff', 'permissions']);

/** Replays can fill omitted review details. A different callback, scope or set of choices is a different request. */
function changedRequest(old: ApprovalRequest, packet: ApprovalRequest, sameChannel: boolean): boolean {
  if (old.method !== packet.method || !sameChannel) return true;
  const fields = Object.entries(packet.params).filter(([, value]) => value != null);
  const differs = fields.some(([key, value]) =>
    (old.params[key] != null || !enrichable.has(key)) && JSON.stringify(old.params[key]) !== JSON.stringify(value));
  return differs || Object.keys(old.params).some(key => !enrichable.has(key) && old.params[key] != null && packet.params[key] == null);
}

/** The SQLite state of one bridge: deliveries, sessions, approvals and Discord inputs. */
export class Store extends SessionStore {
  addApproval(epoch: string, packet: ApprovalRequest, channel: string): Approval {
    return this.db.transaction(() => this.recordApproval(epoch, packet, channel))();
  }
  /** The open approval a replay refers to, refreshed with its details, or undefined when the replay starts a new request. */
  private replayed(existing: Approval, packet: ApprovalRequest, channel: string): Approval | undefined {
    // A fresh daemon replay is evidence the uncertain request is still pending.
    if (existing.state === 'uncertain') this.db.query("UPDATE approvals SET state = 'pending', reviewDelivery = 'pending' WHERE token = ?").run(existing.token);
    if (existing.state !== 'pending' && existing.state !== 'uncertain') return existing;
    const old = storedApproval(existing);
    if (changedRequest(old, packet, existing.channel === channel)) {
      this.db.query("UPDATE approvals SET state='expired', epoch=? WHERE token=?").run('superseded:' + existing.token, existing.token);
      return undefined;
    }
    for (const [key, value] of Object.entries(packet.params)) if (value != null) old.params[key] ??= value;
    this.updateApprovalPacket(existing.token, old);
    return this.savedApproval(existing.token);
  }
  private recordApproval(epoch: string, packet: ApprovalRequest, channel: string): Approval {
    const existing = this.resolveApproval(epoch, packet.id);
    const replay = existing && this.replayed(existing, packet, channel);
    if (replay) return replay;
    const token = crypto.randomUUID();
    this.db.query('INSERT INTO approvals (token, epoch, rpcId, threadId, channel, packet) VALUES (?, ?, ?, ?, ?, ?)')
      .run(token, epoch, JSON.stringify(packet.id), packet.params.threadId, channel, JSON.stringify(packet));
    return this.savedApproval(token);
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
        const used = this.db.query<{ bytes: number }, []>('SELECT COALESCE(SUM(length(images)), 0) AS bytes FROM inputs WHERE images != \'[]\'').get()?.bytes ?? 0;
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
  /** Records a reply to one Discord input and confirms its delivery. Answers false when the same update was already recorded. */
  private answerInput(key: string, messageId: string, response: SessionResponse, repeatProgress: boolean): boolean {
    const { phase } = responseStates[response.status];
    const digest = sha256Json([response.text, response.model?.name, response.model?.effort, response.error]);
    if (!(repeatProgress && phase !== 'ended') && !this.recordResponse(key, response.status, digest)) return false;
    this.inputState(messageId, 'delivered', null, phase === 'running');
    this.revise('uncertain:' + messageId, inputNotice(messageId, 'The session replied to this message.'));
    return true;
  }
  private endedAlready(key: string, phase: ResponsePhase): boolean {
    return phase !== 'ended' && Boolean(this.db.query(endedResponseReceipt).get(key, ...endedResponseStates));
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
      if (this.endedAlready(key, phase)) return;
      if ('messageId' in source) {
        if (!this.answerInput(key, source.messageId, response, repeatProgress)) return;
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
}
