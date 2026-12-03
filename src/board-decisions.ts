import {recordNativeEnrollment} from './board-writer-park.js';
import { createHash, randomUUID } from 'node:crypto';
import { InactiveBoardPost } from './chat.js';
import type { Delivery } from './types.js';
import type { Store } from './store.js';
import { BoardNotices, type InboxNoticeSender } from './board-notices.js';
import type { BoardService } from './board-service.js';

type Access = 'read' | 'write';
export type DecisionAccess = (owner: string, channel: string, access: Access, message?: string) => Promise<boolean | { name: string }>;
interface Grant { grantId: string; owner: string; agent: string; name: string; task: string; channel: string; boundary: string }
interface Answer { text: string; entry: number; destination?:'chat' }
export const inboxFilters = ['open', 'unread', 'archived'] as const;
export const inboxSorts = ['manual', 'latest', 'channel', 'agent'] as const;
export interface InboxLocation {
  filter: typeof inboxFilters[number];
  sort: typeof inboxSorts[number];
  direction: 'asc' | 'desc';
  page: number;
  afterId?: number;
}
export const defaultInbox: InboxLocation = { filter: 'open', sort: 'manual', direction: 'asc', page: 0 };
export const inboxPageSize = 10;
export class DecisionUnavailable extends Error { }
export class StaleDecision extends Error { }
type DecisionState = 'open' | 'answered' | 'dismissed' | 'done';
interface DecisionRow extends Grant {
  id: number; title: string; anchor: string | null; choices: string; multiple: number; sources: string; version: number; seen: number; state: DecisionState; answer: string | null;
}
const unavailable = () => new DecisionUnavailable('This item or its destination is unavailable.');
const stale = () => new StaleDecision('This item changed. Reopen it to use its current choices.');
const validKey = /^[a-zA-Z0-9._-]{1,80}$/;
// Chat grants are derived from the owner's current consent. Older forum-only readers cannot resolve these IDs.
const chatGrants=`SELECT c.forum,c.agent,'chat' AS task,'dm:'||c.agent AS channel,CAST(c.generation AS TEXT) AS boundary,
  'chat/'||c.forum||'/'||c.agent||'/'||c.generation AS grantId,NULL AS revoked FROM board_chats c
  JOIN board_agents identity ON identity.forum=c.forum AND identity.agent=c.agent AND identity.owner=c.owner
  WHERE c.enabled=1`;
const joined = `FROM (
  SELECT g.forum,g.agent,g.task,g.channel,g.boundary,g.grantId,g.revoked FROM board_agent_grants g
  JOIN board_tasks t ON t.forum=g.forum AND t.id=g.task AND json_extract(t.view,'$.channel')=g.channel
  AND json_extract(t.view,'$.recordAfter')=g.boundary UNION ALL ${chatGrants}
) g JOIN board_agents a ON a.forum=g.forum AND a.agent=g.agent`;
const fields = 'g.grantId,a.owner,a.agent,a.name,g.task,g.channel,g.boundary';
const items = joined + ' JOIN board_decisions d ON d.grantId=g.grantId';

export class BoardDecisions {
  readonly notices: BoardNotices;
  credentialChanged?: (agent: string) => void;
  constructor(private store: Store, private board: BoardService, private postAccess: DecisionAccess, private flush: () => void, sendNotice?: InboxNoticeSender) {
    this.notices = new BoardNotices(store, board.tasks.forum, async (owner, id) => {
      const row = this.find(owner, id);
      if (!row || row.seen || row.state !== 'open' || !await this.permitted(owner, row.channel, 'read')) return false;
      const current = this.find(owner, id);
      return Boolean(current && !current.seen && current.state === 'open');
    }, sendNotice);
    store.db.exec(`CREATE TABLE IF NOT EXISTS board_agents(
      forum TEXT NOT NULL, agent TEXT NOT NULL, owner TEXT NOT NULL, name TEXT NOT NULL, digest TEXT NOT NULL,
      PRIMARY KEY(forum,agent), UNIQUE(forum,digest));
      CREATE TABLE IF NOT EXISTS board_agent_rotations(
      forum TEXT NOT NULL, requestId TEXT NOT NULL, agent TEXT NOT NULL, baseDigest TEXT NOT NULL,
      newDigest TEXT NOT NULL, expires INTEGER NOT NULL, applied INTEGER, PRIMARY KEY(forum,requestId), UNIQUE(forum,newDigest));
      CREATE TABLE IF NOT EXISTS board_retired_credentials(forum TEXT NOT NULL,digest TEXT NOT NULL,PRIMARY KEY(forum,digest));
      CREATE TABLE IF NOT EXISTS board_agent_grants(
      grantId TEXT PRIMARY KEY, forum TEXT NOT NULL, agent TEXT NOT NULL, task TEXT NOT NULL, channel TEXT NOT NULL,
      boundary TEXT NOT NULL, granted INTEGER NOT NULL, revoked INTEGER);
      CREATE UNIQUE INDEX IF NOT EXISTS board_agent_active ON board_agent_grants(forum,agent,task,boundary) WHERE revoked IS NULL;
      CREATE TABLE IF NOT EXISTS board_decisions(
      id INTEGER PRIMARY KEY, grantId TEXT NOT NULL, itemKey TEXT NOT NULL, title TEXT NOT NULL, choices TEXT NOT NULL,
      sources TEXT NOT NULL, anchor TEXT, version INTEGER NOT NULL DEFAULT 1, seen INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL DEFAULT 'open', answer TEXT, UNIQUE(grantId,itemKey));
      CREATE INDEX IF NOT EXISTS board_decision_list ON board_decisions(grantId,state,id);
      CREATE TABLE IF NOT EXISTS board_decision_receipts(
      forum TEXT NOT NULL, owner TEXT NOT NULL, request TEXT NOT NULL, input TEXT NOT NULL, result TEXT NOT NULL,
      PRIMARY KEY(forum,owner,request));
      CREATE TABLE IF NOT EXISTS board_decision_drafts(
      id INTEGER PRIMARY KEY, owner TEXT NOT NULL, note TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS board_inbox_views(
      forum TEXT NOT NULL, owner TEXT NOT NULL, orderVersion INTEGER NOT NULL DEFAULT 0,
      location TEXT, selected INTEGER, PRIMARY KEY(forum,owner));`);
    store.db.transaction(() => {
      const columns = store.db.query<{ name: string }, []>('PRAGMA table_info(board_decisions)').all();
      if (!columns.some(c => c.name === 'rank')) store.db.exec('ALTER TABLE board_decisions ADD COLUMN rank INTEGER');
      if (!columns.some(c => c.name === 'multiple')) store.db.exec('ALTER TABLE board_decisions ADD COLUMN multiple INTEGER NOT NULL DEFAULT 0');
    }).immediate();
  }
  private permitted(owner:string,channel:string,mode:Access,message?:string):ReturnType<DecisionAccess>{
    if(channel.startsWith('dm:'))return this.board.chats.decisionAccess(owner,channel.slice(3),mode,message);
    return this.postAccess(owner,channel,mode,message);
  }
  private get forum() { return this.board.tasks.forum; }
  private digest(token: string) {
    if (!/^[\w-]{43}$/.test(token)) throw new Error('Supply a private agent credential.');
    return createHash('sha256').update(JSON.stringify(['discordex-agent', this.forum, token])).digest('hex');
  }
  pair(token: string, owner: string, name: string) {
    if (!/^\d{15,20}$/.test(owner) || !validKey.test(name)) throw new Error('Supply a Discord user ID and an agent name (letters, digits, dot, underscore or hyphen).');
    const digest = this.digest(token);
    return this.store.db.transaction(() => {
      if (this.retired(digest) || this.store.db.query('SELECT 1 FROM board_agent_rotations WHERE forum=? AND newDigest=? AND applied IS NULL').get(this.forum, digest))
        throw new Error('This credential cannot be used for enrollment.');
      const prior=this.store.db.query<{agent:string;owner:string;name:string},string[]>('SELECT agent,owner,name FROM board_agents WHERE forum=? AND digest=?').get(this.forum,digest);
      if(prior){
        if(prior.owner!==owner || prior.name!==name)throw new Error('That credential already belongs to another enrollment.');
        return prior;
      }
      const agent=randomUUID();
      recordNativeEnrollment(this.store.db,this.forum,agent,owner);
      this.store.db.query('INSERT INTO board_agents VALUES(?,?,?,?,?)').run(this.forum,agent,owner,name,digest);
      return {agent,owner,name};
    }).immediate();
  }
  private retired(digest: string) {
    return this.store.db.query('SELECT 1 FROM board_retired_credentials WHERE forum=? AND digest=?').get(this.forum, digest);
  }
  prepareRotation(token: string, agent: string) {
    const digest = this.digest(token);
    return this.store.db.transaction(() => {
      const identity = this.store.db.query<{ digest: string }, [string, string]>('SELECT digest FROM board_agents WHERE forum=? AND agent=?').get(this.forum, agent);
      if (!identity || this.retired(digest)) throw unavailable();
      const existing = this.store.db.query<{ agent: string; requestId: string; expires: number; applied: number | null; baseDigest: string }, [string, string]>(
        'SELECT agent,requestId,expires,applied,baseDigest FROM board_agent_rotations WHERE forum=? AND newDigest=?').get(this.forum, digest);
      if (existing && existing.agent !== agent) throw unavailable();
      if (existing && (existing.applied || (existing.expires > Date.now() && identity.digest === existing.baseDigest)))
        return { agent, request: existing.requestId, applied: Boolean(existing.applied) };
      if (this.store.db.query('SELECT 1 FROM board_agents WHERE forum=? AND digest=?').get(this.forum, digest))
        throw new Error('Prepare a separate private file for the replacement credential.');
      const request = randomUUID();
      this.store.db.query(`INSERT INTO board_agent_rotations VALUES (?,?,?,?,?,?,NULL) ON CONFLICT(forum,newDigest)
        DO UPDATE SET requestId=excluded.requestId,baseDigest=excluded.baseDigest,expires=excluded.expires`)
        .run(this.forum, request, agent, identity.digest, digest, Date.now() + 15 * 60_000);
      return { agent, request, applied: false };
    }).immediate();
  }
  rotation(owner: string, request: string, confirm = false) {
    const result = this.store.db.transaction(() => {
      const record = this.store.db.query<{ agent: string; name: string; digest: string; baseDigest: string; newDigest: string; applied: number | null; expires: number }, [string, string, string]>(
        `SELECT a.agent,a.name,a.digest,r.baseDigest,r.newDigest,r.applied,r.expires FROM board_agent_rotations r
        JOIN board_agents a ON a.forum=r.forum AND a.agent=r.agent WHERE r.forum=? AND r.requestId=? AND a.owner=?`).get(this.forum, request, owner);
      if (!record) throw unavailable();
      if (record.applied) return { agent: record.agent, name: record.name, applied: true };
      if (record.expires <= Date.now() || record.baseDigest !== record.digest) throw new Error('This rotation expired or another credential was activated. Prepare a new request.');
      if (confirm) {
        this.store.db.query('INSERT INTO board_retired_credentials VALUES (?,?)').run(this.forum, record.digest);
        this.store.db.query('UPDATE board_agents SET digest=? WHERE forum=? AND agent=?').run(record.newDigest, this.forum, record.agent);
        this.store.db.query('UPDATE board_agent_rotations SET applied=? WHERE forum=? AND requestId=?').run(Date.now(), this.forum, request);
      }
      return { agent: record.agent, name: record.name, applied: confirm };
    }).immediate();
    if (confirm && result.applied) this.credentialChanged?.(result.agent);
    return result;
  }
  async link(owner: string, agent: string, channel: string, request: string) {
    const before = this.board.tasks.inThread(channel);
    if (!before?.recordAfter || !await this.permitted(owner, channel, 'write')) throw unavailable();
    return this.store.db.transaction(() => {
      const task = this.board.tasks.inThread(channel);
      const identity = this.store.db.query<{ name: string }, [string, string, string]>('SELECT name FROM board_agents WHERE forum=? AND agent=? AND owner=?').get(this.forum, agent, owner);
      if (!identity || task?.id !== before.id || task.recordAfter !== before.recordAfter) throw unavailable();
      const input = JSON.stringify(['link', agent, channel, task.recordAfter]);
      const prior = this.receipt<{ grantId: string }>(owner, request, input);
      if (prior) {
        const current = this.grant(agent, task.id);
        if (current.grantId !== prior.grantId) throw unavailable();
        return current;
      }
      this.store.db.query(`INSERT INTO board_agent_grants VALUES (?,?,?,?,?,?,?,NULL)
        ON CONFLICT(forum,agent,task,boundary) WHERE revoked IS NULL DO NOTHING`).run(randomUUID(), this.forum, agent, task.id, channel, before.recordAfter!, Date.now());
      const grant = this.grant(agent, task.id);
      this.record(owner, request, input, { grantId: grant.grantId });
      return grant;
    }).immediate();
  }
  revoke(owner: string, grantId: string) {
    const result = this.store.db.query(`UPDATE board_agent_grants SET revoked=COALESCE(revoked,?)
      WHERE forum=? AND grantId=? AND agent IN (SELECT agent FROM board_agents WHERE forum=? AND owner=?)`)
      .run(Date.now(), this.forum, grantId, this.forum, owner);
    if (!result.changes) throw unavailable();
  }
  async grants(owner: string, after = 0) {
    const grants = this.store.db.query<{ cursor: number; grantId: string; agent: string; name: string; channel: string }, [string, string, number]>(`SELECT g.rowid AS cursor,g.grantId,a.agent,a.name,g.channel
      FROM board_agent_grants g JOIN board_agents a ON a.forum=g.forum AND a.agent=g.agent
      WHERE g.forum=? AND a.owner=? AND g.revoked IS NULL AND g.rowid>? ORDER BY g.rowid LIMIT 11`).all(this.forum, owner, after);
    return Promise.all(grants.map(async grant => ({
      ...grant,
      channel: await this.permitted(owner, grant.channel, 'read') ? grant.channel : null
    })));
  }
  private grant(agent: string, task: string) {
    const g = this.store.db.query<Grant, [string, string, string]>(`SELECT ${fields} ${joined} WHERE g.forum=? AND g.agent=? AND g.task=? AND g.revoked IS NULL`).get(this.forum, agent, task);
    if (!g) throw unavailable();
    return g;
  }
  private receipt<T>(owner: string, request: string, input: string): T | undefined {
    const row = this.store.db.query<{ input: string; result: string }, [string, string, string]>(
      'SELECT input,result FROM board_decision_receipts WHERE forum=? AND owner=? AND request=?').get(this.forum, owner, request);
    if (!row) return;
    if (row.input !== input) throw new Error('That response identifier was already used for a different action.');
    return JSON.parse(row.result) as T;
  }
  private record(owner: string, request: string, input: string, result: unknown) {
    this.store.db.query('INSERT INTO board_decision_receipts VALUES (?,?,?,?,?)').run(this.forum, owner, request, input, JSON.stringify(result));
  }
  private find(owner: string, id: number) {
    return this.store.db.query<DecisionRow, [string, string, number]>(`SELECT d.*, ${fields} ${items} WHERE g.forum=? AND a.owner=? AND d.id=? AND g.revoked IS NULL`).get(this.forum, owner, id);
  }
  private row(owner: string, id: number) {
    const row = this.find(owner, id);
    if (!row) throw unavailable();
    return row;
  }
  private async allowedRow(owner: string, id: number, access: Access) {
    const row = this.row(owner, id);
    if (!await this.permitted(owner, row.channel, access, access === 'write' ? row.anchor ?? undefined : undefined)) throw unavailable();
    const current = this.row(owner, id);
    if (row.anchor !== current.anchor) throw stale();
    return current;
  }
  private evidence(grant: Grant, seq: number) {
    if(grant.task==='chat')return this.board.chats.source(grant.owner,grant.agent,seq);
    if (!Number.isSafeInteger(seq) || seq <= this.board.tasks.snapshotDiscussion(this.board.tasks.get(grant.task)).after) return;
    const [entry] = this.board.tasks.events(seq - 1, grant.task);
    if (entry?.seq !== seq || !['message.replied', 'message.edited'].includes(entry.type)) return;
    if (entry.source) {
      const latest = this.board.tasks.source(grant.channel, entry.source.message);
      if (entry.source.channel !== grant.channel || latest?.task !== grant.task || latest.type === 'message.deleted') return;
      return { seq, message: String(entry.source.message) };
    }
    const original = entry.revises ?? seq;
    if (this.board.tasks.withdrawn(grant.task, original)) return;
    return { seq, message: this.store.messageId('board-entry:' + this.forum + ':' + original) };
  }
  private view(row: DecisionRow, human = false) {
    const answer = row.answer ? JSON.parse(row.answer) as Answer : null;
    const projected = answer && row.task!=='chat' ? this.store.db.query<{ message: string | null; blocked: number; retryable: number }, [string, string, string]>(
      'SELECT message,blocked,(blocked=1 AND failure=?) AS retryable FROM outbox WHERE key=? AND channel=?').get(InactiveBoardPost.code, 'board-entry:' + this.forum + ':' + answer.entry, row.channel):null;
    const note = human && row.state === 'open' && this.store.db.query<{ note: string }, [number, string]>(
      'SELECT note FROM board_decision_drafts WHERE id=? AND owner=?').get(row.id, row.owner)?.note;
    return {
      ...(note ? { draft: note } : {}), id: row.id, agent: row.name, agentId:row.agent, destination:row.task==='chat'?'chat':'post', anchor: row.anchor, projected, channel: row.channel, title: row.title, choices: JSON.parse(row.choices) as string[], multiple: Boolean(row.multiple),
      sources: (JSON.parse(row.sources) as number[]).map(seq => this.evidence(row, seq) ?? { seq, message: null, removed: true }),
      orderVersion: this.orderVersion(row.owner), version: row.version, seen: Boolean(row.seen), state: row.state, answer
    };
  }
  ownedAgents(owner: string, after: number) {
    if (!Number.isSafeInteger(after) || after < 0) throw new Error('Invalid agent cursor');
    return this.store.db.query<{cursor:number;agent:string;name:string},[string,string,number]>(
      'SELECT rowid AS cursor,agent,name FROM board_agents WHERE forum=? AND owner=? AND rowid>? ORDER BY rowid LIMIT 21').all(this.forum,owner,after);
  }
  ownsAgent(owner: string, agent: string) {
    return Boolean(this.store.db.query('SELECT 1 FROM board_agents WHERE forum=? AND owner=? AND agent=?').get(this.forum,owner,agent));
  }
  agentEnrollment(token: string) {
    const pair = this.store.db.query<{ agent: string; owner: string }, [string, string]>(
      'SELECT agent,owner FROM board_agents WHERE forum=? AND digest=?').get(this.forum, this.digest(token));
    if (!pair) throw unavailable();
    return pair;
  }
  agentIdentity(token: string) {
    return this.agentEnrollment(token).agent;
  }
  private async agentGrant(token: string, task: string, mode: Access) {
    const g = this.grant(this.agentIdentity(token), task);
    if (!await this.permitted(g.owner, g.channel, mode) || this.grant(g.agent, task).grantId !== g.grantId) throw unavailable();
    return g;
  }
  async proposal(token: string, task: string, key: string, body?: { title: string; choices: string[]; sources: number[]; version?: number; replyTo?: number; multiple?: boolean }) {
    if (!validKey.test(key)) throw new Error('Supply a stable question key of up to 80 characters.');
    const grant = await this.agentGrant(token, task, task==='chat' && !body?'read':'write');
    const resolveAnchor = () => body?.replyTo === undefined ? null : this.evidence(grant, body.replyTo)?.message;
    const anchor = resolveAnchor();
    if (body?.replyTo !== undefined && (!anchor || !await this.permitted(grant.owner, grant.channel, 'write', anchor))) throw unavailable();
    return this.store.db.transaction(() => {
      if (this.agentIdentity(token) !== grant.agent || this.grant(grant.agent, task).grantId !== grant.grantId) throw unavailable();
      const old = this.store.db.query<{ id: number }, [string, string]>('SELECT id FROM board_decisions WHERE grantId=? AND itemKey=?').get(grant.grantId, key);
      if (!body) {
        if (!old) throw unavailable();
        return this.view(this.row(grant.owner, old.id));
      }
      if (anchor !== resolveAnchor()) throw unavailable();
      const { title, choices, sources, version, multiple = false } = body;
      if (!title.trim() || title.length > 360 || choices.length > 20 || choices.some(s => !s.trim() || s.length > 100) ||
        new Set(choices).size !== choices.length || sources.length > 5 || sources.some(seq => !this.evidence(grant, seq)))
        throw new Error('Supply a question (up to 360 characters), up to 20 distinct choices and up to five recorded evidence entries from the answer destination.');
      const options = JSON.stringify(choices), refs = JSON.stringify(sources);
      if (old) {
        const row = this.row(grant.owner, old.id);
        if (row.title !== title || row.choices !== options || row.sources !== refs || row.anchor !== anchor || Boolean(row.multiple) !== multiple) {
          if (row.version !== version) throw stale();
          if (row.state === 'open' && !row.seen) this.notices.changed(grant.owner, row.id);
          this.store.db.query('UPDATE board_decisions SET title=?, choices=?, sources=?, anchor=?, multiple=?, version=version+1 WHERE id=?').run(title, options, refs, anchor ?? null, Number(multiple), old.id);
        }
        return this.view(this.row(grant.owner, old.id));
      }
      if (version !== undefined) throw stale();
      const result = this.store.db.query('INSERT INTO board_decisions(grantId,itemKey,title,choices,sources,anchor,multiple) VALUES (?,?,?,?,?,?,?)').run(grant.grantId, key, title, options, refs, anchor ?? null, Number(multiple));
      this.bumpOrder(grant.owner);
      this.notices.changed(grant.owner, Number(result.lastInsertRowid));
      return this.view(this.row(grant.owner, Number(result.lastInsertRowid)));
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
  private orderVersion(owner: string) {
    return this.store.db.query<{ orderVersion: number }, [string, string]>(
      'SELECT orderVersion FROM board_inbox_views WHERE forum=? AND owner=?').get(this.forum, owner)?.orderVersion ?? 0;
  }
  private bumpOrder(owner: string) {
    this.store.db.query(`INSERT INTO board_inbox_views(forum,owner,orderVersion) VALUES (?,?,1)
      ON CONFLICT(forum,owner) DO UPDATE SET orderVersion=orderVersion+1`).run(this.forum, owner);
  }
  async page(owner: string, location: InboxLocation, except = 0) {
    const { filter, sort, direction, page } = location;
    if (!inboxFilters.includes(filter) || !inboxSorts.includes(sort) || !['asc', 'desc'].includes(direction) ||
      !Number.isSafeInteger(page) || page < 0 || !Number.isSafeInteger(location.afterId ?? 0) || (location.afterId ?? 0) < 0) throw new Error('Invalid Inbox page.');
    const scope = `${items} WHERE g.forum=? AND a.owner=? AND g.revoked IS NULL AND d.id!=? AND d.id>?
      AND (d.state!='open')=? AND (d.seen=0 OR ?=0)`;
    const params = [this.forum, owner, except, location.afterId ?? 0, Number(filter === 'archived'), Number(filter === 'unread')] as const;
    const channels = this.store.db.query<{ channel: string }, [...typeof params]>(
      'SELECT DISTINCT g.channel ' + scope).all(...params);
    const readable: Record<string, string> = Object.create(null);
    for (const { channel } of channels) {
      const allowed = await this.permitted(owner, channel, 'read');
      if (allowed) readable[channel] = (allowed === true ? channel : allowed.name).normalize('NFKC').toLowerCase();
    }
    const visible = scope + ' AND g.channel IN (SELECT key FROM json_each(?))';
    const acl = JSON.stringify(readable);
    const rank = 'COALESCE(d.rank,d.id)';
    const keys = {
      manual: [rank, 'd.id'], latest: ['d.id'], agent: ['a.name COLLATE NOCASE', rank, 'd.id'],
      channel: ["(SELECT value FROM json_each(?) WHERE key=g.channel) COLLATE NOCASE", rank, 'd.id']
    }[sort];
    const order = keys.map(k => k + (direction === 'desc' ? ' DESC' : ' ASC')).join(',');
    return this.store.db.transaction(() => {
      const count = this.store.db.query<{ count: number }, [...typeof params, string]>('SELECT COUNT(*) AS count ' + visible).get(...params, acl)!.count;
      const pages = Math.max(1, Math.ceil(count / inboxPageSize));
      const current = Math.min(page, pages - 1);
      const records = this.store.db.query<{ id: number; title: string; seen: number }, (string | number)[]>(
        'SELECT d.id,d.title,d.seen ' + visible + ' ORDER BY ' + order + ' LIMIT ? OFFSET ?').all(...params, acl, ...(sort === 'channel' ? [acl] : []), inboxPageSize, current * inboxPageSize);
      return { items: records, count, location: { ...location, page: current }, pages, orderVersion: this.orderVersion(owner) };
    })();
  }
  async markRead(owner: string, ids: number[]) {
    if (!ids.length || ids.length > inboxPageSize || ids.some(id => !Number.isSafeInteger(id) || id < 1)) throw new Error('Select a page of questions to mark read.');
    const channels = new Set(ids.map(id => this.row(owner, id).channel));
    for (const channel of channels) if (!await this.permitted(owner, channel, 'read')) throw unavailable();
    this.store.db.transaction(() => {
      for (const id of ids) this.row(owner, id);
      this.store.db.query('UPDATE board_decisions SET seen=1 WHERE id IN (SELECT value FROM json_each(?))').run(JSON.stringify(ids));
    }).immediate();
  }
  async move(owner: string, id: number, neighbor: number | null, side: 'before' | 'after', version: number, request: string) {
    if (id === neighbor || (neighbor === null && side !== 'after')) throw new Error('Choose another question.');
    await this.allowedRow(owner, id, 'read');
    if (neighbor !== null) await this.allowedRow(owner, neighbor, 'read');
    this.store.db.transaction(() => {
      this.row(owner, id);
      if (neighbor !== null) this.row(owner, neighbor);
      const input = JSON.stringify(['move', id, neighbor, side, version]);
      if (this.receipt(owner, request, input)) return;
      if (version !== this.orderVersion(owner)) throw new Error('Your Inbox order changed. Open Move again.');
      // Reassign existing rank slots so new questions (whose rank defaults to their ID) always append.
      const rows = this.store.db.query<{ id: number; rank: number }, [string, string]>(`SELECT d.id,COALESCE(d.rank,d.id) AS rank
        FROM board_decisions d JOIN (SELECT forum,agent,grantId FROM board_agent_grants UNION ALL SELECT forum,agent,grantId FROM (${chatGrants})) g
        ON g.grantId=d.grantId JOIN board_agents a ON a.forum=g.forum AND a.agent=g.agent
        WHERE a.forum=? AND a.owner=? ORDER BY rank,d.id`).all(this.forum, owner);
      const ordered = rows.map(r => r.id).filter(i => i !== id);
      const position = neighbor === null ? ordered.length : ordered.indexOf(neighbor) + Number(side === 'after');
      ordered.splice(position, 0, id);
      const write = this.store.db.query('UPDATE board_decisions SET rank=? WHERE id=?');
      let changed = false;
      rows.forEach((old, i) => {
        if (old.id !== ordered[i]) {
          write.run(old.rank, ordered[i]!);
          changed = true;
        }
      });
      if (changed) this.bumpOrder(owner);
      this.record(owner, request, input, true);
    }).immediate();
  }
  async inspect(owner: string, id: number) {
    return this.view(await this.allowedRow(owner, id, 'read'), true);
  }
  async open(owner: string, id: number) {
    await this.allowedRow(owner, id, 'read');
    const row = this.row(owner, id);
    this.store.db.query('UPDATE board_decisions SET seen=1 WHERE id=?').run(id);
    return this.view({ ...row, seen: 1 }, true);
  }
  async preserveDraft(owner: string, id: number, note: string) {
    await this.allowedRow(owner, id, 'read');
    const row = this.row(owner, id);
    if (row.state === 'open' && note.trim() && note.length <= 1200)
      this.store.db.query('INSERT INTO board_decision_drafts(id,owner,note) VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET note=excluded.note').run(id, owner, note);
    return this.view(row, true);
  }
  async change(owner: string, id: number, version: number, action: 'dismissed' | 'done' | 'restore', request: string) {
    await this.allowedRow(owner, id, 'read');
    return this.store.db.transaction(() => {
      const row = this.row(owner, id);
      const input = JSON.stringify([action, id, version]);
      if (this.receipt(owner, request, input)) return this.view(row);
      if (row.version !== version || (action === 'restore') === (row.state === 'open')) throw stale();
      this.store.db.query('UPDATE board_decisions SET state=?,version=version+1 WHERE id=?').run(action === 'restore' ? 'open' : action, id);
      this.store.db.query('DELETE FROM board_decision_drafts WHERE id=?').run(id);
      this.record(owner, request, input, true);
      return this.view(this.row(owner, id), true);
    }).immediate();
  }
  async answer(owner: string, id: number, version: number, selection: number[], note: string, request: string) {
    const authorized = await this.allowedRow(owner, id, 'write');
    const commit=(chatPost?:(request:string,text:string,replyTo:number|null)=>number)=>{
      const row = this.row(owner, id);
      if (row.anchor !== authorized.anchor) throw stale();
      // Preserve receipt identity for one-choice and text-only controls issued by earlier versions.
      const input = JSON.stringify(['answer', id, version, selection.length > 1 ? selection : selection[0] ?? null, note]);
      const prior = this.receipt<Answer>(owner, request, input);
      if (prior) return prior;
      let result: Answer;
      if (row.state === 'answered' && row.answer) result = JSON.parse(row.answer);
      else {
        if (row.version !== version || row.state !== 'open') throw stale();
        const choices: string[] = JSON.parse(row.choices);
        if ((!row.multiple && selection.length > 1) || new Set(selection).size !== selection.length ||
          selection.some(i => !Number.isSafeInteger(i) || !choices[i])) throw new Error('Choose valid, distinct answers from this question.');
        const text = [...selection.map(i => choices[i]!), note.trim()].filter(Boolean).join('\n');
        if (!text || note.length > 1200) throw new Error('Supply a choice or a written answer (up to 1200 characters).');
        const key='decision:'+id+':'+version;
        if(row.task==='chat'){
          if(!chatPost)throw unavailable();
          result={text,entry:chatPost(key,text,row.anchor?Number(row.anchor):null),destination:'chat'};
        }else{
          const {seq}=this.board.post('discord:'+owner,key,input,row.task,{text,...(row.anchor?{replyTo:row.anchor}:{})},[],{owner,id});
          result={text,entry:seq};
        }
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
    const { entry } = JSON.parse(row.answer) as Answer;
    const key = 'board-entry:' + this.forum + ':' + entry;
    const saved = this.store.db.query<{ payload: string }, [string, string]>('SELECT payload FROM outbox WHERE key=? AND channel=?').get(key, row.channel);
    const task = saved && (JSON.parse(saved.payload) as Delivery).boardTask;
    if (task?.decision?.id !== id || task.decision.owner !== owner || !await this.canDeliver(owner, id, row.channel, task.replyTo)) throw unavailable();
    const current = this.row(owner, id);
    if (current.answer !== row.answer) throw stale();
    this.store.db.query('UPDATE outbox SET blocked=0,nextAttempt=0,failure=NULL WHERE key=? AND failure=? AND pending=1')
      .run(key, InactiveBoardPost.code);
    this.flush();
    return this.view(current, true);
  }
  async canDeliver(owner: string, id: number, channel: string, message?: string) {
    if(channel.startsWith('dm:'))return false;
    const active = () => this.store.db.query(`SELECT 1 ${items} WHERE g.forum=? AND a.owner=? AND d.id=? AND g.channel=? AND g.revoked IS NULL`).get(this.forum, owner, id, channel);
    return Boolean(active() && await this.permitted(owner, channel, 'write', message) && active());
  }
}
