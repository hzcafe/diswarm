import { cachedPermission } from './board-permissions.js';
import { isDeepStrictEqual } from 'node:util';
import { cursorPage } from './pagination.js';
import { sha256Json } from './digest.js';
import type { BoardService } from './board-service.js';
import type { Store } from './store.js';
import { DMUnavailable, human, permissionOutcome, unavailable, type DMReader, type Identity, type Pair, type PermissionChange } from './board-direct-message-store.js';

export type Audience = { actor: string; version: string; writers: string[]; readers: string[]; current: () => boolean };
type Readable = (owner: string) => Promise<boolean>;
type Viewer = { actor: string; owner: string; observer: boolean };

// Who may read or write a Board conversation, and the audience version a reader saw.
export class DMAccess {
  private readonly forum: string;
  constructor(
    private readonly store: Store,
    private readonly board: BoardService,
    private readonly people: readonly string[],
    private readonly operators: readonly string[]
  ) {
    this.forum = board.tasks.forum;
  }
  caller(reader: DMReader) {
    if (reader.member !== undefined) return { actor: human(reader.member) };
    const { agent, role, owner } = this.board.decisions.agentEnrollment(reader.credential, 'either');
    return { actor: 'agent:' + agent, observerOwner: role === 'reader' ? owner : undefined };
  }
  viewer(reader: DMReader) {
    const { actor, observerOwner } = this.caller(reader);
    return { actor, owner: observerOwner ?? this.identity(actor).owner, observer: observerOwner !== undefined };
  }
  humanIdentity(actor: string): Identity | undefined {
    const owner = actor.slice(8); const status = this.board.memberAccess.status(owner);
    if (status.suspended) return undefined;
    return { actor, owner, version: status.version };
  }
  agentIdentity(actor: string, requireConsent: boolean): Identity | undefined {
    const p = this.store.db
      .query<{ owner: string; version: number; accessVersion: number; enabled: number }, [string, string]>(
        `SELECT a.owner,a.accessVersion,coalesce(c.version,0) version,coalesce(c.enabled,0) enabled FROM board_enabled_agents a
      LEFT JOIN board_dm_agents c ON c.forum=a.forum AND c.agent=a.agent AND c.owner=a.owner WHERE a.forum=? AND a.agent=?`
      )
      .get(this.forum, actor.slice(6));
    if (!p || !this.people.includes(p.owner) || (requireConsent && !p.enabled)) return undefined;
    return { actor, owner: p.owner, version: p.version, ...(p.accessVersion ? {accessVersion:p.accessVersion} : {}) };
  }
  findIdentity(actor: string, requireConsent = true): Identity | undefined {
    if (actor.startsWith('discord:') && this.people.includes(actor.slice(8))) return this.humanIdentity(actor);
    if (actor.startsWith('agent:')) return this.agentIdentity(actor, requireConsent);
    return undefined;
  }
  identity(actor: string, requireConsent = true) {
    const who = this.findIdentity(actor, requireConsent);
    if (!who) throw unavailable();
    return who;
  }
  pair(id: string) {
    const p = this.store.db
      .query<Pair, string[]>('SELECT id,a,b,ownerA,ownerB FROM board_dm_pairs WHERE forum=? AND id=?')
      .get(this.forum, id);
    if (!p) throw unavailable();
    return p;
  }
  forumReads() {
    return cachedPermission(owner => this.board.postAccess(owner, this.forum, 'read').then(Boolean));
  }
  participants(pair: Pair) {
    const participants = [this.identity(pair.a), this.identity(pair.b)] as const;
    if (participants[0].owner !== pair.ownerA || participants[1].owner !== pair.ownerB) throw unavailable();
    return participants;
  }
  checkViewer(me: Viewer, writers: string[], owners: string[], mode: 'read' | 'write') {
    if (writers.includes(me.actor)) return;
    const owning = owners.includes(me.owner) || this.operators.includes(me.owner);
    const observing = me.observer || (me.actor === human(me.owner) && owning);
    if (mode === 'write' || !observing) throw unavailable();
  }
  async checkOwners(me: Viewer, owners: string[], { mode, readable }: { mode: 'read' | 'write'; readable: Readable }) {
    for (const owner of new Set([me.owner, ...owners])) {
      const allowed =
        owner === me.owner && mode === 'write'
          ? await this.board.postAccess(owner, this.forum, 'write')
          : await readable(owner);
      if (!allowed) throw unavailable();
    }
  }
  async access<T>(reader: DMReader, pair: Pair, mode: 'read' | 'write', work: (audience: Audience) => T) {
    return work(await this.audience(reader, pair, { mode, readable: this.forumReads() }));
  }
  async audience(reader: DMReader, pair: Pair, check: { mode: 'read' | 'write'; readable: Readable }): Promise<Audience> {
    const me = this.viewer(reader); const { actor } = me;
    const participants = this.participants(pair);
    const writers = [pair.a, pair.b];
    const owners = participants.map(p => p.owner);
    this.checkViewer(me, writers, owners, check.mode);
    await this.checkOwners(me, owners, check);
    const observers: string[] = [];
    for (const op of new Set(this.operators)) if (await check.readable(op)) observers.push(human(op));
    this.board.checkOpen();
    const readerRoles = () => this.board.agentAccess.readers().filter(row => observers.includes(human(row.owner)));
    const enrolled = readerRoles();
    const revision = this.board.agentAccess.readerRevision();
    const current = () => {
      if (this.caller(reader).actor !== actor) throw unavailable();
      return this.board.agentAccess.readerRevision() === revision && isDeepStrictEqual(readerRoles(), enrolled) &&
        participants.every(p => isDeepStrictEqual(this.findIdentity(p.actor), p));
    };
    if (!current()) throw unavailable();
    // Operators are a disclosed role. At read time every observer also needs current forum access.
    const readers = [...new Set([...writers, ...owners.map(human), ...observers, ...enrolled.map(r => 'agent:' + r.agent)])].toSorted();
    const version = sha256Json([pair.id, participants, readers, ...(revision ? [revision, enrolled] : [])]);
    return { actor, version, writers, readers, current };
  }
  readablePairs(reader: DMReader) {
    const readable = this.forumReads();
    return async <T>(pair: Pair, visit: (audience: Audience) => T) => {
      try { return visit(await this.audience(reader, pair, { mode: 'read', readable })); }
      catch (error) { if (error instanceof DMUnavailable) return undefined; throw error; }
    };
  }
  roster() {
    return [
      ...this.people.map(human),
      ...this.store.db
        .query<{ agent: string }, [string]>('SELECT agent FROM board_dm_agents WHERE forum=? AND enabled=1')
        .all(this.forum)
        .map((a) => 'agent:' + a.agent)
    ].toSorted();
  }
  async candidates(actor: string, cursor: string) {
    const items: Identity[] = [];
    const readable = this.forumReads();
    for (const candidate of this.roster()) {
      if (candidate <= cursor || candidate === actor) continue;
      const target = this.findIdentity(candidate);
      if (target && await readable(target.owner) && items.at(-1)?.actor !== candidate) items.push(target);
      if (items.length === 13) break;
    }
    return items;
  }
  async label(id: string) {
    const label = id.startsWith('discord:')
      ? (await this.board.directoryNames('actor', id.slice(8)))[0]
      : this.store.db
          .query<{ name: string }, string[]>('SELECT name FROM board_agents WHERE forum=? AND agent=?')
          .get(this.forum, id.slice(6))?.name;
    return label ? label + ' · ' + id : id;
  }
  async readingOwners(owners: Iterable<string>) {
    const current = new Set<string>();
    for (const owner of new Set(owners)) {
      if (await this.board.postAccess(owner, this.forum, 'read')) current.add(owner);
    }
    return current;
  }
  async contacts(reader: DMReader, cursor = '') {
    const actor = this.caller(reader).actor;
    const self = this.identity(actor);
    if (!(await this.board.postAccess(self.owner, this.forum, 'write'))) throw unavailable();
    const items = await this.candidates(actor, cursor);
    const named = await Promise.all(items.map(async ({ actor: id, owner }) => ({ id, owner, label: await this.label(id) })));
    const currentOwners = await this.readingOwners(named.map(contact => contact.owner));
    if (!(await this.board.postAccess(self.owner, this.forum, 'write')) || this.caller(reader).actor !== actor)
      {throw unavailable();}
    this.board.checkOpen();
    if (this.identity(actor).owner !== self.owner) throw unavailable();
    const visible = named.filter(c => this.findIdentity(c.id)?.owner === c.owner && currentOwners.has(c.owner));
    const { items: contacts, next } = cursorPage(visible, 12, contact => contact.id);
    return { items: contacts.map(c => c.id), labels: contacts.map(c => c.label), next };
  }
  async permission(member: string, agent: string, change?: PermissionChange) {
    if (!this.people.includes(member) || !(await this.board.postAccess(member, this.forum, change ? 'write' : 'read')))
      {throw unavailable();}
    this.board.checkOpen();
    const result = this.store.db.transaction(() => {
      if (!this.board.decisions.ownsAgent(member, agent)) throw unavailable();
      const row = this.store.db.query<{ enabled: number; version: number; request: string }, string[]>(
        'SELECT enabled,version,request FROM board_dm_agents WHERE forum=? AND agent=? AND owner=?'
      ).get(this.forum, agent, member);
      if (!change) return { enabled: !!row?.enabled, version: row?.version ?? 0 };
      const outcome = permissionOutcome(row, change);
      if (outcome.current) return outcome.current;
      const version = outcome.write;
      this.store.db.query(`INSERT INTO board_dm_agents VALUES(?,?,?,?,?,?) ON CONFLICT(forum,agent)
        DO UPDATE SET owner=excluded.owner,enabled=excluded.enabled,version=excluded.version,request=excluded.request`)
        .run(this.forum, agent, member, Number(change.enabled), version, change.request);
      return { enabled: change.enabled, version };
    }).immediate();
    return result;
  }
}
