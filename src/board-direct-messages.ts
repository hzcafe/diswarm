import { cursorPage } from './pagination.js';
import { commandRoute } from './validation.js';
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
type Pair = { id: string; a: string; b: string; ownerA: string; ownerB: string };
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
const text = z.string(), word = text.min(1), after = z.tuple([text.optional()]), position = text.transform(Number);

export class BoardDirectMessages {
  private readonly forum: string;
  constructor(
    private store: Store,
    private board: BoardService,
    private people: readonly string[],
    private operators: readonly string[],
    private artifacts: ArtifactConfig = defaultArtifacts,
    private notify: (key: string) => void = () => {}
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
  private identity(actor: string, requireConsent = true): Identity {
    if (actor.startsWith('discord:') && this.people.includes(actor.slice(8))) {
      const s=this.board.memberAccess.status(actor.slice(8));
      if(s.suspended)throw unavailable();
      return {actor,owner:actor.slice(8),version:s.version};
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
        return { actor, owner: p.owner, version: p.version, ...(p.accessVersion ? {accessVersion:p.accessVersion} : {}) };
    }
    throw unavailable();
  }
  async permission(member: string, agent: string, change?: { expected: number; enabled: boolean; request: string }) {
    if (!this.people.includes(member) || !(await this.board.postAccess(member, this.forum, change ? 'write' : 'read')))
      throw unavailable();
    this.board.checkOpen();
    const result = this.store.db
      .transaction(() => {
        if (!this.board.decisions.ownsAgent(member, agent)) throw unavailable();
        const row = this.store.db
          .query<
            { enabled: number; version: number; request: string },
            string[]
          >('SELECT enabled,version,request FROM board_dm_agents WHERE forum=? AND agent=? AND owner=?')
          .get(this.forum, agent, member);
        let enabled = !!row?.enabled,
          version = row?.version ?? 0;
        if (change) {
          if (row?.request === change.request && version === change.expected + 1 && enabled === change.enabled)
            return { enabled, version };
          if (version !== change.expected) throw Error('Peer messaging changed. Reopen the agent’s settings.');
          if (enabled !== change.enabled) {
            enabled = change.enabled;
            version++;
            this.store.db
              .query(
                `INSERT INTO board_dm_agents VALUES(?,?,?,?,?,?) ON CONFLICT(forum,agent)
            DO UPDATE SET owner=excluded.owner,enabled=excluded.enabled,version=excluded.version,request=excluded.request`
              )
              .run(this.forum, agent, member, Number(enabled), version, change.request);
          }
        }
        return { enabled, version };
      })
      .immediate();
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
  private async access<T>(
    reader: DMReader,
    pair: Pair,
    mode: 'read' | 'write',
    work: (actor: string, version: string, writers: string[], readers: string[], current: () => boolean) => T,
    readAccess?: Map<string, boolean>
  ) {
    const me = this.viewer(reader), { actor } = me,
      writers = [pair.a, pair.b],
      participants = writers.map((id) => this.identity(id));
    const owners = [...new Set(participants.map((p) => p.owner))];
    if (participants[0]!.owner !== pair.ownerA || participants[1]!.owner !== pair.ownerB) throw unavailable();
    const observing = me.observer || (actor === human(me.owner) && (owners.includes(me.owner) || this.operators.includes(me.owner)));
    if (!writers.includes(actor) && (mode === 'write' || !observing)) throw unavailable();
    const grants = readAccess ?? new Map<string, boolean>();
    const readable = async (owner: string) => {
      if (!grants.has(owner)) grants.set(owner, !!(await this.board.postAccess(owner, this.forum, 'read')));
      return grants.get(owner)!;
    };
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
    const rolesVersion = JSON.stringify(enrolled);
    const revision = this.board.agentAccess.readerRevision();
    const current = () => {
      if (this.caller(reader).actor !== actor) throw unavailable();
      try {
        return this.board.agentAccess.readerRevision() === revision && JSON.stringify(readerRoles()) === rolesVersion && participants.every((p) => {
          const now = this.identity(p.actor);
          return now.version === p.version && now.owner === p.owner && now.accessVersion === p.accessVersion;
        });
      } catch (e) {
        if (e instanceof DMUnavailable) return false;
        throw e;
      }
    };
    if (!current()) throw unavailable();
    // Operators are a disclosed role. At read time every observer also needs current forum access.
    const readers = [...new Set([...writers, ...owners.map(human), ...observers, ...enrolled.map(r => 'agent:' + r.agent)])].sort();
    return work(actor, sha256Json([pair.id, participants, readers, ...(revision ? [revision,enrolled] : [])]), writers, readers, current);
  }
  async open(reader: DMReader, peer: string) {
    const actor = this.caller(reader).actor,
      self = this.identity(actor, false);
    if (!(await this.board.postAccess(self.owner, this.forum, 'write')) || actor === peer) throw unavailable();
    const target = this.identity(peer, false);
    if (self.owner === target.owner && [actor, peer].includes(human(self.owner))) {
      if (this.caller(reader).actor !== actor) throw unavailable();
      return { kind: 'owner-chat' as const, agent: (actor.startsWith('agent:') ? actor : peer).slice(6) };
    }
    const [a, b] = [self, target].sort((x, y) => (x.actor < y.actor ? -1 : 1));
    const pair = { id: randomUUID(), a: a!.actor, b: b!.actor, ownerA: a!.owner, ownerB: b!.owner };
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
  private seen(id: string, actor: string) {
    return (
      this.store.db
        .query<{ seen: number }, string[]>('SELECT seen FROM board_dm_reads WHERE forum=? AND pair=? AND actor=?')
        .get(this.forum, id, actor)?.seen ?? 0
    );
  }
  private unread(id: string, actor: string) {
    return this.store.db
      .query<
        { n: number },
        [string, string, string, number]
      >('SELECT count(*) n FROM board_dm_posts WHERE forum=? AND pair=? AND author!=? AND position>?')
      .get(this.forum, id, actor, this.seen(id, actor))!.n;
  }
  view(reader: DMReader, id: string, before = Number.MAX_SAFE_INTEGER, after?: number, incoming = false) {
    if (
      !Number.isSafeInteger(before) ||
      before < 1 ||
      (after !== undefined && (!Number.isSafeInteger(after) || after < 0))
    )
      throw Error('Use the message position returned by the Board.');
    return this.access(reader, this.pair(id), 'read', (actor, version, writers, readers) => {
      const forward = after !== undefined;
      const rows = this.store.db
        .query<Message, (string | number)[]>(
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
    return this.access(reader, this.pair(id), 'read', (_, current) => {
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
    if (!this.artifacts.enabled) throw Error('File sharing is disabled.');
    const reader = { member },
      request = 'dm-preview:' + token;
    // A saved Discord control names one immutable attachment. A lost acknowledgement can be
    // recovered even after its signed CDN URL has expired.
    const existing = await this.access(reader, this.pair(id), 'write', (actor, current) => {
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
      if (bytes.length !== upload.size) throw Error('The attachment size changed. Preview the file again.');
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
    if (!this.artifacts.enabled) throw Error('File sharing is disabled.');
    await this.access(reader, this.pair(id), 'write', (_, current) => {
      if (version !== current) throw Error('The conversation audience changed. Reopen it before sending.');
    });
    const data = await load(this.fileLimit);
    if (data.length > this.fileLimit) throw Error('File exceeds the configured size limit.');
    return this.publish(reader, id, version, request, body, replyTo, {
      name: safeName(name),
      hash: sha256Hex(data),
      data
    });
  }
  download(reader: DMReader, id: string, position: number) {
    if (!this.artifacts.enabled) throw Error('File sharing is disabled.');
    return this.access(reader, this.pair(id), 'read', () => {
      const file = this.store.db
        .query<
          { name: string; size: number; hash: string; data: Uint8Array },
          [string, string, number]
        >('SELECT f.name,f.size,f.hash,b.data FROM board_dm_files f JOIN board_dm_blobs b USING(forum,hash) WHERE f.forum=? AND f.pair=? AND f.position=?')
        .get(this.forum, id, position);
      if (!file) throw unavailable();
      if (file.data.length !== file.size || sha256Hex(file.data) !== file.hash)
        throw Error('The stored attachment failed its integrity check.');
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
      throw Error('Use up to 1800 characters, a message or file, and a valid request ID.');
    return this.access(reader, this.pair(id), 'write', (actor, current) => {
      if (version !== current) throw Error('The conversation audience changed. Reopen it before sending.');
      return this.store.db
        .transaction(() => {
          const previous = this.store.db
            .query<
              {
                pair: string;
                position: number;
                body: string;
                replyTo: number | null;
                name: string | null;
                hash: string | null;
              },
              string[]
            >(
              'SELECT m.pair,m.position,m.body,m.replyTo,f.name,f.hash FROM board_dm_posts m LEFT JOIN board_dm_files f USING(forum,pair,position) WHERE m.forum=? AND m.author=? AND m.request=?'
            )
            .get(this.forum, actor, request);
          if (previous) {
            if (
              previous.pair !== id ||
              previous.body !== body ||
              previous.replyTo !== (replyTo ?? null) ||
              previous.name !== (file?.name ?? null) ||
              previous.hash !== (file?.hash ?? null)
            )
              throw Error('This request ID was used for a different message.');
            return { position: previous.position };
          }
          if (
            replyTo !== undefined &&
            (!Number.isSafeInteger(replyTo) ||
              !this.store.db
                .query('SELECT 1 FROM board_dm_posts WHERE forum=? AND pair=? AND position=?')
                .get(this.forum, id, replyTo))
          )
            throw unavailable();
          const row = this.store.db
            .query<{ position: number }, (string | number | null)[]>(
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
              if (total + file.data.length > this.artifacts.cacheBytes) throw Error('Board DM file storage is full.');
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
    return this.access(reader, this.pair(id), 'read', (actor, current, writers) => {
      if (current !== version || !writers.includes(actor)) throw unavailable();
      if (
        !Number.isSafeInteger(head) ||
        head < 0 ||
        (head &&
          !this.store.db
            .query('SELECT 1 FROM board_dm_posts WHERE forum=? AND pair=? AND position=?')
            .get(this.forum, id, head))
      )
        throw Error('Use a displayed message position.');
      return this.advance(id, actor, head);
    });
  }
  private advance(id: string, actor: string, head: number) {
    return this.store.db
      .query<{ seen: number }, (string | number)[]>(
        `INSERT INTO board_dm_reads VALUES(?,?,?,?)
      ON CONFLICT(forum,pair,actor) DO UPDATE SET seen=max(seen,excluded.seen) RETURNING seen`
      )
      .get(this.forum, id, actor, head)!;
  }
  async list(reader: DMReader, observed = false, after = '') {
    const me = this.viewer(reader), { actor } = me;
    observed ||= me.observer;
    if (!(await this.board.postAccess(me.owner, this.forum, 'read')) || (observed && actor !== human(me.owner) && !me.observer))
      throw unavailable();
    const rows = this.store.db.query<
      Pair,
      (string | number)[]
    >(`SELECT id,a,b,ownerA,ownerB FROM board_dm_pairs WHERE forum=? AND id>? AND
      ${observed ? 'a<>? AND b<>? AND (ownerA=? OR ownerB=? OR ?=1)' : '(a=? OR b=?)'} ORDER BY id LIMIT 24`);
    const readAccess = new Map<string, boolean>();
    const found: { entry: { id: string; writers: string[]; unread: number }; current: () => boolean }[] = [];
    let cursor = after;
    while (found.length < 13) {
      const page = rows.all(
        this.forum,
        cursor,
        actor,
        actor,
        ...(observed ? [me.owner, me.owner, Number(this.operators.includes(me.owner))] : [])
      );
      for (const pair of page) {
        cursor = pair.id;
        try {
          found.push(
            await this.access(
              reader,
              pair,
              'read',
              (_, __, writers, ___, current) => ({
                entry: { id: pair.id, writers, unread: observed ? 0 : this.unread(pair.id, actor) },
                current
              }),
              readAccess
            )
          );
          if (found.length === 13) break;
        } catch (e) {
          if (!(e instanceof DMUnavailable)) throw e;
        }
      }
      if (page.length < 24) break;
    }
    if (!(await this.board.postAccess(me.owner, this.forum, 'read')) || this.caller(reader).actor !== actor) throw unavailable();
    this.board.checkOpen();
    if (this.viewer(reader).observer !== me.observer) throw unavailable();
    const items = found.filter((f) => f.current()).map((f) => f.entry);
    return cursorPage(items, 12, item => item.id);
  }
  async prepareAttention(member: string, previous?: DMPosition[]) {
    const reader = { member },
      actor = human(member),
      checked: { capture: DMPosition; current: () => boolean }[] = [];
    const pairs = this.store.db
      .query<Pair & { head: number }, string[]>(
        `SELECT p.*,max(m.position) head FROM board_dm_pairs p
      JOIN board_dm_posts m ON m.forum=p.forum AND m.pair=p.id AND m.author<>?
      LEFT JOIN board_dm_reads r ON r.forum=p.forum AND r.pair=p.id AND r.actor=?
      WHERE p.forum=? AND (p.a=? OR p.b=?) AND m.position>coalesce(r.seen,0) GROUP BY p.id`
      )
      .all(actor, actor, this.forum, actor, actor);
    const readAccess = new Map<string, boolean>();
    const old = new Map(previous?.map((c) => [c.id, c]));
    for (const p of pairs) {
      const prior = old.get(p.id);
      if (previous && !prior) continue;
      try {
        await this.access(
          reader,
          p,
          'read',
          (_, version, _w, _r, current) => {
            if (!prior || prior.version === version)
              checked.push({ capture: { id: p.id, version, head: Math.min(p.head, prior?.head ?? p.head) }, current });
          },
          readAccess
        );
      } catch (e) {
        if (!(e instanceof DMUnavailable)) throw e;
      }
    }
    return (mark = false) => {
      let unread = 0;
      const positions: DMPosition[] = [];
      for (const { capture, current } of checked) {
        if (!current()) continue;
        const count = this.store.db
          .query<{ n: number }, (string | number)[]>(
            `SELECT count(*) n FROM board_dm_posts
          WHERE forum=? AND pair=? AND author<>? AND position>? AND position<=?`
          )
          .get(this.forum, capture.id, actor, this.seen(capture.id, actor), capture.head)!.n;
        if (!count) continue;
        unread += count;
        positions.push(capture);
        if (mark) this.advance(capture.id, actor, capture.head);
      }
      return { unread, positions };
    };
  }
  async contacts(reader: DMReader, after = '') {
    const actor = this.caller(reader).actor,
      self = this.identity(actor);
    if (!(await this.board.postAccess(self.owner, this.forum, 'write'))) throw unavailable();
    const roster = [
      ...this.people.map(human),
      ...this.store.db
        .query<{ agent: string }, [string]>('SELECT agent FROM board_dm_agents WHERE forum=? AND enabled=1')
        .all(this.forum)
        .map((a) => 'agent:' + a.agent)
    ].sort();
    const items: Identity[] = [];
    const access = new Map<string, boolean>();
    for (const candidate of roster) {
      if (candidate <= after || candidate === actor) continue;
      let target: Identity;
      try {
        target = this.identity(candidate);
      } catch (e) {
        if (e instanceof DMUnavailable) continue;
        throw e;
      }
      if (!access.has(target.owner))
        access.set(target.owner, !!(await this.board.postAccess(target.owner, this.forum, 'read')));
      if (access.get(target.owner) && items.at(-1)?.actor !== candidate) items.push(target);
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
    const currentOwners = new Map<string, boolean>();
    for (const { owner } of named) {
      if (!currentOwners.has(owner))
        currentOwners.set(owner, !!(await this.board.postAccess(owner, this.forum, 'read')));
    }
    if (!(await this.board.postAccess(self.owner, this.forum, 'write')) || this.caller(reader).actor !== actor)
      throw unavailable();
    this.board.checkOpen();
    if (this.identity(actor).owner !== self.owner) throw unavailable();
    const visible = named.filter((c) => {
      try {
        return this.identity(c.id).owner === c.owner && currentOwners.get(c.owner);
      } catch (e) {
        if (e instanceof DMUnavailable) return false;
        throw e;
      }
    });
    const { items: contacts, next } = cursorPage(visible, 12, contact => contact.id);
    return { items: contacts.map(c => c.id), labels: contacts.map(c => c.label), next };
  }
  async wait(token: string, id: string, after: number, signal: AbortSignal) {
    const reader = { credential: token },
      pair = this.pair(id),
      viewer = this.caller(reader).actor;
    const start = await this.access(reader, pair, 'read', (_, version) => version);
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
    if (!route) throw Error(dmUsage);
    return route({ reader: { credential: token }, request, signal }, args);
  }
}
