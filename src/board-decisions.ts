import { z } from 'zod';
import { checked } from './validation.js';
import { addColumns } from './sqlite-columns.js';
import { pageBounds } from './pagination.js';
import { boardFileResponse } from './board-file-transfer.js';
import { decisionEvidence, type DecisionReference } from './decision-evidence.js';
import type { Store } from './store.js';
import { BoardNotices, type InboxNoticeSender } from './board-notices.js';
import type { BoardService } from './board-service.js';
import { inboxAudience } from './decision-access.js';
import type { DecisionHooks } from './board-decisions-records.js';
import { DecisionGrants } from './board-decisions-grants.js';
import { DecisionCredentials } from './board-decisions-credentials.js';
import {
  decisionColumns, decisionItems, decisionSchema, defaultInbox, inboxLocation, inboxPageSize, inboxPages, itemId,
  itemRoute, itemUsage, numberError, offset, proposalChanged, stale, textArg, triple, unavailable, validKey, validQuestion,
  DecisionUnavailable, StaleDecision, type Access, type DecisionRow, type Grant, type InboxLocation, type ProposalBody
} from './board-decisions-model.js';

export type { DecisionAccess } from './decision-access.js';
export {
  DecisionUnavailable, StaleDecision, defaultInbox, inboxFilters, inboxPageSize, inboxSorts, type InboxLocation
} from './board-decisions-model.js';
export type { AnswerChoice, ChangeRequest, MoveRequest } from './board-decisions-actions.js';

type Evidence = ReturnType<typeof decisionEvidence>;
interface ProposalTarget { token: string; task: string; key: string; grant: Grant; grants: Map<string, Grant> }
interface StoredProposal {
  title: string; choices: string; sources: string; anchor: string | null; multiple: boolean; description: string; blocks: string;
}

export class BoardDecisions extends DecisionGrants {
  readonly notices: BoardNotices;
  credentialChanged?: (agent: string) => void;
  private readonly credentials: DecisionCredentials;
  constructor(store: Store, board: BoardService, hooks: DecisionHooks & { sendNotice?: InboxNoticeSender }) {
    super(store, board, hooks);
    this.credentials = new DecisionCredentials(store, board);
    this.notices = new BoardNotices(store, board.tasks.forum, async (owner, id) => {
      try {
        const row = await this.allowedRow(owner,id,'read');
        return !row.seen && row.state === 'open';
      } catch (error) {
        if (error instanceof DecisionUnavailable || error instanceof StaleDecision) return false;
        throw error;
      }
    }, hooks.sendNotice);
    store.db.exec(decisionSchema);
    addColumns(store.db, 'board_decisions', decisionColumns);
  }
  pair(token: string, owner: string, name: string, existingOnly = false) {
    return this.credentials.pair(token, owner, name, existingOnly);
  }
  prepareRotation(token: string, agent: string) {
    return this.credentials.prepareRotation(token, agent);
  }
  rotation(owner: string, request: string, confirm = false) {
    const result = this.credentials.rotation(owner, request, confirm);
    if (confirm && result.applied) this.credentialChanged?.(result.agent);
    return result;
  }
  invalidateMemberViews(owner:string) {
    // Old answer forms carry the item's content version, including private chat questions.
    this.store.db.query(`UPDATE board_decisions SET version=version+1 WHERE state='open' AND grantId IN (
      SELECT grantId FROM board_agent_grants g JOIN board_agents a USING(forum,agent) WHERE a.forum=? AND a.owner=?
      UNION ALL SELECT 'chat/'||forum||'/'||agent||'/'||generation FROM board_chats WHERE forum=? AND owner=?)`)
      .run(this.forum,owner,this.forum,owner);
    this.store.db.query('UPDATE board_inbox_views SET orderVersion=orderVersion+1 WHERE forum=? AND owner=?').run(this.forum,owner);
  }
  ownedAgents(owner: string, after: number) {
    if (!Number.isSafeInteger(after) || after < 0) throw new Error('Invalid agent cursor');
    return this.store.db.query<{cursor:number;agent:string;name:string},[string,string,number]>(
      'SELECT rowid AS cursor,agent,name FROM board_agents WHERE forum=? AND owner=? AND rowid>? ORDER BY rowid LIMIT 21').all(this.forum,owner,after);
  }
  private async agentGrant(token: string, task: string, mode: Access) {
    const g = this.grant(this.agentIdentity(token), task);
    if (!await this.permitted(g.owner, g.channel, mode) || this.grant(g.agent, task).grantId !== g.grantId) throw unavailable();
    return g;
  }
  private async proposalGrants(token: string, content: Evidence | undefined) {
    const grants = new Map<string, Grant>();
    for (const ref of content?.sources ?? []) {
      if (typeof ref === 'number' || grants.has(ref.task)) continue;
      grants.set(ref.task, await this.agentGrant(token, ref.task, 'read'));
    }
    return grants;
  }
  private keyedItem(grant: Grant, key: string) {
    return this.store.db.query<{id:number},[string,string]>('SELECT id FROM board_decisions WHERE grantId=? AND itemKey=?').get(grant.grantId, key);
  }
  private recheckProposal({ token, task, key, grant, grants }: ProposalTarget, old: { id: number } | null, authorized: DecisionRow | null) {
    if (this.agentIdentity(token) !== grant.agent || this.grant(grant.agent, task).grantId !== grant.grantId) throw unavailable();
    if (this.keyedItem(grant, key)?.id !== old?.id) throw stale();
    if (authorized) this.checked(authorized);
    for (const g of grants.values()) if (this.grant(grant.agent, g.task).grantId !== g.grantId) throw unavailable();
  }
  private existingProposal(grant: Grant, old: { id: number } | null) {
    if (!old) throw unavailable();
    const item = this.view(this.row(grant.owner, old.id));
    if (item.sources.some(s => 'removed' in s)) throw unavailable();
    return item;
  }
  private refEvidence({ grant, grants }: ProposalTarget, ref: DecisionReference) {
    if (typeof ref === 'number') return this.evidence(grant, ref);
    const g = grants.get(ref.task);
    return g && this.evidence(g, ref.seq);
  }
  private bindAudience(id: number, grants: Map<string, Grant>) {
    this.store.db.query('DELETE FROM board_decision_audiences WHERE item=?').run(id);
    const insert = this.store.db.query('INSERT INTO board_decision_audiences(item,grantId,channel) VALUES(?,?,?)');
    for (const g of grants.values()) insert.run(id,g.grantId,g.channel);
  }
  private updateProposal(target: ProposalTarget, id: number, next: StoredProposal, version: number | undefined) {
    const { grant } = target;
    const row = this.row(grant.owner, id);
    if (proposalChanged(row, next)) {
      if (row.version !== version) throw stale();
      if (row.state === 'open' && !row.seen) this.notices.changed(grant.owner, row.id);
      this.store.db.query('UPDATE board_decisions SET title=?, choices=?, sources=?, anchor=?, multiple=?, description=?, blocks=?, version=version+1 WHERE id=?').run(next.title, next.choices, next.sources, next.anchor, Number(next.multiple), next.description, next.blocks, id);
      this.bindAudience(id, target.grants);
    }
    return this.view(this.row(grant.owner, id));
  }
  private insertProposal(target: ProposalTarget, next: StoredProposal) {
    const { grant, key } = target;
    const result = this.store.db.query('INSERT INTO board_decisions(grantId,itemKey,title,choices,sources,anchor,multiple,description,blocks) VALUES (?,?,?,?,?,?,?,?,?)').run(grant.grantId, key, next.title, next.choices, next.sources, next.anchor, Number(next.multiple), next.description, next.blocks);
    const id = Number(result.lastInsertRowid);
    this.bindAudience(id, target.grants);
    this.bumpOrder(grant.owner);
    this.notices.changed(grant.owner, id);
    return this.view(this.row(grant.owner, id));
  }
  private saveProposal(target: ProposalTarget, { body, content, anchor }: { body: ProposalBody; content: Evidence; anchor: string | null }, old: { id: number } | null) {
    const { title, choices, version, multiple = false } = body;
    const { sources, description, blocks } = content;
    if (!validQuestion(title, choices) || sources.some(ref => !this.refEvidence(target, ref)))
      {throw new Error('Supply a question (up to 360 characters), up to 20 distinct choices and recorded evidence entries visible to the agent and owner.');}
    const next = { title, choices: JSON.stringify(choices), sources: JSON.stringify(sources), anchor, multiple, description, blocks: JSON.stringify(blocks) };
    if (old) return this.updateProposal(target, old.id, next, version);
    if (version !== undefined) throw stale();
    return this.insertProposal(target, next);
  }
  async proposal(token: string, task: string, key: string, body?: ProposalBody) {
    if (!validKey.test(key)) throw new Error('Supply a stable question key of up to 80 characters.');
    const grant = await this.agentGrant(token, task, task==='chat' && !body?'read':'write');
    const resolveAnchor = () => body?.replyTo === undefined ? null : this.evidence(grant, body.replyTo)?.message;
    const anchor = resolveAnchor();
    if (body?.replyTo !== undefined && (!anchor || !await this.permitted(grant.owner, grant.channel, 'write', anchor))) throw unavailable();
    const content = body && decisionEvidence(task, body.sources, body.details);
    const target = { token, task, key, grant, grants: await this.proposalGrants(token, content) };
    const old = this.keyedItem(grant, key);
    const authorized = old && await this.allowedRow(grant.owner, old.id, 'read');
    return this.store.db.transaction(() => {
      this.recheckProposal(target, old, authorized);
      if (!body || !content) return this.existingProposal(grant, old);
      if (anchor !== resolveAnchor()) throw unavailable();
      return this.saveProposal(target, { body, content, anchor: anchor ?? null }, old);
    }).immediate();
  }
  saved(owner: string): { location: InboxLocation; selected: number | null } {
    const row = this.store.db.query<{ location: string | null; selected: number | null }, [string, string]>(
      'SELECT location,selected FROM board_inbox_views WHERE forum=? AND owner=?').get(this.forum, owner);
    return { location: row?.location ? JSON.parse(row.location) : { ...defaultInbox }, selected: row?.selected ?? null };
  }
  remember(owner: string, location: InboxLocation, selected: number | null) {
    this.store.db.query(`INSERT INTO board_inbox_views(forum,owner,location,selected) VALUES (?,?,?,?)
      ON CONFLICT(forum,owner) DO UPDATE SET location=excluded.location,selected=excluded.selected`)
      .run(this.forum, owner, JSON.stringify(location), selected);
  }
  async page(owner: string, location: InboxLocation, except = 0) {
    const { filter, sort, direction, page } = checked(inboxLocation, { ...location, afterId: location.afterId ?? undefined }, 'Invalid Inbox page.');
    const scope = `${decisionItems} WHERE g.forum=? AND a.owner=? AND g.revoked IS NULL AND d.id!=? AND d.id>?
      AND (d.state!='open')=? AND (d.seen=0 OR ?=0)`;
    const params = [this.forum, owner, except, location.afterId ?? 0, Number(filter === 'archived'), Number(filter === 'unread')] as const;
    const channels = this.store.db.query<{ channel: string }, [...typeof params]>(
      'WITH candidates AS (SELECT d.id,g.channel ' + scope + ') SELECT channel FROM candidates UNION SELECT s.channel FROM board_decision_audiences s JOIN candidates c ON c.id=s.item').all(...params);
    const acl = await inboxAudience(owner, channels, this.postAccess, this.permitted.bind(this));
    const visible = scope + ` AND g.channel IN (SELECT key FROM json_each(?)) AND NOT EXISTS (
      SELECT 1 FROM board_decision_audiences s WHERE s.item=d.id AND s.channel NOT IN (SELECT key FROM json_each(?)))`;
    const rank = 'COALESCE(d.rank,d.id)';
    const keys = {
      manual: [rank, 'd.id'], latest: ['d.id'], agent: ['a.name COLLATE NOCASE', rank, 'd.id'],
      channel: ["(SELECT value FROM json_each(?) WHERE key=g.channel) COLLATE NOCASE", rank, 'd.id']
    }[sort];
    const ordering = keys.map(k => k + (direction === 'desc' ? ' DESC' : ' ASC')).join(',');
    return this.store.db.transaction(() => {
      const count = this.store.db.query<{ count: number }, [...typeof params, string, string]>('SELECT COUNT(*) AS count ' + visible).get(...params, acl, acl)?.count ?? 0;
      const bounds = pageBounds(count, inboxPageSize, page);
      const records = this.store.db.query<{ id: number; title: string; seen: number }, Array<string | number>>(
        'SELECT d.id,d.title,d.seen ' + visible + ' ORDER BY ' + ordering + ' LIMIT ? OFFSET ?').all(...params, acl, acl, ...(sort === 'channel' ? [acl] : []), inboxPageSize, bounds.start);
      return { items: records, count, location: { ...location, page: bounds.index }, pages: bounds.pages, orderVersion: this.orderVersion(owner) };
    })();
  }
  private changeRoute(action: 'done' | 'dismissed' | 'restore') {
    return itemRoute(z.tuple([textArg]), ({ token, owner, id, request }, [raw]) =>
      this.change(owner, { id, version: checked(itemId, raw, numberError), action }, request, token));
  }
  private readonly inboxItems = new Map(Object.entries({
    get: itemRoute(z.tuple([]), async ({ token, id }) => (await this.workerItem(token, id))()),
    done: this.changeRoute('done'), dismiss: this.changeRoute('dismissed'), restore: this.changeRoute('restore'),
    move: itemRoute(triple, async ({ token, owner, id, request }, [side, neighbor, version]) => {
      const placement = checked(z.enum(['before', 'after']), side, 'Choose before or after for an Inbox move.');
      const next = neighbor === 'end' ? null : checked(itemId, neighbor, numberError);
      const move = { id, neighbor: next, side: placement, version: checked(offset, version, numberError) };
      const orderVersion = await this.move(owner, move, request, token);
      return { moved: id, orderVersion };
    }),
    file: itemRoute(triple, async ({ token, id }, [task, entry, hash]) => {
      const seq = checked(itemId, entry, numberError);
      const item = (await this.workerItem(token, id))();
      if (!task || task === 'chat' || !hash || !item.sources.some(source =>
        source.task === task && source.seq === seq && 'files' in source && source.files?.some(f => f.hash === hash)))
        {throw unavailable();}
      return boardFileResponse(this.board.evidence(task, seq, hash, true), hash);
    })
  }));
  async workerInbox(token: string, [action = 'list', ...args]: string[], request: string) {
    const { owner } = this.agentEnrollment(token);
    if (action === 'list' || action === 'search') {
      const [{ filter, query }, page, sort, direction] = checked(inboxPages[action], args,
        'Use inbox list [FILTER] or inbox search TEXT, optionally followed by PAGE, SORT and asc or desc.');
      return this.workerPage(token, { filter, query, page: checked(offset, page ?? '0', numberError), sort, direction });
    }
    const [subject, ...params] = args;
    const id = checked(itemId, subject, numberError);
    const handle = this.inboxItems.get(action);
    if (!handle) throw new Error(itemUsage);
    return handle({ token, owner, id, request }, params);
  }
}
