import { decisionEvidence, type DecisionBlock, type DecisionReference } from './decision-evidence.js';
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
  description: string; blocks: string; id: number; title: string; anchor: string | null; choices: string; multiple: number; sources: string; version: number; seen: number; state: DecisionState; answer: string | null;
}
const unavailable = () => new DecisionUnavailable('This item or its destination is unavailable.');
const stale = () => new StaleDecision('This item changed. Reopen it to use its current choices.');
const validKey = /^[a-zA-Z0-9._-]{1,80}$/;
// Chat grants are derived from the owner's current consent. Older forum-only readers cannot resolve these IDs.
const chatGrants=`SELECT c.forum,c.agent,'chat' AS task,'dm:'||c.agent AS channel,CAST(c.generation AS TEXT) AS boundary,
  'chat/'||c.forum||'/'||c.agent||'/'||c.generation AS grantId,NULL AS revoked FROM board_chats c
  JOIN board_agents identity ON identity.forum=c.forum AND identity.agent=c.agent AND identity.owner=c.owner
  WHERE c.enabled=1`;
const activeGrants = `(
  SELECT g.forum,g.agent,g.task,g.channel,g.boundary,g.grantId,g.revoked FROM board_agent_grants g
  JOIN board_tasks t ON t.forum=g.forum AND t.id=g.task AND json_extract(t.view,'$.channel')=g.channel
  AND json_extract(t.view,'$.recordAfter')=g.boundary UNION ALL ${chatGrants}
)`;
const joined = `FROM ${activeGrants} g JOIN board_enabled_agents a ON a.forum=g.forum AND a.agent=g.agent`;
const fields = 'g.grantId,a.owner,a.agent,a.name,g.task,g.channel,g.boundary';
const items = joined + ` JOIN board_decisions d ON d.grantId=g.grantId AND NOT EXISTS (
  SELECT 1 FROM board_decision_audiences s WHERE s.item=d.id AND NOT EXISTS (
    SELECT 1 FROM ${activeGrants} live WHERE live.grantId=s.grantId AND live.revoked IS NULL))`;

export class BoardDecisions {
  readonly notices: BoardNotices;
  credentialChanged?: (agent: string) => void;
  constructor(private store: Store, private board: BoardService, private postAccess: DecisionAccess, private flush: () => void, sendNotice?: InboxNoticeSender) {
    this.notices = new BoardNotices(store, board.tasks.forum, async (owner, id) => {
      try {
        const row = await this.allowedRow(owner,id,'read');
        return !row.seen && row.state === 'open';
      } catch (error) {
        if (error instanceof DecisionUnavailable || error instanceof StaleDecision) return false;
        throw error;
      }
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
      CREATE TABLE IF NOT EXISTS board_decision_audiences(
      item INTEGER NOT NULL,grantId TEXT NOT NULL,channel TEXT NOT NULL,PRIMARY KEY(item,grantId));
      CREATE TABLE IF NOT EXISTS board_inbox_delegation(
      grantId TEXT PRIMARY KEY, enabled INTEGER NOT NULL, version INTEGER NOT NULL);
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
      if (!columns.some(c => c.name === 'description')) store.db.exec("ALTER TABLE board_decisions ADD COLUMN description TEXT NOT NULL DEFAULT ''");
      if (!columns.some(c => c.name === 'blocks')) store.db.exec("ALTER TABLE board_decisions ADD COLUMN blocks TEXT NOT NULL DEFAULT '[]'");
      if (!columns.some(c => c.name === 'rank')) store.db.exec('ALTER TABLE board_decisions ADD COLUMN rank INTEGER');
      if (!columns.some(c => c.name === 'multiple')) store.db.exec('ALTER TABLE board_decisions ADD COLUMN multiple INTEGER NOT NULL DEFAULT 0');
    }).immediate();
  }
  private permitted(owner:string,channel:string,mode:Access,message?:string):ReturnType<DecisionAccess>{
    if(channel.startsWith('dm:'))return this.board.chats.decisionAccess(owner,channel.slice(3),mode,message);
    return this.postAccess(owner,channel,mode,message);
  }
  private get forum() { return this.board.tasks.forum; }
  credentialDigest(token: string) {
    if (!/^[\w-]{43}$/.test(token)) throw new Error('Supply a private agent credential.');
    return createHash('sha256').update(JSON.stringify(['discordex-agent', this.forum, token])).digest('hex');
  }
  pair(token: string, owner: string, name: string, existingOnly = false) {
    this.board.memberAccess.assertActor('discord:'+owner);
    if (!/^\d{15,20}$/.test(owner) || !validKey.test(name)) throw new Error('Supply a Discord user ID and an agent name (letters, digits, dot, underscore or hyphen).');
    const digest = this.credentialDigest(token);
    return this.store.db.transaction(() => {
      if (this.retired(digest) || this.store.db.query('SELECT 1 FROM board_agent_rotations WHERE forum=? AND newDigest=? AND applied IS NULL').get(this.forum, digest))
        throw new Error('This credential cannot be used for enrollment.');
      const prior=this.store.db.query<{agent:string;owner:string;name:string},string[]>('SELECT agent,owner,name FROM board_agents WHERE forum=? AND digest=?').get(this.forum,digest);
      if(prior){
        if (!this.board.agentAccess.canManageKey(prior.agent)) throw unavailable();
        if(prior.owner!==owner || prior.name!==name)throw new Error('That credential already belongs to another enrollment.');
        return prior;
      }
      if (existingOnly) throw Error('New workers need an owner-approved enrollment invitation.');
      if (this.store.db.query(`SELECT 1 FROM board_agent_access s JOIN board_agents a ON a.forum=s.forum AND a.agent=s.agent
          WHERE s.forum=? AND s.suspended=1 AND a.owner=? AND a.name=? COLLATE NOCASE`).get(this.forum,owner,name)) throw unavailable();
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
    const digest = this.credentialDigest(token);
    return this.store.db.transaction(() => {
      if (!this.board.agentAccess.canManageKey(agent)) throw unavailable();
      const identity = this.store.db.query<{ digest: string }, [string, string]>('SELECT digest FROM board_active_enrollments WHERE forum=? AND agent=?').get(this.forum, agent);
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
        JOIN board_active_enrollments a ON a.forum=r.forum AND a.agent=r.agent WHERE r.forum=? AND r.requestId=? AND a.owner=?`).get(this.forum, request, owner);
      if (!record || !this.board.agentAccess.canManageKey(record.agent)) throw unavailable();
      if (record.applied) return { agent: record.agent, name: record.name, applied: true };
      if (record.expires <= Date.now() || record.baseDigest !== record.digest) throw new Error('This rotation expired or another credential was activated. Prepare a new request.');
      if (confirm) {
        if (!record.digest.startsWith('revoked:')) this.store.db.query('INSERT INTO board_retired_credentials VALUES (?,?)').run(this.forum, record.digest);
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
      const identity = this.store.db.query<{ name: string }, [string, string, string]>('SELECT name FROM board_enabled_agents WHERE forum=? AND agent=? AND owner=?').get(this.forum, agent, owner);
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
  private delegation(grant: string) {
    return (
      this.store.db
        .query<
          { enabled: number; version: number },
          [string]
        >('SELECT enabled,version FROM board_inbox_delegation WHERE grantId=?')
        .get(grant) ?? { enabled: 0, version: 0 }
    );
  }
  private delegateTarget(owner: string, channel: string, grantId: string) {
    const target = this.store.db
      .query<{ agent: string; accessVersion: number }, string[]>(
        `SELECT g.agent,a.accessVersion FROM ${activeGrants} g JOIN board_enabled_agents a USING(forum,agent)
       WHERE g.forum=? AND a.owner=? AND g.channel=? AND g.grantId=? AND g.revoked IS NULL`
      )
      .get(this.forum, owner, channel, grantId);
    if (!target || this.board.transferred()) throw unavailable();
    return target;
  }
  delegateControl(owner: string, channel: string, grant: string) {
    const { accessVersion } = this.delegateTarget(owner, channel, grant);
    const { enabled, version } = this.delegation(grant);
    const token = this.board.browser.save('discord:' + owner, channel, {
      kind: 'inboxDelegate',
      grant,
      enabled: !enabled,
      version,
      accessVersion
    });
    return { enabled: !!enabled, token };
  }
  async confirmDelegation(owner: string, channel: string, token: string) {
    const actor = 'discord:' + owner,
      panel = this.board.browser.load(actor, channel, token);
    if (panel.kind !== 'inboxDelegate' || !(await this.permitted(owner, channel, 'write'))) throw unavailable();
    return this.store.db
      .transaction(() => {
        this.board.browser.load(actor, channel, token);
        if (this.delegateTarget(owner, channel, panel.grant).accessVersion !== panel.accessVersion) throw unavailable();
        const current = this.delegation(panel.grant);
        const input = JSON.stringify(['delegate', panel.grant, panel.version, panel.enabled]);
        if (this.receipt(owner, token, input)) return !!current.enabled;
        if (current.version !== panel.version) throw stale();
        this.store.db
          .query(
            `INSERT INTO board_inbox_delegation VALUES(?,?,?) ON CONFLICT(grantId)
        DO UPDATE SET enabled=excluded.enabled,version=excluded.version`
          )
          .run(panel.grant, Number(panel.enabled), current.version + 1);
        this.record(owner, token, input, true);
        return panel.enabled;
      })
      .immediate();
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
      delegatesInbox: !!this.delegation(grant.grantId).enabled,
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
  private checked(previous: DecisionRow) {
    const current = this.row(previous.owner, previous.id);
    if (previous.anchor !== current.anchor || previous.sources !== current.sources) throw stale();
    return current;
  }
  private async allowedRow(owner: string, id: number, access: Access) {
    const row = this.row(owner, id);
    const channels = this.store.db.query<{channel:string},[number]>('SELECT DISTINCT channel FROM board_decision_audiences WHERE item=?').all(id);
    for (const source of channels) if (!await this.permitted(owner, source.channel, 'read')) throw unavailable();
    if (!await this.permitted(owner, row.channel, access, access === 'write' ? row.anchor ?? undefined : undefined)) throw unavailable();
    return this.checked(row);
  }
  private evidence(grant: Grant, seq: number) {
    return grant.task === 'chat' ? this.board.chats.source(grant.owner, grant.agent, seq)
      : this.board.decisionEvidence(grant.task, grant.channel, seq);
  }
  private source(row: Grant, ref: DecisionReference, includeFiles=false) {
    const g = typeof ref === 'number' ? row : this.grant(row.agent, ref.task);
    const seq = typeof ref === 'number' ? ref : ref.seq;
    const found = (includeFiles && g.task!=='chat' ? this.board.decisionEvidence(g.task,g.channel,seq,true) : this.evidence(g, seq)) ?? {seq, message:null, removed:true as const};
    return { ...found, task:g.task, channel:g.channel };
  }
  private view(row: DecisionRow, human = false, includeFiles=false) {
    const answer = row.answer ? JSON.parse(row.answer) as Answer : null;
    const projected = answer && row.task!=='chat' ? this.store.db.query<{ message: string | null; blocked: number; retryable: number }, [string, string, string]>(
      'SELECT message,blocked,(blocked=1 AND failure=?) AS retryable FROM outbox WHERE key=? AND channel=?').get(InactiveBoardPost.code, 'board-entry:' + this.forum + ':' + answer.entry, row.channel):null;
    const note = human && row.state === 'open' && this.store.db.query<{ note: string }, [number, string]>(
      'SELECT note FROM board_decision_drafts WHERE id=? AND owner=?').get(row.id, row.owner)?.note;
    return {
      ...(note ? { draft: note } : {}), id: row.id, agent: row.name, agentId:row.agent, destination:row.task==='chat'?'chat':'post', anchor: row.anchor, projected, channel: row.channel, title: row.title, choices: JSON.parse(row.choices) as string[], multiple: Boolean(row.multiple),
      description: row.description, blocks: JSON.parse(row.blocks) as DecisionBlock[],
      sources: (JSON.parse(row.sources) as DecisionReference[]).map(ref => this.source(row, ref, includeFiles)),
      orderVersion: this.orderVersion(row.owner), version: row.version, seen: Boolean(row.seen), state: row.state, answer
    };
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
  ownsAgent(owner: string, agent: string) {
    return Boolean(this.store.db.query('SELECT 1 FROM board_enabled_agents WHERE forum=? AND owner=? AND agent=?').get(this.forum,owner,agent));
  }
  readerEnrollment(token: string) {
    return this.board.agentAccess.readerForDigest(this.credentialDigest(token));
  }
  knownEnrollment(token: string) {
    return this.store.db.query<{ agent: string; owner: string; accessVersion: number }, [string, string]>(
      'SELECT agent,owner,accessVersion FROM board_enabled_agents WHERE forum=? AND digest=?').get(this.forum, this.credentialDigest(token));
  }
  agentEnrollment(token:string) {
    const pair=this.knownEnrollment(token);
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
  async proposal(token: string, task: string, key: string, body?: { title: string; choices: string[]; sources: number[]; version?: number; replyTo?: number; multiple?: boolean; details?: unknown }) {
    if (!validKey.test(key)) throw new Error('Supply a stable question key of up to 80 characters.');
    const grant = await this.agentGrant(token, task, task==='chat' && !body?'read':'write');
    const resolveAnchor = () => body?.replyTo === undefined ? null : this.evidence(grant, body.replyTo)?.message;
    const anchor = resolveAnchor();
    if (body?.replyTo !== undefined && (!anchor || !await this.permitted(grant.owner, grant.channel, 'write', anchor))) throw unavailable();
    const content = body && decisionEvidence(task, body.sources, body.details);
    const grants = new Map<string, Grant>();
    for (const ref of content?.sources ?? []) {
      if (typeof ref === 'number' || grants.has(ref.task)) continue;
      grants.set(ref.task, await this.agentGrant(token, ref.task, 'read'));
    }
    const old = this.store.db.query<{id:number},[string,string]>('SELECT id FROM board_decisions WHERE grantId=? AND itemKey=?').get(grant.grantId, key);
    const authorized = old && await this.allowedRow(grant.owner, old.id, 'read');
    return this.store.db.transaction(() => {
      if (this.agentIdentity(token) !== grant.agent || this.grant(grant.agent, task).grantId !== grant.grantId) throw unavailable();
      const existing = this.store.db.query<{id:number},[string,string]>('SELECT id FROM board_decisions WHERE grantId=? AND itemKey=?').get(grant.grantId, key);
      if (existing?.id !== old?.id) throw stale();
      if (authorized) this.checked(authorized);
      for (const g of grants.values()) if (this.grant(grant.agent, g.task).grantId !== g.grantId) throw unavailable();
      if (!body) {
        if (!old) throw unavailable();
        const item = this.view(this.row(grant.owner, old.id));
        if (item.sources.some(s => 'removed' in s)) throw unavailable();
        return item;
      }
      if (anchor !== resolveAnchor()) throw unavailable();
      const { title, choices, version, multiple = false } = body;
      const { sources, description, blocks } = content!;
      if (!title.trim() || title.length > 360 || choices.length > 20 || choices.some(s => !s.trim() || s.length > 100) ||
        new Set(choices).size !== choices.length || sources.some(ref => !this.evidence(typeof ref === 'number' ? grant : grants.get(ref.task)!, typeof ref === 'number' ? ref : ref.seq)))
        throw new Error('Supply a question (up to 360 characters), up to 20 distinct choices and recorded evidence entries visible to the agent and owner.');
      const options = JSON.stringify(choices), refs = JSON.stringify(sources), ordered = JSON.stringify(blocks);
      const bind = (id:number) => {
        this.store.db.query('DELETE FROM board_decision_audiences WHERE item=?').run(id);
        const insert = this.store.db.query('INSERT INTO board_decision_audiences(item,grantId,channel) VALUES(?,?,?)');
        for (const g of grants.values()) insert.run(id,g.grantId,g.channel);
      };
      if (old) {
        const row = this.row(grant.owner, old.id);
        if (row.description !== description || row.blocks !== ordered || row.title !== title || row.choices !== options || row.sources !== refs || row.anchor !== anchor || Boolean(row.multiple) !== multiple) {
          if (row.version !== version) throw stale();
          if (row.state === 'open' && !row.seen) this.notices.changed(grant.owner, row.id);
          this.store.db.query('UPDATE board_decisions SET title=?, choices=?, sources=?, anchor=?, multiple=?, description=?, blocks=?, version=version+1 WHERE id=?').run(title, options, refs, anchor ?? null, Number(multiple), description, ordered, old.id);
          bind(old.id);
        }
        return this.view(this.row(grant.owner, old.id));
      }
      if (version !== undefined) throw stale();
      const result = this.store.db.query('INSERT INTO board_decisions(grantId,itemKey,title,choices,sources,anchor,multiple,description,blocks) VALUES (?,?,?,?,?,?,?,?,?)').run(grant.grantId, key, title, options, refs, anchor ?? null, Number(multiple), description, ordered);
      bind(Number(result.lastInsertRowid));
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
      'WITH candidates AS (SELECT d.id,g.channel ' + scope + ') SELECT channel FROM candidates UNION SELECT s.channel FROM board_decision_audiences s JOIN candidates c ON c.id=s.item').all(...params);
    const readable: Record<string, string> = Object.create(null);
    for (const { channel } of channels) {
      const allowed = await this.permitted(owner, channel, 'read');
      if (allowed) readable[channel] = (allowed === true ? channel : allowed.name).normalize('NFKC').toLowerCase();
    }
    const visible = scope + ` AND g.channel IN (SELECT key FROM json_each(?)) AND NOT EXISTS (
      SELECT 1 FROM board_decision_audiences s WHERE s.item=d.id AND s.channel NOT IN (SELECT key FROM json_each(?)))`;
    const acl = JSON.stringify(readable);
    const rank = 'COALESCE(d.rank,d.id)';
    const keys = {
      manual: [rank, 'd.id'], latest: ['d.id'], agent: ['a.name COLLATE NOCASE', rank, 'd.id'],
      channel: ["(SELECT value FROM json_each(?) WHERE key=g.channel) COLLATE NOCASE", rank, 'd.id']
    }[sort];
    const order = keys.map(k => k + (direction === 'desc' ? ' DESC' : ' ASC')).join(',');
    return this.store.db.transaction(() => {
      const count = this.store.db.query<{ count: number }, [...typeof params, string, string]>('SELECT COUNT(*) AS count ' + visible).get(...params, acl, acl)!.count;
      const pages = Math.max(1, Math.ceil(count / inboxPageSize));
      const current = Math.min(page, pages - 1);
      const records = this.store.db.query<{ id: number; title: string; seen: number }, (string | number)[]>(
        'SELECT d.id,d.title,d.seen ' + visible + ' ORDER BY ' + order + ' LIMIT ? OFFSET ?').all(...params, acl, acl, ...(sort === 'channel' ? [acl] : []), inboxPageSize, current * inboxPageSize);
      return { items: records, count, location: { ...location, page: current }, pages, orderVersion: this.orderVersion(owner) };
    })();
  }
  // A link is scoped to one post incarnation. Sharing the owner's Discord identity grants no sibling access.
  private workerScope(token: string, id: number) {
    if (this.board.transferred()) throw unavailable();
    const reader = this.agentEnrollment(token),
      row = this.row(reader.owner, id);
    const own = reader.agent === row.agent;
    const tasks = new Set([row.task]);
    for (const ref of JSON.parse(row.sources) as DecisionReference[]) if (typeof ref !== 'number') tasks.add(ref.task);
    const grants = [...tasks].map((task) => {
      const source = this.grant(row.agent, task),
        linked = this.grant(reader.agent, task);
      if (source.channel !== linked.channel || source.boundary !== linked.boundary) throw unavailable();
      return { task, channel: source.channel, source: source.grantId, reader: linked.grantId };
    });
    const delegation = this.delegation(grants[0]!.reader);
    if (!own && !delegation.enabled) throw unavailable();
    const generations = this.store.db
      .query<
        { agent: string; accessVersion: number },
        string[]
      >('SELECT agent,accessVersion FROM board_enabled_agents WHERE forum=? AND agent IN (?,?) ORDER BY agent')
      .all(this.forum, reader.agent, row.agent);
    const fingerprint = JSON.stringify([
      reader.agent,
      row.grantId,
      row.sources,
      row.anchor,
      grants,
      generations,
      own ? null : delegation.version
    ]);
    return { row, grants, fingerprint };
  }

  private async workerItem(token: string, id: number, reads = new Map<string, Promise<boolean | { name: string }>>()) {
    const before = this.workerScope(token, id);
    let channelName = before.row.channel;
    for (const g of before.grants) {
      const message = g.task === before.row.task ? (before.row.anchor ?? undefined) : undefined;
      const key = JSON.stringify([g.channel, message]);
      let permission = reads.get(key);
      if (!permission) {
        permission = this.permitted(before.row.owner, g.channel, 'read', message);
        reads.set(key, permission);
      }
      const allowed = await permission;
      if (!allowed) throw unavailable();
      if (g.task === before.row.task && allowed !== true) channelName = allowed.name;
    }
    // The caller runs this again inside its final SQLite read or write, after any further asynchronous checks.
    return () => {
      const live = this.workerScope(token, id);
      if (live.fingerprint !== before.fingerprint) throw unavailable();
      const item = this.view(live.row, false, true);
      if (item.sources.some((s) => 'removed' in s)) throw unavailable();
      if (item.answer) {
        const current = this.evidence(live.row, item.answer.entry);
        item.answer = current ? { ...item.answer, text: current.text } : null;
      }
      return { ...item, channelName };
    };
  }

  private async workerPage(
    token: string,
    filter: string,
    query: string,
    page: number,
    sort: InboxLocation['sort'],
    direction: InboxLocation['direction']
  ) {
    const identity = this.store.db.query<{ agent: string; owner: string; accessVersion: number }, string[]>(
      'SELECT agent,owner,accessVersion FROM board_enabled_agents WHERE forum=? AND digest=?'
    );
    const digest = this.credentialDigest(token),
      reader = identity.get(this.forum, digest);
    if (!reader || this.board.transferred()) throw unavailable();
    const { owner, agent } = reader,
      orderVersion = this.orderVersion(owner);
    const ids = this.store.db
      .query<{ id: number }, string[]>(
        `SELECT d.id ${items} WHERE g.forum=? AND a.owner=?
        AND g.revoked IS NULL AND (g.agent=? OR EXISTS(SELECT 1 FROM board_agent_grants h
        JOIN board_inbox_delegation p ON p.grantId=h.grantId AND p.enabled=1 WHERE h.forum=g.forum
        AND h.agent=? AND h.task=g.task AND h.channel=g.channel AND h.boundary=g.boundary AND h.revoked IS NULL))
        ORDER BY COALESCE(d.rank,d.id),d.id`
      )
      .all(this.forum, owner, agent, agent);
    const reads = new Map<string, Promise<boolean | { name: string }>>();
    const visible: Array<Awaited<ReturnType<BoardDecisions['workerItem']>>> = [];
    for (const { id } of ids) {
      try {
        visible.push(await this.workerItem(token, id, reads));
      } catch (e) {
        if (!(e instanceof DecisionUnavailable)) throw e;
      }
    }
    return this.store.db.transaction(() => {
      if (identity.get(this.forum, digest)?.accessVersion !== reader.accessVersion || this.board.transferred())
        throw unavailable();
      if (this.orderVersion(owner) !== orderVersion) throw Error('The Inbox order changed. Reload this page.');
      const matches = [];
      for (const item of visible) {
        try {
          const v = item();
          if (
            (filter === 'open' && v.state !== 'open') ||
            (filter === 'unread' && (v.seen || v.state !== 'open')) ||
            (filter === 'archived' && v.state === 'open')
          )
            continue;
          if (
            query &&
            ![
              v.title,
              v.description,
              ...v.choices,
              ...v.blocks.flatMap((b) => (b.type === 'text' ? [b.text] : [])),
              ...v.sources.flatMap((s) => ('text' in s ? [s.text] : []))
            ].some((s) => s.toLowerCase().includes(query))
          )
            continue;
          matches.push({
            id: v.id,
            title: v.title,
            version: v.version,
            state: v.state,
            seen: v.seen,
            agent: v.agentId,
            agentName: v.agent,
            channelName: v.channelName
          });
        } catch (e) {
          if (!(e instanceof DecisionUnavailable)) throw e;
        }
      }
      if (sort === 'latest') matches.sort((a, b) => a.id - b.id);
      if (sort === 'agent' || sort === 'channel') {
        const key = sort === 'agent' ? 'agentName' : 'channelName';
        matches.sort((a, b) => {
          const left = a[key].normalize('NFKC').toLowerCase(),
            right = b[key].normalize('NFKC').toLowerCase();
          return left < right ? -1 : left > right ? 1 : 0;
        });
      }
      if (direction === 'desc') matches.reverse();
      const pages = Math.max(1, Math.ceil(matches.length / inboxPageSize)),
        current = Math.min(page, pages - 1);
      return {
        items: matches.slice(current * inboxPageSize, (current + 1) * inboxPageSize),
        count: matches.length,
        sort,
        direction,
        page: current,
        pages,
        orderVersion
      };
    })();
  }

  async workerInbox(token: string, args: string[], request: string) {
    const { owner } = this.agentEnrollment(token);
    const [action = 'list', subject, ...params] = args;
    const number = (value: string | undefined, min: number) => {
      if (!value || !/^[0-9]+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < min)
        throw Error('Use a valid Inbox item, page or version number.');
      return Number(value);
    };
    if (action === 'list' || action === 'search') {
      const filter = action === 'list' ? (subject ?? 'open') : 'all',
        query = action === 'search' ? (subject ?? '').trim().toLowerCase() : '';
      const sort = inboxSorts.find((s) => s === (params[1] ?? 'manual')),
        direction = params[2] ?? 'asc';
      if (
        params.length > 3 ||
        !sort ||
        (direction !== 'asc' && direction !== 'desc') ||
        (action === 'search' && (!query || query.length > 200)) ||
        !['all', 'open', 'archived', 'unread'].includes(filter)
      )
        throw Error('Use inbox list [FILTER] or inbox search TEXT, optionally followed by PAGE, SORT and asc or desc.');
      return this.workerPage(token, filter, query, params[0] === undefined ? 0 : number(params[0], 0), sort, direction);
    }
    const id = number(subject, 1);
    if (action === 'get' && params.length === 0) return (await this.workerItem(token, id))();
    if ((action === 'done' || action === 'dismiss' || action === 'restore') && params.length === 1)
      return this.change(owner, id, number(params[0], 1), action === 'dismiss' ? 'dismissed' : action, request, token);
    if (action === 'move' && params.length === 3) {
      const [side, neighbor, version] = params;
      if (side !== 'before' && side !== 'after') throw Error('Choose before or after for an Inbox move.');
      const orderVersion = await this.move(
        owner,
        id,
        neighbor === 'end' ? null : number(neighbor, 1),
        side,
        number(version, 0),
        request,
        token
      );
      return { moved: id, orderVersion };
    }
    if (action === 'file' && params.length === 3) {
      const [task, entry, hash] = params,
        seq = number(entry, 1);
      const item = (await this.workerItem(token, id))();
      if (
        !task ||
        task === 'chat' ||
        !hash ||
        !item.sources.some(
          (s) =>
            s.task === task && s.seq === seq && 'files' in s && s.files?.some((f: { hash: string }) => f.hash === hash)
        )
      )
        throw unavailable();
      const bytes = this.board.evidence(task, seq, hash, true);
      return new Response(new Uint8Array(bytes), {
        headers: {
          'x-diswarm-size': String(bytes.length),
          'x-diswarm-sha256': hash,
          'cache-control': 'private, no-store'
        }
      });
    }
    throw Error(
      'Workers can list, search, get, move, close, restore or download evidence from authorized Inbox questions. Only the owner can answer or mark them read.'
    );
  }
  async markRead(owner: string, ids: number[]) {
    if (!ids.length || ids.length > inboxPageSize || ids.some(id => !Number.isSafeInteger(id) || id < 1)) throw new Error('Select a page of questions to mark read.');
    const authorized = await Promise.all(ids.map(id => this.allowedRow(owner,id,'read')));
    this.store.db.transaction(() => {
      for (const row of authorized) this.checked(row);
      this.store.db.query('UPDATE board_decisions SET seen=1 WHERE id IN (SELECT value FROM json_each(?))').run(JSON.stringify(ids));
    }).immediate();
  }
  async move(
    owner: string,
    id: number,
    neighbor: number | null,
    side: 'before' | 'after',
    version: number,
    request: string,
    token?: string
  ) {
    if (id === neighbor || (neighbor === null && side !== 'after')) throw new Error('Choose another question.');
    const worker = token && (await this.workerItem(token, id));
    const peer = token && neighbor !== null && (await this.workerItem(token, neighbor));
    const current = !token && (await this.allowedRow(owner, id, 'read'));
    const adjacent = !token && neighbor !== null && (await this.allowedRow(owner, neighbor, 'read'));
    return this.store.db
      .transaction(() => {
        if (worker) worker();
        if (peer) peer();
        const actor = token ? 'agent:' + this.agentIdentity(token) : owner;
        if (current) this.checked(current);
        if (adjacent) this.checked(adjacent);
        const input = JSON.stringify(['move', id, neighbor, side, version]);
        const prior = this.receipt<true | { orderVersion: number }>(actor, request, input);
        if (prior) return prior === true ? this.orderVersion(owner) : prior.orderVersion;
        if (version !== this.orderVersion(owner)) throw new Error('Your Inbox order changed. Open Move again.');
        // Reassign existing rank slots so new questions (whose rank defaults to their ID) always append.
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
        rows.forEach((old, i) => {
          if (old.id !== ordered[i]) {
            write.run(old.rank, ordered[i]!);
            changed = true;
          }
        });
        if (changed) this.bumpOrder(owner);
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
      this.store.db.query('INSERT INTO board_decision_drafts(id,owner,note) VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET note=excluded.note').run(id, owner, note);
    return this.view(row, true);
  }
  async change(
    owner: string,
    id: number,
    version: number,
    action: 'dismissed' | 'done' | 'restore',
    request: string,
    token?: string
  ) {
    const worker = token && (await this.workerItem(token, id));
    const checked = await this.allowedRow(owner, id, 'read');
    return this.store.db
      .transaction(() => {
        if (worker) worker();
        const actor = token ? 'agent:' + this.agentIdentity(token) : owner;
        const row = this.checked(checked);
        const input = JSON.stringify([action, id, version]);
        const prior = this.receipt<true | { state: DecisionState; version: number }>(actor, request, input);
        if (prior) {
          const live = worker ? worker() : this.view(row);
          if (prior === true && !worker) return live;
          // Early worker receipts recorded only success. Each successful transition advanced the supplied version once.
          const outcome =
            prior === true ? { state: action === 'restore' ? ('open' as const) : action, version: version + 1 } : prior;
          return { ...live, ...outcome, answer: null, projected: null };
        }
        if (row.version !== version || (action === 'restore') === (row.state === 'open')) throw stale();
        this.store.db
          .query('UPDATE board_decisions SET state=?,version=version+1 WHERE id=?')
          .run(action === 'restore' ? 'open' : action, id);
        if (!worker) this.store.db.query('DELETE FROM board_decision_drafts WHERE id=?').run(id);
        const result = worker ? worker() : this.view(this.row(owner, id), true);
        this.record(actor, request, input, worker ? { state: result.state, version: result.version } : true);
        return result;
      })
      .immediate();
  }
  async answer(owner: string, id: number, version: number, selection: number[], note: string, request: string) {
    const authorized = await this.allowedRow(owner, id, 'write');
    const commit=(chatPost?:(request:string,text:string,replyTo:number|null)=>number)=>{
      const row = this.checked(authorized);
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
