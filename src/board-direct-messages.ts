import { collectVisible, cursorPage, scanRows } from './pagination.js';
import { commandRoute } from './validation.js';
import { z } from 'zod';
import { boardFileResponse } from './board-file-transfer.js';
import { sha256Hex } from './digest.js';
import { randomUUID } from 'node:crypto';
import { safeName } from './artifacts.js';
import { defaultArtifacts, type ArtifactConfig } from './config.js';
import type { InputAttachment } from './inbound-media.js';
import { maxChatLength } from './board-chats.js';
import type { BoardService } from './board-service.js';
import type { Store } from './store.js';
import {
  checkPage, dmTables, DMStore, human, unavailable,
  type DMFile, type DMPosition, type DMReader, type DMSend, type DMTarget, type PermissionChange, type Pair
} from './board-direct-message-store.js';
import { DMAccess } from './board-direct-message-access.js';

export type { DMPanel, DMPosition, DMReader, DMSend, DMTarget } from './board-direct-message-store.js';

const dmUsage = 'Use dm list [CURSOR], open PRINCIPAL, read ID [AFTER], send ID AUDIENCE MESSAGE [REPLY_POSITION], or seen ID AUDIENCE POSITION.';
const dmRoute = commandRoute<{ reader: { credential: string }; request: string; signal: AbortSignal }>(dmUsage);
const text = z.string(); const word = text.min(1); const cursorArg = z.tuple([text.optional()]); const positionArg = text.transform(Number);
const audienceChanged = () => new Error('The conversation audience changed. Reopen it before sending.');

export class BoardDirectMessages {
  private readonly forum: string;
  private readonly operators: readonly string[];
  private readonly artifacts: ArtifactConfig;
  private readonly notify: (key: string) => void;
  private readonly dms: DMStore;
  private readonly audiences: DMAccess;
  constructor(
    private readonly store: Store,
    private readonly board: BoardService,
    { people, operators }: { people: readonly string[]; operators: readonly string[] },
    options: { artifacts?: ArtifactConfig; notify?: (key: string) => void } = {}
  ) {
    this.forum = board.tasks.forum;
    this.operators = operators;
    this.artifacts = options.artifacts ?? defaultArtifacts;
    this.notify = options.notify ?? (() => {});
    this.dms = new DMStore(store.db, this.forum);
    this.audiences = new DMAccess(store, board, people, operators);
    store.db.exec(dmTables);
  }
  async permission(member: string, agent: string, change?: PermissionChange) {
    const result = await this.audiences.permission(member, agent, change);
    if (change) this.notify('dm-access:agent:' + agent);
    return result;
  }
  async open(reader: DMReader, peer: string) {
    const actor = this.audiences.caller(reader).actor;
      const self = this.audiences.identity(actor, false);
    if (!(await this.board.postAccess(self.owner, this.forum, 'write')) || actor === peer) throw unavailable();
    const target = this.audiences.identity(peer, false);
    if (self.owner === target.owner && [actor, peer].includes(human(self.owner))) {
      if (this.audiences.caller(reader).actor !== actor) throw unavailable();
      return { kind: 'owner-chat' as const, agent: (actor.startsWith('agent:') ? actor : peer).slice(6) };
    }
    const [a, b] = self.actor < target.actor ? [self, target] : [target, self];
    const pair = { id: randomUUID(), a: a.actor, b: b.actor, ownerA: a.owner, ownerB: b.owner };
    return this.audiences.access(reader, pair, 'write', () => {
      const row = this.store.db
        .query<{ id: string }, string[]>(
          `INSERT INTO board_dm_pairs VALUES(?,?,?,?,?,?) ON CONFLICT(forum,a,b)
        DO UPDATE SET a=excluded.a RETURNING id`
        )
        .get(this.forum, pair.id, pair.a, pair.b, pair.ownerA, pair.ownerB);
      if (!row) throw unavailable();
      return { kind: 'dm' as const, id: row.id };
    });
  }
  view(reader: DMReader, id: string, page: { before?: number; after?: number; incoming?: boolean } = {}) {
    const { before = Number.MAX_SAFE_INTEGER, after, incoming = false } = page;
    checkPage(before, after);
    return this.audiences.access(reader, this.audiences.pair(id), 'read', ({ actor, version, writers, readers }) => {
      const forward = after !== undefined;
      const rows = this.dms.page(id, { cursor: after ?? before, forward, author: incoming ? actor : undefined });
      const { items, next } = cursorPage(rows, 3, row => row.position);
      if (!forward) items.reverse();
      const writing = writers.includes(actor);
      return {
        id,
        version,
        writers,
        readers,
        participant: writing,
        unread: writing ? this.dms.unread(id, actor) : 0,
        items,
        head: items.at(-1)?.position ?? 0,
        older: forward ? null : next,
        next: forward ? next : null
      };
    });
  }
  verify(reader: DMReader, id: string, version: string) {
    return this.audiences.access(reader, this.audiences.pair(id), 'read', ({ version: current }) => {
      if (current !== version) throw unavailable();
    });
  }
  get fileLimit() {
    return this.artifacts.enabled ? Math.min(this.artifacts.maxFileBytes, this.artifacts.maxTotalBytes) : 0;
  }
  async sharePreview(
    member: string,
    { id, version }: DMTarget,
    { token, upload }: { token: string; upload: InputAttachment },
    load: (file: InputAttachment, limit: number) => Promise<Buffer>
  ) {
    if (!this.artifacts.enabled) throw new Error('File sharing is disabled.');
    const reader = { member };
    const request = 'dm-preview:' + token;
    // A saved Discord control names one immutable attachment. A lost acknowledgement can be
    // recovered even after its signed CDN URL has expired.
    const existing = await this.audiences.access(reader, this.audiences.pair(id), 'write', ({ actor, version: current }) => {
      if (current !== version) throw unavailable();
      return this.store.db
        .query<{ position: number }, string[]>(
          `SELECT m.position FROM board_dm_posts m
        JOIN board_dm_files f USING(forum,pair,position) WHERE m.forum=? AND m.pair=? AND m.author=? AND m.request=?`
        )
        .get(this.forum, id, actor, request);
    });
    if (existing) return existing;
    return this.sendFile(reader, { id, version }, { request, body: '' }, {
      name: upload.name,
      load: async (limit) => {
        const bytes = await load(upload, limit);
        if (bytes.length !== upload.size) throw new Error('The attachment size changed. Preview the file again.');
        return bytes;
      }
    });
  }
  async sendFile(
    reader: DMReader,
    target: DMTarget,
    message: DMSend,
    { name, load }: { name: string; load: (limit: number) => Promise<Buffer> }
  ) {
    if (!this.artifacts.enabled) throw new Error('File sharing is disabled.');
    await this.audiences.access(reader, this.audiences.pair(target.id), 'write', ({ version: current }) => {
      if (target.version !== current) throw audienceChanged();
    });
    const data = await load(this.fileLimit);
    if (data.length > this.fileLimit) throw new Error('File exceeds the configured size limit.');
    return this.publish(reader, target, message, {
      name: safeName(name),
      hash: sha256Hex(data),
      data
    });
  }
  download(reader: DMReader, id: string, position: number) {
    if (!this.artifacts.enabled) throw new Error('File sharing is disabled.');
    return this.audiences.access(reader, this.audiences.pair(id), 'read', () => {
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
  send(reader: DMReader, target: DMTarget, message: DMSend) {
    return this.publish(reader, target, message);
  }
  private async publish(reader: DMReader, { id, version }: DMTarget, message: DMSend, file?: DMFile) {
    const { request, body, replyTo } = message;
    if (!request || request.length > 200 || (!file && !body.trim()) || body.length > maxChatLength)
      {throw new Error('Use up to 1800 characters, a message or file, and a valid request ID.');}
    const row = await this.audiences.access(reader, this.audiences.pair(id), 'write', ({ actor, version: current }) => {
      if (version !== current) throw audienceChanged();
      return this.store.db
        .transaction(() => {
          const previous = this.dms.previous(actor, { id, ...message }, file);
          if (previous) return previous;
          if (replyTo !== undefined && !this.dms.hasPosition(id, replyTo)) throw unavailable();
          const inserted = this.dms.insert(actor, { id, ...message });
          if (file) this.dms.attach(id, inserted.position, file, this.artifacts.cacheBytes);
          return inserted;
        })
        .immediate();
    });
    this.notify('dm:' + id);
    return row;
  }
  mark(reader: DMReader, id: string, version: string, head: number) {
    return this.audiences.access(reader, this.audiences.pair(id), 'read', ({ actor, version: current, writers }) => {
      if (current !== version || !writers.includes(actor)) throw unavailable();
      if (head !== 0 && (head < 0 || !this.dms.hasPosition(id, head)))
        {throw new Error('Use a displayed message position.');}
      return this.dms.advance(id, actor, head);
    });
  }
  private async checkListing(reader: DMReader, observed: boolean) {
    const me = this.audiences.viewer(reader);
    if (!(await this.board.postAccess(me.owner, this.forum, 'read'))) throw unavailable();
    if (observed && me.actor !== human(me.owner) && !me.observer) throw unavailable();
    return me;
  }
  async list(reader: DMReader, observedOnly = false, cursor = '') {
    const observed = observedOnly || this.audiences.viewer(reader).observer;
    const me = await this.checkListing(reader, observed);
    const { actor } = me;
    const rows = this.store.db.query<
      Pair,
      Array<string | number>
    >(`SELECT id,a,b,ownerA,ownerB FROM board_dm_pairs WHERE forum=? AND id>? AND
      ${observed ? 'a<>? AND b<>? AND (ownerA=? OR ownerB=? OR ?=1)' : '(a=? OR b=?)'} ORDER BY id LIMIT ?`);
    const visit = this.audiences.readablePairs(reader);
    const owners = observed ? [me.owner, me.owner, Number(this.operators.includes(me.owner))] : [];
    const pairs = scanRows(cursor, 24, (from, limit) => rows.all(this.forum, from, actor, actor, ...owners, limit), p => p.id);
    const found = await collectVisible(pairs, 13, pair => visit(pair, ({ writers, current }) => ({
      entry: { id: pair.id, writers, unread: observed ? 0 : this.dms.unread(pair.id, actor) }, current
    })));
    if (!(await this.board.postAccess(me.owner, this.forum, 'read')) || this.audiences.caller(reader).actor !== actor) throw unavailable();
    this.board.checkOpen();
    if (this.audiences.viewer(reader).observer !== me.observer) throw unavailable();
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
    const visit = this.audiences.readablePairs(reader);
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
        const count = this.dms.unread(capture.id, actor, capture.head);
        if (!count) continue;
        unread += count;
        positions.push(capture);
        if (mark) this.dms.advance(capture.id, actor, capture.head);
      }
      return { unread, positions };
    };
  }
  contacts(reader: DMReader, cursor = '') {
    return this.audiences.contacts(reader, cursor);
  }
  async wait(token: string, id: string, since: number, signal: AbortSignal) {
    const reader = { credential: token };
      const pair = this.audiences.pair(id);
      const viewer = this.audiences.caller(reader).actor;
    const start = await this.audiences.access(reader, pair, 'read', ({ version }) => version);
    return this.board.watch(
      ['dm:' + id, 'dm-access:' + pair.a, 'dm-access:' + pair.b, 'dm-observers', 'credential:' + viewer],
      signal,
      async () => {
        const view = await this.view(reader, id, { after: since, incoming: true });
        if (view.version !== start) throw unavailable();
        return view.items.length ? view : undefined;
      }
    );
  }
  private readonly routes = new Map(Object.entries({
    contacts: dmRoute(cursorArg, ({ reader }, [cursor]) => this.contacts(reader, cursor)),
    list: dmRoute(cursorArg, ({ reader }, [cursor]) => this.list(reader, false, cursor)),
    open: dmRoute(z.tuple([word]), ({ reader }, [principal]) => this.open(reader, principal)),
    wait: dmRoute(z.tuple([word, positionArg]), ({ reader, signal }, [id, since]) => this.wait(reader.credential, id, since, signal)),
    read: dmRoute(z.tuple([word, positionArg.optional()]), ({ reader }, [id, since]) => this.view(reader, id, { after: since ?? 0 })),
    send: dmRoute(z.tuple([word, word, word, positionArg.optional()]), ({ reader, request }, [id, version, body, reply]) =>
      this.send(reader, { id, version }, { request, body, replyTo: reply })),
    seen: dmRoute(z.tuple([word, word, word.transform(Number)]), ({ reader }, [id, version, head]) => this.mark(reader, id, version, head)),
    file: dmRoute(z.tuple([text, positionArg]), ({ reader }, [id, n]) => this.download(reader, id, n).then(file => boardFileResponse(file.bytes, file.hash)))
  }));
  command(token: string, [verb = '', ...args]: string[], request: string, signal: AbortSignal) {
    const handler = this.routes.get(verb);
    if (!handler) throw new Error(dmUsage);
    return handler({ reader: { credential: token }, request, signal }, args);
  }
}
