import { cursorPage } from './pagination.js';
import { randomUUID } from 'node:crypto';
import type { BoardService } from './board-service.js';
import type { Store } from './store.js';

import {
  authorizedName, bound, namePattern, checkInviteTerms, columns, enrollmentInviteStatus, isLive, isUsedUp, matchesTerms, unavailable,
  type ChannelEdit, type ChannelPicker, type EnrollmentInviteControl, type Invite, type InviteTerms, type StartingChannel
} from './board-enrollment-invite-model.js';

export { enrollmentInviteStatus } from './board-enrollment-invite-model.js';
export type { ChannelEdit, ChannelPicker, EnrollmentInviteControl, StartingChannel } from './board-enrollment-invite-model.js';

const awaitingOwner = (row: Invite) => enrollmentInviteStatus(row) === 'Awaiting owner';

export class BoardEnrollmentInvites {
  private readonly forum: string;
  constructor(
    private readonly store: Store,
    private readonly board: BoardService,
    private readonly members: string[],
    private readonly operators: string[]
  ) {
    this.forum = board.tasks.forum;
    store.db.exec(`CREATE TABLE IF NOT EXISTS board_enrollment_invites(
      forum TEXT NOT NULL, id TEXT NOT NULL, digest TEXT NOT NULL, owner TEXT NOT NULL, name TEXT,
      capacity INTEGER, minutes INTEGER, expires INTEGER, state TEXT NOT NULL, used INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(forum,id), UNIQUE(forum,digest));
      CREATE INDEX IF NOT EXISTS board_invites_owner ON board_enrollment_invites(forum,owner);
      CREATE TABLE IF NOT EXISTS board_invite_enrollments(
      forum TEXT NOT NULL, invitation TEXT NOT NULL, name TEXT COLLATE NOCASE NOT NULL, agent TEXT NOT NULL,
      PRIMARY KEY(forum,invitation,name), UNIQUE(forum,agent));
      CREATE TABLE IF NOT EXISTS board_enrollment_decisions(forum TEXT NOT NULL, invitation TEXT NOT NULL,
        state TEXT NOT NULL, member TEXT NOT NULL, time INTEGER NOT NULL,PRIMARY KEY(forum,invitation,state));
      CREATE TABLE IF NOT EXISTS board_enrollment_channels(
        forum TEXT NOT NULL, invitation TEXT NOT NULL, space TEXT NOT NULL, board TEXT NOT NULL, path TEXT NOT NULL, writing INTEGER NOT NULL,
        PRIMARY KEY(forum,invitation,space,path));
      CREATE TABLE IF NOT EXISTS board_enrollment_scope_versions(forum TEXT NOT NULL,invitation TEXT NOT NULL,version INTEGER NOT NULL,
        PRIMARY KEY(forum,invitation));`);
  }
  private async access(member: string, mode: 'read' | 'write') {
    if (!this.members.includes(member) || !(await this.board.postAccess(member, this.forum, mode)))
      {throw unavailable();}
  }
  private get(id: string) {
    const row = this.store.db
      .query<Invite, string[]>('SELECT ' + columns + ' FROM board_enrollment_invites WHERE forum=? AND id=?')
      .get(this.forum, id);
    if (!row) throw unavailable();
    return row;
  }
  private bySecret(secret: string) {
    return this.store.db
      .query<{ id: string }, string[]>('SELECT id FROM board_enrollment_invites WHERE forum=? AND digest=?')
      .get(this.forum, this.board.agentAccess.credentialDigest(secret))?.id;
  }
  private reserved(digest: string) {
    const db = this.store.db;
    return !!(
      db.query('SELECT 1 FROM board_agents WHERE forum=? AND digest=?').get(this.forum, digest) ||
      db.query('SELECT 1 FROM board_agent_rotations WHERE forum=? AND newDigest=?').get(this.forum, digest) ||
      db.query('SELECT 1 FROM board_retired_credentials WHERE forum=? AND digest=?').get(this.forum, digest)
    );
  }
  async prepare(secret: string, terms: InviteTerms) {
    checkInviteTerms(terms);
    const { owner, name = null } = terms;
    const capacity = bound(terms.uses, 'unlimited', Number.MAX_SAFE_INTEGER);
    const minutes = bound(terms.duration, 'never', Math.floor((8.64e15 - Date.now()) / 60000));
    await this.access(owner, 'write');
    const digest = this.board.agentAccess.credentialDigest(secret);
    return this.store.db
      .transaction(() => {
        this.board.memberAccess.assertActor('discord:' + owner);
        const prior = this.bySecret(secret);
        if (prior) {
          const row = this.get(prior);
          if (!matchesTerms(row, { owner, name, capacity, minutes })) throw unavailable();
          return row;
        }
        // Reserving the invite in the retired-key table keeps this bearer out of every worker pairing and rotation path.
        if (this.reserved(digest)) throw unavailable();
        const db = this.store.db;
        const id = randomUUID();
        db.query(
          "INSERT INTO board_enrollment_invites(forum,id,digest,owner,name,capacity,minutes,expires,state) VALUES(?,?,?,?,?,?,?,?,'pending')"
        ).run(
          this.forum,
          id,
          digest,
          owner,
          name,
          capacity,
          minutes,
          minutes === null ? null : Date.now() + minutes * 60000
        );
        db.query('INSERT INTO board_retired_credentials(forum,digest) VALUES(?,?)').run(this.forum, digest);
        return this.get(id);
      })
      .immediate();
  }
  async list(member: string, after: number) {
    await this.access(member, 'read');
    const rows = this.store.db
      .query<
        Invite & { position: number },
        [string, string, number, number, number]
      >('SELECT rowid AS position,' + columns + ' FROM board_enrollment_invites WHERE forum=? AND (owner=? OR ?=1) AND (?=0 OR rowid<?) ORDER BY rowid DESC LIMIT 9')
      .all(this.forum, member, Number(this.operators.includes(member)), after, after);
    return cursorPage(rows, 8, row => row.position);
  }
  private visible(member: string, id: string) {
    const row = this.get(id);
    if (row.owner !== member && !this.operators.includes(member)) throw unavailable();
    return row;
  }
  async inspect(member: string, id: string) {
    await this.access(member, 'read');
    return this.visible(member, id);
  }
  private version(id: string) {
    const row = this.store.db.query<{ version: number }, [string, string]>(
      'SELECT version FROM board_enrollment_scope_versions WHERE forum=? AND invitation=?'
    ).get(this.forum, id);
    return row?.version ?? 0;
  }
  private channels(id: string, limit = -1, offset = 0): StartingChannel[] {
    return this.store.db.query<Omit<StartingChannel, 'writing'> & { writing: number }, [string, string, number, number]>(
      'SELECT board,space,path,writing FROM board_enrollment_channels WHERE forum=? AND invitation=? ORDER BY board,path LIMIT ? OFFSET ?'
    ).all(this.forum, id, limit, offset).map(c => ({ ...c, writing: !!c.writing }));
  }
  private assertDraft(member: string, id: string, version: number) {
    const invite = this.get(id);
    if (invite.owner !== member) throw unavailable();
    if (enrollmentInviteStatus(invite) !== 'Awaiting owner' || version !== this.version(id))
      {throw new Error('This invitation changed. Open it again.');}
  }
  async channelsEditable(member: string, id: string, version: number) {
    await this.access(member, 'read');
    const invite = this.visible(member, id);
    if (version !== this.version(id)) throw new Error('The selected channels changed. Open the invitation again.');
    return invite.owner === member && enrollmentInviteStatus(invite) === 'Awaiting owner';
  }
  private withChannels<T>(member: string, channels: StartingChannel[], commit: (grant?: (agent: string) => void) => T) {
    if (!channels.length) return commit();
    if (!this.board.spaces) throw unavailable();
    return this.board.spaces.withStartingChannels(member, channels, commit);
  }
  async editChannels(member: string, control: Extract<ChannelPicker, ChannelEdit>) {
    const { id, version } = control; const db = this.store.db;
    await this.access(member, 'write');
    this.assertDraft(member, id, version);
    const grant = control.view === 'edit' && control.rights !== 'remove'
      ? [{ board: control.board, space: control.space, path: control.path, writing: control.rights === 'write' }] : [];
    const commit = db.transaction(() => {
      this.assertDraft(member, id, version);
      if (control.view === 'clear') {
        db.query('DELETE FROM board_enrollment_channels WHERE forum=? AND invitation=?').run(this.forum, id);
      } else if (control.rights === 'remove') {
        db.query('DELETE FROM board_enrollment_channels WHERE forum=? AND invitation=? AND space=? AND path=?')
          .run(this.forum, id, control.space, control.path);
      } else {
        db.query(`INSERT INTO board_enrollment_channels(forum,invitation,space,board,path,writing) VALUES(?,?,?,?,?,?)
          ON CONFLICT(forum,invitation,space,path) DO UPDATE SET writing=excluded.writing`)
          .run(this.forum, id, control.space, control.board, control.path, Number(control.rights === 'write'));
      }
      db.query('INSERT INTO board_enrollment_scope_versions VALUES(?,?,1) ON CONFLICT(forum,invitation) DO UPDATE SET version=version+1')
        .run(this.forum, id);
      return version + 1;
    });
    return this.withChannels(member, grant, () => commit.immediate());
  }
  async selected(member: string, id: string, after: number) {
    await this.inspect(member, id);
    const version = this.version(id);
    const { items: page, next } = cursorPage(this.channels(id, 6, after), 5, () => after + 5);
    const visible = this.board.spaces ? await this.board.spaces.visibleStartingChannels(member, page) : [];
    await this.access(member, 'read');
    if (this.version(id) !== version) throw new Error('This invitation changed. Open it again.');
    return {
      items: visible,
      hidden: page.length - visible.length,
      next
    };
  }
  async history(member: string, id: string, after: number) {
    await this.access(member, 'read');
    const invite = this.visible(member, id);
    const rows = this.store.db
      .query<
        { agent: string; name: string; position: number },
        [string, string, number]
      >('SELECT rowid AS position,agent,name FROM board_invite_enrollments WHERE forum=? AND invitation=? AND rowid>? ORDER BY rowid LIMIT 9')
      .all(this.forum, id, after);
    const decisions = this.store.db
      .query<
        { state: string; member: string; time: number },
        string[]
      >('SELECT state,member,time FROM board_enrollment_decisions WHERE forum=? AND invitation=? ORDER BY rowid')
      .all(this.forum, id);
    const { items: agents, next } = cursorPage(rows, 8, row => row.position);
    return {
      invite,
      decisions,
      version: this.version(id),
      channelCount: this.store.db
        .query<
          { n: number },
          string[]
        >('SELECT count(*) AS n FROM board_enrollment_channels WHERE forum=? AND invitation=?')
        .get(this.forum, id)?.n ?? 0,
      agents, next
    };
  }
  private checkActivation(row: Invite, version: number) {
    if (version !== this.version(row.id))
      {throw new Error('The selected channels changed. Review the invitation again.');}
    if (!awaitingOwner(row)) throw new Error('This invitation changed. Open it again.');
  }
  private decide(member: string, control: Extract<EnrollmentInviteControl, { kind: 'enrollmentInvite' }>) {
    const row = this.visible(member, control.id);
    const activate = control.action === 'activate';
    const state = activate ? 'active' : 'revoked';
    if (activate && row.owner !== member) throw unavailable();
    if (row.state === state) return row;
    if (activate) this.checkActivation(row, control.version ?? 0);
    if (row.state !== control.state) throw new Error('This invitation changed. Open it again.');
    this.store.db
      .query('UPDATE board_enrollment_invites SET state=? WHERE forum=? AND id=?')
      .run(state, this.forum, row.id);
    this.store.db
      .query('INSERT INTO board_enrollment_decisions(forum,invitation,state,member,time) VALUES(?,?,?,?,?)')
      .run(this.forum, row.id, state, member, Date.now());
    return this.get(row.id);
  }
  async change(member: string, control: Extract<EnrollmentInviteControl, { kind: 'enrollmentInvite' }>) {
    await this.access(member, 'write');
    const commit = () => this.store.db.transaction(() => this.decide(member, control)).immediate();
    if (control.action !== 'activate') return commit();
    const row = this.visible(member, control.id);
    if (row.owner !== member) throw unavailable();
    if (row.state !== 'pending') return commit();
    return this.withChannels(member, this.channels(row.id), commit);
  }
  private enrolled(id: string, name: string) {
    return this.store.db
      .query<{ agent: string; name: string; digest: string }, string[]>(
        `SELECT a.agent,a.name,a.digest FROM board_invite_enrollments i
        JOIN board_agents a ON a.forum=i.forum AND a.agent=i.agent WHERE i.forum=? AND i.invitation=? AND i.name=?`
      )
      .get(this.forum, id, name);
  }
  private reenroll(existing: { agent: string; name: string; digest: string }, row: Invite, token: string) {
    const { owner } = row;
    if (!this.board.agentAccess.canManageKey(existing.agent) || existing.digest.startsWith('revoked:'))
      {throw unavailable();}
    if (existing.digest === this.board.agentAccess.credentialDigest(token)) return { agent: existing.agent, owner, name: existing.name };
    if (isUsedUp(row)) throw new Error('This enrollment invitation is used up.');
    const rotation = this.board.decisions.prepareRotation(token, existing.agent);
    return { agent: existing.agent, owner, name: existing.name, rotationRequest: rotation.request };
  }
  private redeem(owner: string, id: string, { token, suppliedName }: { token: string; suppliedName?: string }, grant?: (agent: string) => void) {
    this.board.memberAccess.assertActor('discord:' + owner);
    const row = this.get(id);
    if (!isLive(row)) throw unavailable();
    const name = authorizedName(row, suppliedName);
    if (!name) throw new Error('Supply the agent name authorized by this invitation.');
    const db = this.store.db;
    const digest = this.board.agentAccess.credentialDigest(token);
    const existing = this.enrolled(id, name);
    if (existing) return this.reenroll(existing, row, token);
    if (isUsedUp(row)) throw new Error('This enrollment invitation is used up.');
    if (db.query('SELECT 1 FROM board_agents WHERE forum=? AND digest=?').get(this.forum, digest))
      {throw unavailable();}
    const agent = this.board.decisions.pair(token, owner, name);
    if (grant) grant(agent.agent);
    else if (this.channels(id, 1).length) throw unavailable();
    db.query('INSERT INTO board_invite_enrollments VALUES(?,?,?,?)').run(this.forum, id, name, agent.agent);
    db.query('UPDATE board_enrollment_invites SET used=used+1 WHERE forum=? AND id=?').run(this.forum, id);
    return agent;
  }
  async join(secret: string, token: string, suppliedName?: string) {
    const id = this.bySecret(secret);
    if (!id) throw unavailable();
    const invitation = this.get(id);
    const owner = invitation.owner;
    await this.access(owner, 'write');
    const redeem = (grant?: (agent: string) => void) =>
      this.store.db.transaction(() => this.redeem(owner, id, { token, suppliedName }, grant)).immediate();
    const name = invitation.name ?? suppliedName;
    if (invitation.state !== 'active' || !name || !namePattern.test(name)) return redeem();
    const existing = this.store.db
      .query('SELECT 1 FROM board_invite_enrollments WHERE forum=? AND invitation=? AND name=?')
      .get(this.forum, id, name);
    if (existing) return redeem();
    return this.withChannels(owner, this.channels(id), redeem);
  }
}
