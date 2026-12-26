import { cursorPage } from './pagination.js';
import { sha256Json } from './digest.js';
import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import type { Store } from './store.js';
import type { BoardService } from './board-service.js';

export function boardBearer(authorization: string | null) {
  return authorization?.match(/^Bearer ([\w-]{43})$/)?.[1];
}

export const agentAccessActions = [
  'disable',
  'enable',
  'suspend',
  'reinstate',
  'revoke-key',
  'make-reader',
  'restore-worker'
] as const;
export type AgentAccessAction = (typeof agentAccessActions)[number];
export type AgentAccessPanel = {
  kind: 'agentAccess';
  agent: string;
  version: number;
  revision: string;
  action: AgentAccessAction;
  reason: string;
};
export type AccessList = { kind: 'agentAccessList'; scope: 'mine' | 'suspended'; after: number };
type Status = {
  reader: number;
  ownerVersion: number;
  ownerSuspended: number;
  agent: string;
  owner: string;
  name: string;
  digest: string;
  version: number;
  disabled: number;
  suspended: number;
  reason: string;
};
export type EnrollmentRole = 'worker' | 'reader';
type Enrollment = { agent: string; owner: string; accessVersion: number; role: EnrollmentRole };
const enrollmentRows = `SELECT a.rowid AS position,a.agent,a.name,a.owner,a.digest,
      (r.agent IS NOT NULL) reader,coalesce(s.version,0) version,coalesce(s.disabled,0) disabled,coalesce(s.suspended,0) suspended,coalesce(s.reason,'') reason,coalesce(m.version,0) ownerVersion,coalesce(m.suspended,0) ownerSuspended
      FROM board_agents a LEFT JOIN board_reader_agents r ON r.forum=a.forum AND r.agent=a.agent LEFT JOIN board_agent_access s ON s.forum=a.forum AND s.agent=a.agent LEFT JOIN board_member_access m ON m.forum=a.forum AND m.member=a.owner`;
const unavailable = () => new Error('This enrollment is unavailable.');
const stale = () => new Error('This enrollment changed. Open its access settings again.');
const accessFlags: Partial<Record<AgentAccessAction, { disabled?: number; suspended?: number }>> = {
  disable: { disabled: 1 }, enable: { disabled: 0 }, suspend: { suspended: 1 }, reinstate: { suspended: 0 },
};
function nextAccess(row: Status, { action, reason }: AgentAccessPanel) {
  const flags = accessFlags[action];
  const disabled = flags?.disabled ?? row.disabled;
  const suspended = flags?.suspended ?? row.suspended;
  return { disabled, suspended, reason: action === 'suspend' ? reason : suspended ? row.reason : '' };
}

// A credential proves possession. An enrollment holds grants and can also act through scheduled work.
export class BoardAgentAccess {
  private readonly forum: string;
  constructor(
    private readonly store: Store,
    private readonly board: BoardService,
    private readonly operators: readonly string[],
    private readonly members: readonly string[]
  ) {
    this.forum = board.tasks.forum;
    store.db.exec(`CREATE TABLE IF NOT EXISTS board_agent_access (
      forum TEXT NOT NULL, agent TEXT NOT NULL, version INTEGER NOT NULL, disabled INTEGER NOT NULL,
      suspended INTEGER NOT NULL, reason TEXT NOT NULL, PRIMARY KEY(forum,agent));
      CREATE TABLE IF NOT EXISTS board_reader_agents (forum TEXT NOT NULL, agent TEXT NOT NULL, PRIMARY KEY(forum,agent));
      CREATE TABLE IF NOT EXISTS board_agent_access_changes (
      forum TEXT NOT NULL, request TEXT NOT NULL, agent TEXT NOT NULL, actor TEXT NOT NULL,
      action TEXT NOT NULL, version INTEGER NOT NULL, reason TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(forum,request));
      CREATE INDEX IF NOT EXISTS board_reader_changes ON board_agent_access_changes(forum)
      WHERE action IN ('make-reader','restore-worker');
`);
    // Existing worker and automation entry points read board_enabled_agents, which is why the view leaves readers out.
    store.db
      .transaction(() => {
        const view = store.db
          .query<
            { sql: string },
            []
          >("SELECT sql FROM sqlite_schema WHERE type='view' AND name='board_enabled_agents'")
          .get();
        if (view?.sql.includes('board_reader_agents')) return;
        store.db.exec(`DROP VIEW IF EXISTS board_enabled_agents;
        CREATE VIEW IF NOT EXISTS board_active_enrollments AS SELECT a.rowid AS rowid,a.forum,a.agent,a.owner,a.name,a.digest,
        coalesce(s.version,0)+coalesce(m.version,0) AS accessVersion FROM board_agents a
        LEFT JOIN board_agent_access s ON s.forum=a.forum AND s.agent=a.agent
        LEFT JOIN board_member_access m ON m.forum=a.forum AND m.member=a.owner
        WHERE coalesce(s.disabled,0)=0 AND coalesce(s.suspended,0)=0 AND coalesce(m.suspended,0)=0;
        CREATE VIEW board_enabled_agents AS SELECT a.* FROM board_active_enrollments a
        /* board_member_access is enforced by board_active_enrollments; preserve the previous migration marker. */
        WHERE NOT EXISTS (SELECT 1 FROM board_reader_agents r WHERE r.forum=a.forum AND r.agent=a.agent)`);
      })
      .immediate();
  }
  private operator(member: string) {
    return this.operators.includes(member) && this.members.includes(member);
  }
  readerRevision() {
    // The latest role change, not the reader count: adding then removing a reader returns the count to its old value.
    return (
      this.store.db
        .query<{ version: number }, [string]>(
          `SELECT rowid AS version FROM board_agent_access_changes WHERE forum=?
       AND action IN ('make-reader','restore-worker') ORDER BY rowid DESC LIMIT 1`
        )
        .get(this.forum)?.version ?? 0
    );
  }
  readers() {
    return this.store.db
      .query<{ agent: string; owner: string; accessVersion: number }, [string]>(
        `SELECT a.agent,a.owner,a.accessVersion FROM board_reader_agents r JOIN board_active_enrollments a USING(forum,agent)
       WHERE r.forum=? AND a.digest NOT LIKE 'revoked:%' ORDER BY a.agent`
      )
      .all(this.forum)
      .filter((row) => this.operator(row.owner));
  }
  credentialDigest(token: string) {
    if (!/^[\w-]{43}$/.test(token)) throw new Error('Supply a private agent credential.');
    return sha256Json(['discordex-agent', this.forum, token]);
  }
  private activeEnrollment(column: 'digest' | 'agent', value: string) {
    const row = this.store.db.query<Enrollment, [string, string]>(
      `SELECT a.agent,a.owner,a.accessVersion,CASE WHEN r.agent IS NULL THEN 'worker' ELSE 'reader' END AS role
       FROM board_active_enrollments a LEFT JOIN board_reader_agents r USING(forum,agent)
       WHERE a.forum=? AND a.${column}=?`
    ).get(this.forum, value);
    return row?.role === 'reader' && !this.operator(row.owner) ? null : row;
  }
  enrollment(token: string, role: EnrollmentRole | 'either' = 'either') {
    const row = this.activeEnrollment('digest', this.credentialDigest(token));
    return role === 'either' || row?.role === role ? row : null;
  }
  enabledWorker(agent: string) {
    return this.store.db.query<{ owner: string; accessVersion: number }, [string, string]>(
      'SELECT owner,accessVersion FROM board_enabled_agents WHERE forum=? AND agent=?'
    ).get(this.forum, agent);
  }
  canManageKey(agent: string) {
    return !!this.activeEnrollment('agent', agent);
  }
  isDisabled(agent: string) {
    return !!this.store.db
      .query(
        'SELECT 1 FROM board_agents a WHERE a.forum=? AND a.agent=? AND NOT EXISTS (SELECT 1 FROM board_enabled_agents e WHERE e.forum=a.forum AND e.agent=a.agent)'
      )
      .get(this.forum, agent);
  }
  private row(agent: string): Status {
    const row = this.store.db
      .query<Status, [string, string]>(enrollmentRows + ' WHERE a.forum=? AND a.agent=?')
      .get(this.forum, agent);
    if (!row) throw unavailable();
    return row;
  }
  private ownerActions(member: string, row: Status): AgentAccessAction[] {
    const actions: AgentAccessAction[] = [];
    if (!row.suspended && !row.disabled && !row.ownerSuspended && this.operator(member))
      {actions.push(row.reader ? 'restore-worker' : 'make-reader');}
    if (!row.suspended) actions.push(row.disabled ? 'enable' : 'disable');
    if (!row.digest.startsWith('revoked:')) actions.push('revoke-key');
    return actions;
  }
  private view(member: string, row: Status) {
    const moderator = this.operators.includes(member);
    if (member !== row.owner && !moderator) throw unavailable();
    const actions = member === row.owner ? this.ownerActions(member, row) : [];
    if (!row.ownerSuspended && moderator) actions.push(row.suspended ? 'reinstate' : 'suspend');
    return {
      agent: row.agent,
      owner: row.owner,
      name: row.name,
      version: row.version,
      reader: !!row.reader,
      ownerSuspended: !!row.ownerSuspended,
      disabled: !!row.disabled,
      suspended: !!row.suspended,
      keyRevoked: row.digest.startsWith('revoked:'),
      reason: moderator ? row.reason : undefined,
      actions
    };
  }
  private async access(member: string, mode: 'read' | 'write') {
    if (!(await this.board.postAccess(member, this.forum, mode))) throw unavailable();
    this.board.checkOpen();
  }
  async inspect(member: string, agent: string) {
    await this.access(member, 'read');
    return this.view(member, this.row(agent));
  }
  async list(member: string, scope: AccessList['scope'], after = 0) {
    await this.access(member, 'read');
    if (
      !['mine', 'suspended'].includes(scope) ||
      !Number.isSafeInteger(after) ||
      after < 0 ||
      (scope === 'suspended' && !this.operators.includes(member))
    )
      {throw unavailable();}
    const predicate = scope === 'mine' ? 'a.owner=?' : '(s.suspended=1 OR m.suspended=1)';
    const stmt = this.store.db.query<Status & { position: number }, Array<string | number>>(
      enrollmentRows + ' WHERE a.forum=? AND a.rowid>? AND ' + predicate + ' ORDER BY a.rowid LIMIT 11'
    );
    const rows = scope === 'mine' ? stmt.all(this.forum, after, member) : stmt.all(this.forum, after);
    const { items, next } = cursorPage(rows, 10, row => row.position);
    return { items: items.map(row => this.view(member, row)), next };
  }
  async candidates(member: string, text: string) {
    await this.access(member, 'read');
    return this.store.db
      .query<{ agent: string; name: string }, [string, string, number, string, string]>(
        `SELECT agent,name FROM board_agents
      WHERE forum=? AND (owner=? OR ?=1) AND (instr(lower(name),lower(?)) OR instr(agent,lower(?))) ORDER BY name,agent LIMIT 25`
      )
      .all(this.forum, member, Number(this.operators.includes(member)), text, text);
  }
  // Bind a confirmation to the credential too. A concurrent rotation can replace it without changing suspension.
  private revision(row: Status) {
    return sha256Json([row.agent, row.version, row.digest, ...(row.ownerVersion ? [row.ownerVersion] : [])]);
  }
  async preview(member: string, agent: string, action: AgentAccessAction, reason = '') {
    await this.access(member, 'write');
    const current = this.row(agent);
      const view = this.view(member, current);
    if (!view.actions.includes(action)) throw unavailable();
    reason = reason.trim();
    if (Array.from(reason).length > 500 || (action !== 'suspend' && reason))
      {throw new Error('A suspension can include a reason of up to 500 characters.');}
    return {
      view,
      panel: {
        kind: 'agentAccess' as const,
        agent,
        version: current.version,
        action,
        reason,
        revision: this.revision(current)
      }
    };
  }
  async confirm(member: string, panel: AgentAccessPanel, request: string) {
    await this.access(member, 'write');
    const result = this.store.db.transaction(() => this.decide(member, panel, request)).immediate();
    if (result.changed) this.board.decisions.credentialChanged?.(panel.agent);
    return result.view;
  }
  private decide(member: string, panel: AgentAccessPanel, request: string) {
    const row = this.row(panel.agent);
    const view = this.view(member, row);
    const change = { agent: panel.agent, actor: member, action: panel.action, version: panel.version + 1, reason: panel.reason };
    const prior = this.store.db.query<typeof change, [string, string]>(
      'SELECT agent,actor,action,version,reason FROM board_agent_access_changes WHERE forum=? AND request=?'
    ).get(this.forum, request);
    if (prior) {
      if (!isDeepStrictEqual(prior, change)) throw stale();
      return { changed: false, view };
    }
    if (
      panel.version !== row.version ||
      panel.revision !== this.revision(row) ||
      !view.actions.includes(panel.action)
    )
      {throw stale();}
    this.applyCredential(row, panel.action);
    const { disabled, suspended, reason } = nextAccess(row, panel);
    this.store.db
      .query(
        `INSERT INTO board_agent_access VALUES(?,?,?,?,?,?) ON CONFLICT(forum,agent) DO UPDATE SET
    version=excluded.version,disabled=excluded.disabled,suspended=excluded.suspended,reason=excluded.reason`
      )
      .run(this.forum, row.agent, row.version + 1, disabled, suspended, reason);
    this.store.db
      .query('INSERT INTO board_agent_access_changes VALUES(?,?,?,?,?,?,?,?)')
      .run(this.forum, request, row.agent, member, panel.action, row.version + 1, panel.reason, Date.now());
    return { changed: true, view: this.view(member, this.row(row.agent)) };
  }
  private applyCredential(row: Status, action: AgentAccessAction) {
    const { db } = this.store;
    if (action === 'revoke-key') {
      db.query('INSERT OR IGNORE INTO board_retired_credentials VALUES(?,?)').run(this.forum, row.digest);
      db.query('UPDATE board_agents SET digest=? WHERE forum=? AND agent=?').run('revoked:' + randomUUID(), this.forum, row.agent);
    }
    if (action === 'make-reader') db.query('INSERT INTO board_reader_agents VALUES(?,?)').run(this.forum, row.agent);
    else if (action === 'restore-worker') {
      db.query('DELETE FROM board_reader_agents WHERE forum=? AND agent=?').run(this.forum, row.agent);
    }
    if (['disable', 'suspend', 'revoke-key', 'make-reader', 'restore-worker'].includes(action)) {
      db.query('DELETE FROM board_agent_rotations WHERE forum=? AND agent=? AND applied IS NULL').run(this.forum, row.agent);
    }
  }
}
