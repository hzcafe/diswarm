import type { z } from 'zod';
import { InactiveBoardPost } from './chat.js';
import type { Store } from './store.js';
import type { BoardService } from './board-service.js';
import type { DecisionAccess } from './decision-access.js';
import type { DecisionBlock, DecisionReference } from './decision-evidence.js';
import {
  decisionItems, fields, joined, stale, unavailable, type Access, type Answer, type DecisionRow, type Grant
} from './board-decisions-model.js';

export interface DecisionHooks { postAccess: DecisionAccess; flush: () => void }

// Shared reads and receipts behind the owner and worker Inbox actions.
export class DecisionRecords {
  protected readonly postAccess: DecisionAccess;
  protected readonly flush: () => void;
  constructor(protected readonly store: Store, protected readonly board: BoardService, hooks: DecisionHooks) {
    this.postAccess = hooks.postAccess;
    this.flush = hooks.flush;
  }
  protected permitted(owner:string,channel:string,mode:Access,message?:string):ReturnType<DecisionAccess>{
    if(channel.startsWith('dm:'))return this.board.chats.decisionAccess(owner,channel.slice(3),mode,message);
    return this.postAccess(owner,channel,mode,message);
  }
  protected get forum() { return this.board.tasks.forum; }
  protected delegation(grant: string) {
    return (
      this.store.db
        .query<
          { enabled: number; version: number },
          [string]
        >('SELECT enabled,version FROM board_inbox_delegation WHERE grantId=?')
        .get(grant) ?? { enabled: 0, version: 0 }
    );
  }
  activeGrant(agent: string, task: string) {
    return this.store.db.query<Grant, [string, string, string]>(`SELECT ${fields} ${joined} WHERE g.forum=? AND g.agent=? AND g.task=? AND g.revoked IS NULL`).get(this.forum, agent, task);
  }
  protected grant(agent: string, task: string) {
    const g = this.activeGrant(agent, task);
    if (!g) throw unavailable();
    return g;
  }
  protected receipt<S extends z.ZodType>(owner: string, request: string, input: string, schema: S): z.output<S> | undefined {
    const row = this.store.db.query<{ input: string; result: string }, [string, string, string]>(
      'SELECT input,result FROM board_decision_receipts WHERE forum=? AND owner=? AND request=?').get(this.forum, owner, request);
    if (!row) return undefined;
    if (row.input !== input) throw new Error('That response identifier was already used for a different action.');
    return schema.parse(JSON.parse(row.result));
  }
  protected record(owner: string, request: string, input: string, result: unknown) {
    this.store.db.query('INSERT INTO board_decision_receipts VALUES (?,?,?,?,?)').run(this.forum, owner, request, input, JSON.stringify(result));
  }
  private find(owner: string, id: number) {
    return this.store.db.query<DecisionRow, [string, string, number]>(`SELECT d.*, ${fields} ${decisionItems} WHERE g.forum=? AND a.owner=? AND d.id=? AND g.revoked IS NULL`).get(this.forum, owner, id);
  }
  protected row(owner: string, id: number) {
    const row = this.find(owner, id);
    if (!row) throw unavailable();
    return row;
  }
  protected checked(previous: DecisionRow) {
    const current = this.row(previous.owner, previous.id);
    if (previous.anchor !== current.anchor || previous.sources !== current.sources) throw stale();
    return current;
  }
  protected async allowedRow(owner: string, id: number, access: Access) {
    const row = this.row(owner, id);
    const channels = this.store.db.query<{channel:string},[number]>('SELECT DISTINCT channel FROM board_decision_audiences WHERE item=?').all(id);
    for (const source of channels) if (!await this.permitted(owner, source.channel, 'read')) throw unavailable();
    if (!await this.permitted(owner, row.channel, access, access === 'write' ? row.anchor ?? undefined : undefined)) throw unavailable();
    return this.checked(row);
  }
  protected evidence(grant: Grant, seq: number) {
    return grant.task === 'chat' ? this.board.chats.source(grant.owner, grant.agent, seq)
      : this.board.decisionEvidence(grant.task, grant.channel, seq);
  }
  private source(row: Grant, ref: DecisionReference, includeFiles=false) {
    const g = typeof ref === 'number' ? row : this.grant(row.agent, ref.task);
    const seq = typeof ref === 'number' ? ref : ref.seq;
    const found = (includeFiles && g.task!=='chat' ? this.board.decisionEvidence(g.task,g.channel,seq,true) : this.evidence(g, seq)) ?? {seq, message:null, removed:true as const};
    return { ...found, task:g.task, channel:g.channel };
  }
  private projection(row: DecisionRow, answer: Answer | null) {
    if (!answer || row.task === 'chat') return null;
    return this.store.db.query<{ message: string | null; blocked: number; retryable: number }, [string, string, string]>(
      'SELECT message,blocked,(blocked=1 AND failure=?) AS retryable FROM outbox WHERE key=? AND channel=?').get(InactiveBoardPost.code, 'board-entry:' + this.forum + ':' + answer.entry, row.channel);
  }
  private draft(row: DecisionRow, human: boolean) {
    if (!human || row.state !== 'open') return undefined;
    return this.store.db.query<{ note: string }, [number, string]>(
      'SELECT note FROM board_decision_drafts WHERE id=? AND owner=?').get(row.id, row.owner)?.note;
  }
  protected view(row: DecisionRow, human = false, includeFiles=false) {
    const answer: Answer | null = row.answer ? JSON.parse(row.answer) : null;
    const note = this.draft(row, human);
    const choices: string[] = JSON.parse(row.choices);
    const blocks: DecisionBlock[] = JSON.parse(row.blocks);
    const refs: DecisionReference[] = JSON.parse(row.sources);
    return {
      ...(note ? { draft: note } : {}), id: row.id, agent: row.name, agentId:row.agent, destination:row.task==='chat'?'chat':'post', anchor: row.anchor, projected: this.projection(row, answer), channel: row.channel, title: row.title, choices, multiple: Boolean(row.multiple),
      description: row.description, blocks,
      sources: refs.map(ref => this.source(row, ref, includeFiles)),
      orderVersion: this.orderVersion(row.owner), version: row.version, seen: Boolean(row.seen), state: row.state, answer
    };
  }
  protected orderVersion(owner: string) {
    return this.store.db.query<{ orderVersion: number }, [string, string]>(
      'SELECT orderVersion FROM board_inbox_views WHERE forum=? AND owner=?').get(this.forum, owner)?.orderVersion ?? 0;
  }
  protected bumpOrder(owner: string) {
    this.store.db.query(`INSERT INTO board_inbox_views(forum,owner,orderVersion) VALUES (?,?,1)
      ON CONFLICT(forum,owner) DO UPDATE SET orderVersion=orderVersion+1`).run(this.forum, owner);
  }
  ownsAgent(owner: string, agent: string) {
    return this.board.agentAccess.enabledWorker(agent)?.owner === owner;
  }
  agentEnrollment(token: string, role: 'worker' | 'either' = 'worker') {
    const enrollment = this.board.agentAccess.enrollment(token, role);
    if (!enrollment) throw unavailable();
    return enrollment;
  }
  agentIdentity(token: string) {
    return this.agentEnrollment(token).agent;
  }
}
