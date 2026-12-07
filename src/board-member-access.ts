import type { BoardService } from './board-service.js';
import type { Store } from './store.js';

type State = { version: number; suspended: number; at: number; reason: string };
export type MemberChange = {
  kind: 'memberAccess';
  target: string;
  version: number;
  moderatorVersion: number;
  suspend: boolean;
  reason: string;
};
const unavailable = () => Error('Board member access is unavailable.');
const initial: State = { version: 0, suspended: 0, at: 0, reason: '' };
function createdAt(id: string) {
  if (!/^\d{1,20}$/.test(id)) return undefined;
  return 1420070400000 + Number(BigInt(id) >> 22n);
}

export class BoardMemberAccess {
  constructor(
    private store: Store,
    private forum: string,
    private board: BoardService,
    private members: readonly string[],
    private operators: readonly string[],
    private changed: (member: string, agents: string[], suspended: boolean) => void
  ) {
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
      return 'discard';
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
      throw unavailable();
    return version;
  }
  private inspectTarget(target: string) {
    if (!this.members.includes(target)) throw unavailable();
    const s = this.status(target);
    const count = this.store.db
      .query<{ n: number }, [string, string]>('SELECT count(*) AS n FROM board_agents WHERE forum=? AND owner=?')
      .get(this.forum, target)!.n;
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
    const moderatorVersion = await this.authorize(member, 'write'),
      view = this.inspectTarget(target);
    reason = reason.trim();
    if (member === target || view.suspended === suspend) throw unavailable();
    if ([...reason].length > 500 || (!suspend && reason))
      throw Error('A suspension can include a reason of up to 500 characters.');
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
  async confirm(member: string, p: MemberChange, request: string) {
    const moderatorVersion = await this.authorize(member, 'write');
    const result = this.store.db
      .transaction(() => {
        if (
          this.checkModerator(member) !== moderatorVersion ||
          p.moderatorVersion !== moderatorVersion ||
          p.target === member
        )
          throw unavailable();
        const view = this.inspectTarget(p.target);
        const prior = this.store.db
          .query<
            { member: string; moderator: string; version: number; suspended: number; reason: string },
            [string, string]
          >('SELECT member,moderator,version,suspended,reason FROM board_member_access_events WHERE forum=? AND request=?')
          .get(this.forum, request);
        if (prior) {
          if (
            prior.member !== p.target ||
            prior.moderator !== member ||
            prior.version !== p.version + 1 ||
            !!prior.suspended !== p.suspend ||
            p.reason !== prior.reason
          )
            throw unavailable();
          return { view, agents: null };
        }
        if (view.version !== p.version || view.suspended === p.suspend)
          throw Error('Member access changed. Open the current status again.');
        // The acting human remains an active operator. Recheck under the write lock to serialize reciprocal suspensions.
        if (
          p.suspend &&
          this.operators.includes(p.target) &&
          !this.operators.some((id) => id !== p.target && !this.status(id).suspended)
        )
          throw unavailable();
        const at = Math.max(Date.now(), this.status(p.target).at),
          version = view.version + 1;
        this.store.db
          .query(
            `INSERT INTO board_member_access VALUES(?,?,?,?,?,?) ON CONFLICT(forum,member) DO UPDATE SET
        version=excluded.version,suspended=excluded.suspended,at=excluded.at,reason=excluded.reason`
          )
          .run(this.forum, p.target, version, Number(p.suspend), at, p.reason);
        this.store.db
          .query('INSERT INTO board_member_access_events VALUES(?,?,?,?,?,?,?,?)')
          .run(this.forum, p.target, version, Number(p.suspend), at, member, p.reason, request);
        const agents = this.store.db
          .query<{ agent: string }, [string, string]>('SELECT agent FROM board_agents WHERE forum=? AND owner=?')
          .all(this.forum, p.target)
          .map((r) => r.agent);
        if (p.suspend) {
          this.board.decisions.invalidateMemberViews(p.target);
          this.store.db
            .query('DELETE FROM board_browser_controls WHERE forum=? AND member IN (?,?)')
            .run(this.forum, 'discord:' + p.target, p.target);
          this.store.db
            .query(
              `INSERT OR IGNORE INTO board_retired_credentials SELECT r.forum,r.newDigest FROM board_agent_rotations r
          JOIN board_agents a USING(forum,agent) WHERE r.forum=? AND a.owner=? AND r.applied IS NULL`
            )
            .run(this.forum, p.target);
          this.store.db
            .query(
              `DELETE FROM board_agent_rotations WHERE forum=? AND applied IS NULL AND agent IN
          (SELECT agent FROM board_agents WHERE forum=? AND owner=?)`
            )
            .run(this.forum, this.forum, p.target);
        }
        return { view: this.inspectTarget(p.target), agents };
      })
      .immediate();
    if (result.agents) this.changed(p.target, result.agents, p.suspend);
    return result.view;
  }
}
