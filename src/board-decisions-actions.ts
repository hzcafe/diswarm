import { z } from 'zod';
import { InactiveBoardPost } from './chat.js';
import type { Delivery } from './types.js';
import { DecisionWorkerViews } from './board-decisions-worker.js';
import {
  answerReceipt, chatGrants, decisionStates, inboxPageSize, stale, unavailable,
  DecisionUnavailable, StaleDecision, type Answer, type DecisionRow
} from './board-decisions-model.js';

export interface MoveRequest { id: number; neighbor: number | null; side: 'before' | 'after'; version: number }
export interface ChangeRequest { id: number; version: number; action: 'dismissed' | 'done' | 'restore' }
export interface AnswerChoice { version: number; selection: number[]; note: string }
type ChatPost = (request: string, text: string, replyTo: number | null) => number;

const moveReceipt = z.union([z.literal(true), z.looseObject({ orderVersion: z.number() })]);
const changeReceipt = z.union([z.literal(true), z.looseObject({ state: decisionStates, version: z.number() })]);

function answerText(row: DecisionRow, { selection, note }: AnswerChoice) {
  const choices: string[] = JSON.parse(row.choices);
  if ((!row.multiple && selection.length > 1) || new Set(selection).size !== selection.length ||
    selection.some(i => !Number.isSafeInteger(i) || !choices[i])) throw new Error('Choose valid, distinct answers from this question.');
  const written = [...selection.map(i => choices[i] ?? ''), note.trim()].filter(Boolean).join('\n');
  if (!written || note.length > 1200) throw new Error('Supply a choice or a written answer (up to 1200 characters).');
  return written;
}

function replayedChange<V extends object>(
  prior: z.output<typeof changeReceipt>, live: V, { change, worker }: { change: ChangeRequest; worker: boolean }
) {
  if (prior === true && !worker) return live;
  const { action, version } = change;
  // Early worker receipts recorded only success. Each successful transition advanced the supplied version once.
  const outcome =
    prior === true ? { state: action === 'restore' ? ('open' as const) : action, version: version + 1 } : prior;
  return { ...live, ...outcome, answer: null, projected: null };
}

function decisionDelivery(payload: string | undefined, id: number, owner: string) {
  const delivery: Delivery | undefined = payload ? JSON.parse(payload) : undefined;
  const task = delivery?.boardTask;
  if (!task || task.decision?.id !== id || task.decision.owner !== owner) throw unavailable();
  return task;
}

// Owner and worker actions on one Inbox question.
export class DecisionActions extends DecisionWorkerViews {
  async markRead(owner: string, ids: number[]) {
    if (!ids.length || ids.length > inboxPageSize || ids.some(id => !Number.isSafeInteger(id) || id < 1)) throw new Error('Select a page of questions to mark read.');
    const authorized = await Promise.all(ids.map(id => this.allowedRow(owner,id,'read')));
    this.store.db.transaction(() => {
      for (const row of authorized) this.checked(row);
      this.store.db.query('UPDATE board_decisions SET seen=1 WHERE id IN (SELECT value FROM json_each(?))').run(JSON.stringify(ids));
    }).immediate();
  }
  private reorder(owner: string, { id, neighbor, side }: MoveRequest) {
    // Reuse the existing rank slots: a new question's rank defaults to its ID, which is larger than every slot.
    const rows = this.store.db
      .query<{ id: number; rank: number }, [string, string]>(
        `SELECT d.id,COALESCE(d.rank,d.id) AS rank
    FROM board_decisions d JOIN (SELECT forum,agent,grantId FROM board_agent_grants UNION ALL SELECT forum,agent,grantId FROM (${chatGrants})) g
    ON g.grantId=d.grantId JOIN board_agents a ON a.forum=g.forum AND a.agent=g.agent
    WHERE a.forum=? AND a.owner=? ORDER BY rank,d.id`
      )
      .all(this.forum, owner);
    const ordered = rows.map((r) => r.id).filter((i) => i !== id);
    const position = neighbor === null ? ordered.length : ordered.indexOf(neighbor) + Number(side === 'after');
    ordered.splice(position, 0, id);
    const write = this.store.db.query('UPDATE board_decisions SET rank=? WHERE id=?');
    let changed = false;
    for (const [i, old] of rows.entries()) {
      const next = ordered[i];
      if (next !== undefined && old.id !== next) {
        write.run(old.rank, next);
        changed = true;
      }
    }
    if (changed) this.bumpOrder(owner);
  }
  async move(owner: string, move: MoveRequest, request: string, token?: string) {
    const { id, neighbor, side, version } = move;
    if (id === neighbor || (neighbor === null && side !== 'after')) throw new Error('Choose another question.');
    const authorize = token
      ? (item: number) => this.workerItem(token, item)
      : (item: number) => this.allowedRow(owner, item, 'read').then(row => () => this.checked(row));
    const current = await authorize(id);
    const adjacent = neighbor === null ? undefined : await authorize(neighbor);
    return this.store.db
      .transaction(() => {
        current();
        adjacent?.();
        const actor = token ? 'agent:' + this.agentIdentity(token) : owner;
        const input = JSON.stringify(['move', id, neighbor, side, version]);
        const prior = this.receipt(actor, request, input, moveReceipt);
        if (prior) return prior === true ? this.orderVersion(owner) : prior.orderVersion;
        if (version !== this.orderVersion(owner)) throw new Error('Your Inbox order changed. Open Move again.');
        this.reorder(owner, move);
        const orderVersion = this.orderVersion(owner);
        this.record(actor, request, input, { orderVersion });
        return orderVersion;
      })
      .immediate();
  }
  async inspect(owner: string, id: number) {
    return this.view(this.checked(await this.allowedRow(owner, id, 'read')), true);
  }
  async open(owner: string, id: number) {
    const row = this.checked(await this.allowedRow(owner, id, 'read'));
    this.store.db.query('UPDATE board_decisions SET seen=1 WHERE id=?').run(id);
    return this.view({ ...row, seen: 1 }, true);
  }
  async preserveDraft(owner: string, id: number, note: string) {
    const row = this.checked(await this.allowedRow(owner, id, 'read'));
    if (row.state === 'open' && note.trim() && note.length <= 1200)
      {this.store.db.query('INSERT INTO board_decision_drafts(id,owner,note) VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET note=excluded.note').run(id, owner, note);}
    return this.view(row, true);
  }
  private applyChange(owner: string, row: DecisionRow, { id, version, action }: ChangeRequest, worker: boolean) {
    if (row.version !== version || (action === 'restore') === (row.state === 'open')) throw stale();
    this.store.db
      .query('UPDATE board_decisions SET state=?,version=version+1 WHERE id=?')
      .run(action === 'restore' ? 'open' : action, id);
    if (!worker) this.store.db.query('DELETE FROM board_decision_drafts WHERE id=?').run(id);
  }
  async change(owner: string, change: ChangeRequest, request: string, token?: string) {
    const { id, version, action } = change;
    const worker = token ? await this.workerItem(token, id) : undefined;
    const authorized = await this.allowedRow(owner, id, 'read');
    return this.store.db
      .transaction(() => {
        if (worker) worker();
        const actor = token ? 'agent:' + this.agentIdentity(token) : owner;
        const row = this.checked(authorized);
        const input = JSON.stringify([action, id, version]);
        const prior = this.receipt(actor, request, input, changeReceipt);
        if (prior) return replayedChange(prior, worker ? worker() : this.view(row), { change, worker: !!worker });
        this.applyChange(owner, row, change, !!worker);
        const result = worker ? worker() : this.view(this.row(owner, id), true);
        this.record(actor, request, input, worker ? { state: result.state, version: result.version } : true);
        return result;
      })
      .immediate();
  }
  private postAnswer(owner: string, row: DecisionRow, { key, input, written }: { key: string; input: string; written: string }, chatPost?: ChatPost): Answer {
    if(row.task==='chat'){
      if(!chatPost)throw unavailable();
      return {text: written,entry:chatPost(key,written,row.anchor?Number(row.anchor):null),destination:'chat'};
    }
    const {seq}=this.board.post({ actor: 'discord:'+owner,request: key,input,id: row.task,entry: {text: written,...(row.anchor?{replyTo:row.anchor}:{})},files: [],source: {owner,id: row.id} });
    return {text: written,entry:seq};
  }
  async answer(owner: string, id: number, choice: AnswerChoice, request: string) {
    const { version, selection, note } = choice;
    const authorized = await this.allowedRow(owner, id, 'write');
    const commit=(chatPost?:ChatPost)=>{
      const row = this.checked(authorized);
      // Preserve receipt identity for one-choice and text-only controls issued by earlier versions.
      const input = JSON.stringify(['answer', id, version, selection.length > 1 ? selection : selection[0] ?? null, note]);
      const prior = this.receipt(owner, request, input, answerReceipt);
      if (prior) return prior;
      let result: Answer;
      if (row.state === 'answered' && row.answer) result = JSON.parse(row.answer);
      else {
        if (row.version !== version || row.state !== 'open') throw stale();
        const written = answerText(row, choice);
        result = this.postAnswer(owner, row, { key: 'decision:'+id+':'+version, input, written }, chatPost);
        this.store.db.query('DELETE FROM board_decision_drafts WHERE id=?').run(id);
        this.store.db.query("UPDATE board_decisions SET answer=?,state='answered',seen=1,version=version+1 WHERE id=?").run(JSON.stringify(result), id);
      }
      this.record(owner, request, input, result);
      return result;
    };
    return authorized.task==='chat'
      ?this.board.chats.answer(owner,authorized.agent,Number(authorized.boundary),commit)
      :this.board.transaction(()=>commit());
  }
  async retryDelivery(owner: string, id: number) {
    const row = this.row(owner, id);
    if (!row.answer || row.task==='chat') throw unavailable();
    const { entry }: Answer = JSON.parse(row.answer);
    const key = 'board-entry:' + this.forum + ':' + entry;
    const saved = this.store.db.query<{ payload: string }, [string, string]>('SELECT payload FROM outbox WHERE key=? AND channel=?').get(key, row.channel);
    const task = decisionDelivery(saved?.payload, id, owner);
    if (!await this.canDeliver(owner, id, row.channel, task.replyTo)) throw unavailable();
    const current = this.checked(row);
    if (current.answer !== row.answer) throw stale();
    this.store.db.query('UPDATE outbox SET blocked=0,nextAttempt=0,failure=NULL WHERE key=? AND failure=? AND pending=1')
      .run(key, InactiveBoardPost.code);
    this.flush();
    return this.view(current, true);
  }
  async canDeliver(owner: string, id: number, channel: string, message?: string) {
    if(channel.startsWith('dm:'))return false;
    try {
      const item = await this.allowedRow(owner,id,'write');
      if (channel !== item.channel || (message && !await this.permitted(owner, channel, 'write', message))) return false;
      return !!this.checked(item);
    } catch (error) {
      if (error instanceof DecisionUnavailable || error instanceof StaleDecision) return false;
      throw error;
    }
  }
}
