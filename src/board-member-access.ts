import type { BoardService } from './board-service.js';
import type { Store } from './store.js';
import { isDeepStrictEqual } from 'node:util';

type State = { version: number; suspended: number; at: number; reason: string };
export type MemberChange = {
  kind: 'memberAccess';
  target: string;
  version: number;
  moderatorVersion: number;
  suspend: boolean;
  reason: string;
};
const unavailable = () => new Error('Board member access is unavailable.');
const initial: State = { version: 0, suspended: 0, at: 0, reason: '' };
function createdAt(id: string) {
  if (!/^\d{1,20}$/.test(id)) return undefined;
  return 1420070400000 + Number(BigInt(id) >> 22n);
}

export type MemberRoster = {
  members: readonly string[];
  operators: readonly string[];
  changed: (member: string, agents: string[], suspended: boolean) => void;
};

export class BoardMemberAccess {
  private readonly members: readonly string[];
  private readonly operators: readonly string[];
  private readonly changed: MemberRoster['changed'];
  constructor(
    private readonly store: Store,
    private readonly forum: string,
    private readonly board: BoardService,
    roster: MemberRoster
  ) {
    ({ members: this.members, operators: this.operators, changed: this.changed } = roster);
    store.db.exec(`CREATE TABLE IF NOT EXISTS board_member_access (
      forum TEXT NOT NULL,member TEXT NOT NULL,version INTEGER NOT NULL,suspended INTEGER NOT NULL,at INTEGER NOT NULL,reason TEXT NOT NULL,
      PRIMARY KEY(forum,member));
      CREATE TABLE IF NOT EXISTS board_member_access_events (
      forum TEXT NOT NULL, member TEXT NOT NULL,version INTEGER NOT NULL,suspended INTEGER NOT NULL,at INTEGER NOT NULL,
      moderator TEXT NOT NULL,reason TEXT NOT NULL,request TEXT NOT NULL,PRIMARY KEY(forum,member,version),UNIQUE(forum,request));
      CREATE INDEX IF NOT EXISTS board_member_access_time ON board_member_access_events(forum,member,at,version);`);
  }
  status(member: string): State {
    return (
      this.store.db
        .query<
          State,
          [string, string]
        >('SELECT version,suspended,at,reason FROM board_member_access WHERE forum=? AND member=?')
        .get(this.forum, member) ?? initial
    );
  }
  assertActor(actor: string) {
    if (actor.startsWith('discord:') && this.status(actor.slice(8)).suspended) throw unavailable();
  }
  messagePolicy(member: string, message: string, editedAt?: number): 'record' | 'hold' | 'discard' {
    const state = this.status(member);
    if (!state.version) return 'record';
    const created = createdAt(message);
    if (created === undefined) return 'discard';
    const blocked = this.store.db.query<{ suspended: number }, [string, string, number, number]>(
      `SELECT suspended FROM board_member_access_events WHERE forum=? AND member=? AND (at<? OR (at=? AND suspended=1))
       ORDER BY at DESC,version DESC LIMIT 1`
    );
    if (
      blocked.get(this.forum, member, created, created)?.suspended ||
      (editedAt !== undefined && blocked.get(this.forum, member, editedAt, editedAt)?.suspended)
    )
      {return 'discard';}
    return state.suspended ? 'hold' : 'record';
  }
  allowsSnapshotAdd(member: string, message: string) {
    const s = this.status(member);
    return !s.suspended && (!s.version || (createdAt(message) ?? 0) > s.at);
  }
  private checkModerator(member: string) {
    this.board.checkOpen();
    const s = this.status(member);
    if (!this.operators.includes(member) || s.suspended) throw unavailable();
    return s.version;
  }
  private async authorize(member: string, mode: 'read' | 'write') {
    const version = this.checkModerator(member);
    if (!(await this.board.postAccess(member, this.forum, mode)) || this.checkModerator(member) !== version)
      {throw unavailable();}
    return version;
  }
  private inspectTarget(target: string) {
    if (!this.members.includes(target)) throw unavailable();
    const s = this.status(target);
    const count = this.store.db
      .query<{ n: number }, [string, string]>('SELECT count(*) AS n FROM board_agents WHERE forum=? AND owner=?')
      .get(this.forum, target)?.n ?? 0;
    return { target, version: s.version, suspended: !!s.suspended, reason: s.reason, enrollments: count };
  }
  async inspect(member: string, target: string) {
    await this.authorize(member, 'read');
    return this.inspectTarget(target);
  }
  async list(member: string, after = '') {
    await this.authorize(member, 'read');
    const rows = this.store.db
      .query<{ member: string }, [string, string, string]>(
        'SELECT member FROM board_member_access WHERE forum=? AND member>? AND suspended=1 AND member IN (SELECT value FROM json_each(?)) ORDER BY member LIMIT 11'
      )
      .all(this.forum, after, JSON.stringify(this.members))
      .map((r) => r.member);
    return { items: rows.slice(0, 10), next: rows.length > 10 ? rows[9] : undefined };
  }
  async preview(member: string, target: string, suspend: boolean, reason = '') {
    const moderatorVersion = await this.authorize(member, 'write');
      const view = this.inspectTarget(target);
    reason = reason.trim();
    if (member === target || view.suspended === suspend) throw unavailable();
    if (Array.from(reason).length > 500 || (!suspend && reason))
      {throw new Error('A suspension can include a reason of up to 500 characters.');}
    const panel: MemberChange = {
      kind: 'memberAccess',
      target,
      version: view.version,
      moderatorVersion,
      suspend,
      reason
    };
    return { view, panel };
  }
  private assertConfirmable(member: string, p: MemberChange, moderatorVersion: number) {
    if (
      this.checkModerator(member) !== moderatorVersion ||
      p.moderatorVersion !== moderatorVersion ||
      p.target === member
    )
      {throw unavailable();}
  }
  private priorChange(request: string) {
    return this.store.db.query<{ member: string; moderator: string; version: number; reason: string; suspended: number }, [string, string]>(
      'SELECT member,moderator,version,suspended,reason FROM board_member_access_events WHERE forum=? AND request=?'
    ).get(this.forum, request);
  }
  private record(member: string, p: MemberChange, request: string, version: number) {
    const at = Math.max(Date.now(), this.status(p.target).at);
    this.store.db
      .query(
        `INSERT INTO board_member_access VALUES(?,?,?,?,?,?) ON CONFLICT(forum,member) DO UPDATE SET
    version=excluded.version,suspended=excluded.suspended,at=excluded.at,reason=excluded.reason`
      )
      .run(this.forum, p.target, version, Number(p.suspend), at, p.reason);
    this.store.db
      .query('INSERT INTO board_member_access_events VALUES(?,?,?,?,?,?,?,?)')
      .run(this.forum, p.target, version, Number(p.suspend), at, member, p.reason, request);
  }
  private revokeSuspended(target: string) {
    this.board.decisions.invalidateMemberViews(target);
    this.store.db
      .query('DELETE FROM board_browser_controls WHERE forum=? AND member IN (?,?)')
      .run(this.forum, 'discord:' + target, target);
    this.store.db
      .query(
        `DELETE FROM board_agent_rotations WHERE forum=? AND applied IS NULL AND agent IN
      (SELECT agent FROM board_agents WHERE forum=? AND owner=?)`
      )
      .run(this.forum, this.forum, target);
  }
  async confirm(member: string, p: MemberChange, request: string) {
    const moderatorVersion = await this.authorize(member, 'write');
    const result = this.store.db
      .transaction(() => {
        this.assertConfirmable(member, p, moderatorVersion);
        const view = this.inspectTarget(p.target);
        const change = { member: p.target, moderator: member, version: p.version + 1, reason: p.reason };
        const prior = this.priorChange(request);
        if (prior) {
          const { suspended, ...recorded } = prior;
          if (!!suspended !== p.suspend || !isDeepStrictEqual(recorded, change)) throw unavailable();
          return { view, agents: null };
        }
        if (view.version !== p.version || view.suspended === p.suspend)
          {throw new Error('Member access changed. Open the current status again.');}
        this.record(member, p, request, view.version + 1);
        const agents = this.store.db
          .query<{ agent: string }, [string, string]>('SELECT agent FROM board_agents WHERE forum=? AND owner=?')
          .all(this.forum, p.target)
          .map((r) => r.agent);
        if (p.suspend) this.revokeSuspended(p.target);
        return { view: this.inspectTarget(p.target), agents };
      })
      .immediate();
    if (result.agents) this.changed(p.target, result.agents, p.suspend);
    return result.view;
  }
}
