import { cachedPermission } from './board-permissions.js';
import { isDeepStrictEqual } from 'node:util';
import { collectVisible, cursorPage, scanRows } from './pagination.js';
import { commandRoute, matchesFields } from './validation.js';
import { z } from 'zod';
import { boardFileResponse } from './board-file-transfer.js';
import { sha256Hex, sha256Json } from './digest.js';
import { randomUUID } from 'node:crypto';
import { safeName } from './artifacts.js';
import { defaultArtifacts, type ArtifactConfig } from './config.js';
import type { InputAttachment } from './inbound-media.js';
import { maxChatLength } from './board-chats.js';
import type { BoardService } from './board-service.js';
import type { Store } from './store.js';

export type DMReader = { member: string; credential?: never } | { credential: string; member?: never };
type Identity = { actor: string; owner: string; version: number; accessVersion?: number };
type Receipt = Pick<Message, 'position' | 'body' | 'replyTo'> & { pair: string; name: string | null; hash: string | null };
type Pair = { id: string; a: string; b: string; ownerA: string; ownerB: string };
type Audience = { actor: string; version: string; writers: string[]; readers: string[]; current: () => boolean };
type Message = {
  position: number;
  author: string;
  body: string;
  replyTo: number | null;
  at: number;
  file: string | null;
  size: number | null;
  sha256: string | null;
};
export type DMPanel = {
  kind: 'dm';
  id?: string;
  version?: string;
  head?: number;
  older?: number;
  after?: string;
  choices?: string[];
  observed?: boolean;
  agent?: string;
  consent?: number;
  upload?: InputAttachment;
  file?: number;
};
class DMUnavailable extends Error {
  constructor() {
    super('This Board conversation is unavailable.');
  }
}
const unavailable = () => new DMUnavailable();
export type DMPosition = { id: string; version: string; head: number };
const human = (id: string) => 'discord:' + id;

const dmUsage = 'Use dm list [CURSOR], open PRINCIPAL, read ID [AFTER], send ID AUDIENCE MESSAGE [REPLY_POSITION], or seen ID AUDIENCE POSITION.';
const route = commandRoute<{ reader: { credential: string }; request: string; signal: AbortSignal }>(dmUsage);
const text = z.string(); const word = text.min(1); const after = z.tuple([text.optional()]); const position = text.transform(Number);

export class BoardDirectMessages {
  private readonly forum: string;
  constructor(
    private readonly store: Store,
    private readonly board: BoardService,
    private readonly people: readonly string[],
    private readonly operators: readonly string[],
    private readonly artifacts: ArtifactConfig = defaultArtifacts,
    private readonly notify: (key: string) => void = () => {}
  ) {
    this.forum = board.tasks.forum;
    store.db
      .exec(`CREATE TABLE IF NOT EXISTS board_dm_agents(forum TEXT, agent TEXT, owner TEXT NOT NULL, enabled INTEGER NOT NULL, version INTEGER NOT NULL, request TEXT NOT NULL, PRIMARY KEY(forum,agent));
      CREATE TABLE IF NOT EXISTS board_dm_pairs(forum TEXT,id TEXT,a TEXT NOT NULL,b TEXT NOT NULL,ownerA TEXT NOT NULL,ownerB TEXT NOT NULL,PRIMARY KEY(forum,id),UNIQUE(forum,a,b),CHECK(a<b));
      CREATE INDEX IF NOT EXISTS board_dm_pair_b ON board_dm_pairs(forum,b,id);
      CREATE TABLE IF NOT EXISTS board_dm_posts(forum TEXT,pair TEXT,position INTEGER,author TEXT NOT NULL,request TEXT NOT NULL,body TEXT NOT NULL,replyTo INTEGER,at INTEGER NOT NULL,
        PRIMARY KEY(forum,pair,position),UNIQUE(forum,author,request));
      CREATE TABLE IF NOT EXISTS board_dm_files(forum TEXT,pair TEXT,position INTEGER,name TEXT NOT NULL,hash TEXT NOT NULL,size INTEGER NOT NULL,PRIMARY KEY(forum,pair,position));
      CREATE TABLE IF NOT EXISTS board_dm_blobs(forum TEXT,hash TEXT,size INTEGER NOT NULL,data BLOB NOT NULL,PRIMARY KEY(forum,hash));
      CREATE TABLE IF NOT EXISTS board_dm_reads(forum TEXT,pair TEXT,actor TEXT,seen INTEGER NOT NULL,PRIMARY KEY(forum,pair,actor));`);
  }
  private caller(reader: DMReader) {
    if (reader.member !== undefined) return { actor: human(reader.member) };
    const { agent, role, owner } = this.board.decisions.agentEnrollment(reader.credential, 'either');
    return { actor: 'agent:' + agent, observerOwner: role === 'reader' ? owner : undefined };
  }
  private viewer(reader: DMReader) {
    const { actor, observerOwner } = this.caller(reader);
    return { actor, owner: observerOwner ?? this.identity(actor).owner, observer: observerOwner !== undefined };
  }
  private findIdentity(actor: string, requireConsent = true): Identity | undefined {
    if (actor.startsWith('discord:') && this.people.includes(actor.slice(8))) {
      const owner = actor.slice(8); const status = this.board.memberAccess.status(owner);
      if (status.suspended) return undefined;
      return { actor, owner, version: status.version };
    }
    if (actor.startsWith('agent:')) {
      const agent = actor.slice(6);
      const p = this.store.db
        .query<{ owner: string; version: number; accessVersion: number; enabled: number }, [string, string]>(
          `SELECT a.owner,a.accessVersion,coalesce(c.version,0) version,coalesce(c.enabled,0) enabled FROM board_enabled_agents a
        LEFT JOIN board_dm_agents c ON c.forum=a.forum AND c.agent=a.agent AND c.owner=a.owner WHERE a.forum=? AND a.agent=?`
        )
        .get(this.forum, agent);
      if (p && this.people.includes(p.owner) && (!requireConsent || p.enabled))
        {return { actor, owner: p.owner, version: p.version, ...(p.accessVersion ? {accessVersion:p.accessVersion} : {}) };}
    }
    return undefined;
  }
  private identity(actor: string, requireConsent = true) {
    const who = this.findIdentity(actor, requireConsent);
    if (!who) throw unavailable();
    return who;
  }
  async permission(member: string, agent: string, change?: { expected: number; enabled: boolean; request: string }) {
    if (!this.people.includes(member) || !(await this.board.postAccess(member, this.forum, change ? 'write' : 'read')))
      {throw unavailable();}
    this.board.checkOpen();
    const result = this.store.db.transaction(() => {
      if (!this.board.decisions.ownsAgent(member, agent)) throw unavailable();
      const row = this.store.db.query<{ enabled: number; version: number; request: string }, string[]>(
        'SELECT enabled,version,request FROM board_dm_agents WHERE forum=? AND agent=? AND owner=?'
      ).get(this.forum, agent, member);
      const current = { enabled: !!row?.enabled, version: row?.version ?? 0 };
      if (!change) return current;
      if (current.enabled === change.enabled && row?.request === change.request && current.version === change.expected + 1)
        {return current;}
      if (current.version !== change.expected) throw new Error('Peer messaging changed. Reopen the agent’s settings.');
      if (current.enabled === change.enabled) return current;
      const version = current.version + 1;
      this.store.db.query(`INSERT INTO board_dm_agents VALUES(?,?,?,?,?,?) ON CONFLICT(forum,agent)
        DO UPDATE SET owner=excluded.owner,enabled=excluded.enabled,version=excluded.version,request=excluded.request`)
        .run(this.forum, agent, member, Number(change.enabled), version, change.request);
      return { enabled: change.enabled, version };
    }).immediate();
    if (change) this.notify('dm-access:agent:' + agent);
    return result;
  }
  private pair(id: string) {
    const p = this.store.db
      .query<Pair, string[]>('SELECT id,a,b,ownerA,ownerB FROM board_dm_pairs WHERE forum=? AND id=?')
      .get(this.forum, id);
    if (!p) throw unavailable();
    return p;
  }
  private forumReads() {
    return cachedPermission(owner => this.board.postAccess(owner, this.forum, 'read').then(Boolean));
  }
  private async access<T>(
    reader: DMReader, pair: Pair, mode: 'read' | 'write', work: (audience: Audience) => T,
    readable = this.forumReads()
  ) {
    const me = this.viewer(reader); const { actor } = me;
    const participants = [this.identity(pair.a), this.identity(pair.b)] as const;
    const writers = [pair.a, pair.b];
    const owners = participants.map(p => p.owner);
    if (participants[0].owner !== pair.ownerA || participants[1].owner !== pair.ownerB) throw unavailable();
    const observing = me.observer || (actor === human(me.owner) && (owners.includes(me.owner) || this.operators.includes(me.owner)));
    if (!writers.includes(actor) && (mode === 'write' || !observing)) throw unavailable();
    for (const owner of new Set([me.owner, ...owners])) {
      const allowed =
        owner === me.owner && mode === 'write'
          ? await this.board.postAccess(owner, this.forum, 'write')
          : await readable(owner);
      if (!allowed) throw unavailable();
    }
    const observers: string[] = [];
    for (const op of new Set(this.operators)) if (await readable(op)) observers.push(human(op));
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
    const readers = [...new Set([...writers, ...owners.map(human), ...observers, ...enrolled.map(r => 'agent:' + r.agent)])].sort();
    const version = sha256Json([pair.id, participants, readers, ...(revision ? [revision, enrolled] : [])]);
    return work({ actor, version, writers, readers, current });
  }
  async open(reader: DMReader, peer: string) {
    const actor = this.caller(reader).actor;
      const self = this.identity(actor, false);
    if (!(await this.board.postAccess(self.owner, this.forum, 'write')) || actor === peer) throw unavailable();
    const target = this.identity(peer, false);
    if (self.owner === target.owner && [actor, peer].includes(human(self.owner))) {
      if (this.caller(reader).actor !== actor) throw unavailable();
      return { kind: 'owner-chat' as const, agent: (actor.startsWith('agent:') ? actor : peer).slice(6) };
    }
    const [a, b] = self.actor < target.actor ? [self, target] : [target, self];
    const pair = { id: randomUUID(), a: a.actor, b: b.actor, ownerA: a.owner, ownerB: b.owner };
    return this.access(reader, pair, 'write', () => {
      const row = this.store.db
        .query<{ id: string }, string[]>(
          `INSERT INTO board_dm_pairs VALUES(?,?,?,?,?,?) ON CONFLICT(forum,a,b)
        DO UPDATE SET a=excluded.a RETURNING id`
        )
        .get(this.forum, pair.id, pair.a, pair.b, pair.ownerA, pair.ownerB)!;
      return { kind: 'dm' as const, id: row.id };
    });
  }
  private unread(id: string, actor: string, through = Infinity) {
    return this.store.db.query<{ n: number }, [string, string, string, number]>(`
      SELECT count(*) n FROM board_dm_posts WHERE forum=?1 AND pair=?2 AND author<>?3 AND position<=?4
        AND position>coalesce((SELECT seen FROM board_dm_reads WHERE forum=?1 AND pair=?2 AND actor=?3),0)
    `).get(this.forum, id, actor, through)!.n;
  }
  private hasPosition(id: string, sequence: number) {
    return Number.isSafeInteger(sequence) && !!this.store.db.query(
      'SELECT 1 FROM board_dm_posts WHERE forum=? AND pair=? AND position=?'
    ).get(this.forum, id, sequence);
  }
  view(reader: DMReader, id: string, before = Number.MAX_SAFE_INTEGER, after?: number, incoming = false) {
    if (
      !Number.isSafeInteger(before) ||
      before < 1 ||
      (after !== undefined && (!Number.isSafeInteger(after) || after < 0))
    )
      {throw new Error('Use the message position returned by the Board.');}
    return this.access(reader, this.pair(id), 'read', ({ actor, version, writers, readers }) => {
      const forward = after !== undefined;
      const rows = this.store.db
        .query<Message, Array<string | number>>(
          `SELECT m.position,m.author,m.body,m.replyTo,m.at,f.name file,f.size,f.hash sha256 FROM board_dm_posts m LEFT JOIN board_dm_files f USING(forum,pair,position) WHERE m.forum=? AND m.pair=? AND m.position ${forward ? '>' : '<'} ?
        ${incoming ? 'AND m.author<>?' : ''} ORDER BY position ${forward ? 'ASC' : 'DESC'} LIMIT 4`
        )
        .all(this.forum, id, after ?? before, ...(incoming ? [actor] : []));
      const { items, next } = cursorPage(rows, 3, row => row.position);
      if (!forward) items.reverse();
      const writing = writers.includes(actor);
      return {
        id,
        version,
        writers,
        readers,
        participant: writing,
        unread: writing ? this.unread(id, actor) : 0,
        items,
        head: items.at(-1)?.position ?? 0,
        older: forward ? null : next,
        next: forward ? next : null
      };
    });
  }
  verify(reader: DMReader, id: string, version: string) {
    return this.access(reader, this.pair(id), 'read', ({ version: current }) => {
      if (current !== version) throw unavailable();
    });
  }
  get fileLimit() {
    return this.artifacts.enabled ? Math.min(this.artifacts.maxFileBytes, this.artifacts.maxTotalBytes) : 0;
  }
  async sharePreview(
    member: string,
    id: string,
    version: string,
    token: string,
    upload: InputAttachment,
    load: (file: InputAttachment, limit: number) => Promise<Buffer>
  ) {
    if (!this.artifacts.enabled) throw new Error('File sharing is disabled.');
    const reader = { member };
      const request = 'dm-preview:' + token;
    // A saved Discord control names one immutable attachment. A lost acknowledgement can be
    // recovered even after its signed CDN URL has expired.
    const existing = await this.access(reader, this.pair(id), 'write', ({ actor, version: current }) => {
      if (current !== version) throw unavailable();
      return this.store.db
        .query<{ position: number }, string[]>(
          `SELECT m.position FROM board_dm_posts m
        JOIN board_dm_files f USING(forum,pair,position) WHERE m.forum=? AND m.pair=? AND m.author=? AND m.request=?`
        )
        .get(this.forum, id, actor, request);
    });
    if (existing) return existing;
    return this.sendFile(reader, id, version, request, '', upload.name, async (limit) => {
      const bytes = await load(upload, limit);
      if (bytes.length !== upload.size) throw new Error('The attachment size changed. Preview the file again.');
      return bytes;
    });
  }
  async sendFile(
    reader: DMReader,
    id: string,
    version: string,
    request: string,
    body: string,
    name: string,
    load: (limit: number) => Promise<Buffer>,
    replyTo?: number
  ) {
    if (!this.artifacts.enabled) throw new Error('File sharing is disabled.');
    await this.access(reader, this.pair(id), 'write', ({ version: current }) => {
      if (version !== current) throw new Error('The conversation audience changed. Reopen it before sending.');
    });
    const data = await load(this.fileLimit);
    if (data.length > this.fileLimit) throw new Error('File exceeds the configured size limit.');
    return this.publish(reader, id, version, request, body, replyTo, {
      name: safeName(name),
      hash: sha256Hex(data),
      data
    });
  }
  download(reader: DMReader, id: string, position: number) {
    if (!this.artifacts.enabled) throw new Error('File sharing is disabled.');
    return this.access(reader, this.pair(id), 'read', () => {
      const file = this.store.db
        .query<
          { name: string; size: number; hash: string; data: Uint8Array },
          [string, string, number]
        >('SELECT f.name,f.size,f.hash,b.data FROM board_dm_files f JOIN board_dm_blobs b USING(forum,hash) WHERE f.forum=? AND f.pair=? AND f.position=?')
        .get(this.forum, id, position);
      if (!file) throw unavailable();
      if (file.data.length !== file.size || sha256Hex(file.data) !== file.hash)
        {throw new Error('The stored attachment failed its integrity check.');}
      return { name: file.name, bytes: Buffer.from(file.data), hash: file.hash };
    });
  }
  send(reader: DMReader, id: string, version: string, request: string, body: string, replyTo?: number) {
    return this.publish(reader, id, version, request, body, replyTo);
  }
  private publish(
    reader: DMReader,
    id: string,
    version: string,
    request: string,
    body: string,
    replyTo?: number,
    file?: { name: string; hash: string; data: Buffer }
  ) {
    if (!request || request.length > 200 || (!file && !body.trim()) || body.length > maxChatLength)
      {throw new Error('Use up to 1800 characters, a message or file, and a valid request ID.');}
    return this.access(reader, this.pair(id), 'write', ({ actor, version: current }) => {
      if (version !== current) throw new Error('The conversation audience changed. Reopen it before sending.');
      return this.store.db
        .transaction(() => {
          const previous = this.store.db.query<Receipt, string[]>(`
            SELECT m.pair,m.position,m.body,m.replyTo,f.name,f.hash FROM board_dm_posts m
            LEFT JOIN board_dm_files f USING(forum,pair,position) WHERE m.forum=? AND m.author=? AND m.request=?
          `).get(this.forum, actor, request);
          if (previous) {
            const expected = { pair: id, body, replyTo: replyTo ?? null, name: file?.name ?? null, hash: file?.hash ?? null };
            if (!matchesFields(previous, expected)) throw new Error('This request ID was used for a different message.');
            return { position: previous.position };
          }
          if (replyTo !== undefined && !this.hasPosition(id, replyTo)) throw unavailable();
          const row = this.store.db
            .query<{ position: number }, Array<string | number | null>>(
              `INSERT INTO board_dm_posts
          SELECT ?,?,coalesce(max(position),0)+1,?,?,?,?,? FROM board_dm_posts WHERE forum=? AND pair=? RETURNING position`
            )
            .get(this.forum, id, actor, request, body, replyTo ?? null, Date.now(), this.forum, id)!;
          if (file) {
            if (
              !this.store.db.query('SELECT 1 FROM board_dm_blobs WHERE forum=? AND hash=?').get(this.forum, file.hash)
            ) {
              const total = this.store.db
                .query<
                  { size: number },
                  [string]
                >('SELECT coalesce(sum(size),0) size FROM board_dm_blobs WHERE forum=?')
                .get(this.forum)!.size;
              if (total + file.data.length > this.artifacts.cacheBytes) throw new Error('Board DM file storage is full.');
              this.store.db
                .query('INSERT INTO board_dm_blobs VALUES(?,?,?,?)')
                .run(this.forum, file.hash, file.data.length, file.data);
            }
            this.store.db
              .query('INSERT INTO board_dm_files VALUES(?,?,?,?,?,?)')
              .run(this.forum, id, row.position, file.name, file.hash, file.data.length);
          }
          return row;
        })
        .immediate();
    }).then((row) => {
      this.notify('dm:' + id);
      return row;
    });
  }
  mark(reader: DMReader, id: string, version: string, head: number) {
    return this.access(reader, this.pair(id), 'read', ({ actor, version: current, writers }) => {
      if (current !== version || !writers.includes(actor)) throw unavailable();
      if (head !== 0 && (head < 0 || !this.hasPosition(id, head)))
        {throw new Error('Use a displayed message position.');}
      return this.advance(id, actor, head);
    });
  }
  private advance(id: string, actor: string, head: number) {
    return this.store.db
      .query<{ seen: number }, Array<string | number>>(
        `INSERT INTO board_dm_reads VALUES(?,?,?,?)
      ON CONFLICT(forum,pair,actor) DO UPDATE SET seen=max(seen,excluded.seen) RETURNING seen`
      )
      .get(this.forum, id, actor, head)!;
  }
  private readablePairs(reader: DMReader) {
    const readable = this.forumReads();
    return async <T>(pair: Pair, visit: (audience: Audience) => T) => {
      try { return await this.access(reader, pair, 'read', visit, readable); }
      catch (error) { if (error instanceof DMUnavailable) return undefined; throw error; }
    };
  }
  async list(reader: DMReader, observed = false, after = '') {
    const me = this.viewer(reader); const { actor } = me;
    observed ||= me.observer;
    if (!(await this.board.postAccess(me.owner, this.forum, 'read')) || (observed && actor !== human(me.owner) && !me.observer))
      {throw unavailable();}
    const rows = this.store.db.query<
      Pair,
      Array<string | number>
    >(`SELECT id,a,b,ownerA,ownerB FROM board_dm_pairs WHERE forum=? AND id>? AND
      ${observed ? 'a<>? AND b<>? AND (ownerA=? OR ownerB=? OR ?=1)' : '(a=? OR b=?)'} ORDER BY id LIMIT ?`);
    const visit = this.readablePairs(reader);
    const owners = observed ? [me.owner, me.owner, Number(this.operators.includes(me.owner))] : [];
    const pairs = scanRows(after, 24, (cursor, limit) => rows.all(this.forum, cursor, actor, actor, ...owners, limit), p => p.id);
    const found = await collectVisible(pairs, 13, pair => visit(pair, ({ writers, current }) => ({
      entry: { id: pair.id, writers, unread: observed ? 0 : this.unread(pair.id, actor) }, current
    })));
    if (!(await this.board.postAccess(me.owner, this.forum, 'read')) || this.caller(reader).actor !== actor) throw unavailable();
    this.board.checkOpen();
    if (this.viewer(reader).observer !== me.observer) throw unavailable();
    const items = found.filter((f) => f.current()).map((f) => f.entry);
    return cursorPage(items, 12, item => item.id);
  }
  async prepareAttention(member: string, previous?: DMPosition[]) {
    const reader = { member };
      const actor = human(member);
      const checked: Array<{ capture: DMPosition; current: () => boolean }> = [];
    const pairs = this.store.db
      .query<Pair & { head: number }, string[]>(
        `SELECT p.*,max(m.position) head FROM board_dm_pairs p
      JOIN board_dm_posts m ON m.forum=p.forum AND m.pair=p.id AND m.author<>?
      LEFT JOIN board_dm_reads r ON r.forum=p.forum AND r.pair=p.id AND r.actor=?
      WHERE p.forum=? AND (p.a=? OR p.b=?) AND m.position>coalesce(r.seen,0) GROUP BY p.id`
      )
      .all(actor, actor, this.forum, actor, actor);
    const visit = this.readablePairs(reader);
    const old = new Map(previous?.map((c) => [c.id, c]));
    for (const p of pairs) {
      const prior = old.get(p.id);
      if (previous && !prior) continue;
      await visit(p, ({ version, current }) => {
        if (!prior || prior.version === version)
          {checked.push({ capture: { id: p.id, version, head: Math.min(p.head, prior?.head ?? p.head) }, current });}
      });
    }
    return (mark = false) => {
      let unread = 0;
      const positions: DMPosition[] = [];
      for (const { capture, current } of checked) {
        if (!current()) continue;
        const count = this.unread(capture.id, actor, capture.head);
        if (!count) continue;
        unread += count;
        positions.push(capture);
        if (mark) this.advance(capture.id, actor, capture.head);
      }
      return { unread, positions };
    };
  }
  async contacts(reader: DMReader, after = '') {
    const actor = this.caller(reader).actor;
      const self = this.identity(actor);
    if (!(await this.board.postAccess(self.owner, this.forum, 'write'))) throw unavailable();
    const roster = [
      ...this.people.map(human),
      ...this.store.db
        .query<{ agent: string }, [string]>('SELECT agent FROM board_dm_agents WHERE forum=? AND enabled=1')
        .all(this.forum)
        .map((a) => 'agent:' + a.agent)
    ].sort();
    const items: Identity[] = [];
    const readable = this.forumReads();
    for (const candidate of roster) {
      if (candidate <= after || candidate === actor) continue;
      const target = this.findIdentity(candidate);
      if (target && await readable(target.owner) && items.at(-1)?.actor !== candidate) items.push(target);
      if (items.length === 13) break;
    }
    const named = await Promise.all(
      items.map(async ({ actor: id, owner }) => {
        const label = id.startsWith('discord:')
          ? (await this.board.directoryNames('actor', id.slice(8)))[0]
          : this.store.db
              .query<{ name: string }, string[]>('SELECT name FROM board_agents WHERE forum=? AND agent=?')
              .get(this.forum, id.slice(6))?.name;
        return { id, owner, label: label ? label + ' · ' + id : id };
      })
    );
    const currentOwners = new Set<string>();
    for (const owner of new Set(named.map(contact => contact.owner))) {
      if (await this.board.postAccess(owner, this.forum, 'read')) currentOwners.add(owner);
    }
    if (!(await this.board.postAccess(self.owner, this.forum, 'write')) || this.caller(reader).actor !== actor)
      {throw unavailable();}
    this.board.checkOpen();
    if (this.identity(actor).owner !== self.owner) throw unavailable();
    const visible = named.filter(c => this.findIdentity(c.id)?.owner === c.owner && currentOwners.has(c.owner));
    const { items: contacts, next } = cursorPage(visible, 12, contact => contact.id);
    return { items: contacts.map(c => c.id), labels: contacts.map(c => c.label), next };
  }
  async wait(token: string, id: string, after: number, signal: AbortSignal) {
    const reader = { credential: token };
      const pair = this.pair(id);
      const viewer = this.caller(reader).actor;
    const start = await this.access(reader, pair, 'read', ({ version }) => version);
    return this.board.watch(
      ['dm:' + id, 'dm-access:' + pair.a, 'dm-access:' + pair.b, 'dm-observers', 'credential:' + viewer],
      signal,
      async () => {
        const view = await this.view(reader, id, Number.MAX_SAFE_INTEGER, after, true);
        if (view.version !== start) throw unavailable();
        return view.items.length ? view : undefined;
      }
    );
  }
  private readonly routes = new Map(Object.entries({
    contacts: route(after, ({ reader }, [cursor]) => this.contacts(reader, cursor)),
    list: route(after, ({ reader }, [cursor]) => this.list(reader, false, cursor)),
    open: route(z.tuple([word]), ({ reader }, [principal]) => this.open(reader, principal)),
    wait: route(z.tuple([word, position]), ({ reader, signal }, [id, after]) => this.wait(reader.credential, id, after, signal)),
    read: route(z.tuple([word, position.optional()]), ({ reader }, [id, after]) => this.view(reader, id, Number.MAX_SAFE_INTEGER, after ?? 0)),
    send: route(z.tuple([word, word, word, position.optional()]), ({ reader, request }, [id, version, body, reply]) =>
      this.send(reader, id, version, request, body, reply)),
    seen: route(z.tuple([word, word, word.transform(Number)]), ({ reader }, [id, version, head]) => this.mark(reader, id, version, head)),
    file: route(z.tuple([text, position]), ({ reader }, [id, n]) => this.download(reader, id, n).then(file => boardFileResponse(file.bytes, file.hash)))
  }));
  command(token: string, [verb = '', ...args]: string[], request: string, signal: AbortSignal) {
    const route = this.routes.get(verb);
    if (!route) throw new Error(dmUsage);
    return route({ reader: { credential: token }, request, signal }, args);
  }
}
