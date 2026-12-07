import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import type { FactoryFeedback } from './factory-feedback.js';
import type { GitHubAppTarget, GitHubHTTP } from './github-app.js';
import { GitHubRejection, PublicationThrottled } from './github-app.js';
import { githubReplies, type ReplyTarget } from './github-replies.js';

export type ReplyScope = {
  mapping: string;
  channel: string;
  task: string;
  boundary: string;
  app: GitHubAppTarget;
  item: Pick<ReplyTarget, 'kind' | 'number' | 'externalId'>;
};
type RecordBase = {
  id: string;
  scope: string;
  mapping: string;
  channel: string;
  repository: string;
  number: number;
  actor: string;
  author: string;
};
export type ReplyGrant = RecordBase & { allow: number; prior: string | null; approved: number };
export type FactoryReply = RecordBase &
  ReplyTarget & {
    grantId: string;
    bot: number;
    body: string;
    attempted: number;
    retryAt: number;
    remote: number | null;
    delivered: number;
    declined: number;
  };
type ScopeCheck = (
  member: string,
  channel: string,
  repository: string,
  number: number
) => Promise<ReplyScope>;
const denied = () => Error('This GitHub reply or its permission is unavailable in this post.');
const scopeKey = (s: ReplyScope) =>
  createHash('sha256')
    .update(
      JSON.stringify([
        s.mapping,
        s.channel,
        s.task,
        s.boundary,
        s.app.repository,
        s.app.repositoryId,
        s.app.installationId,
        s.app.appId,
        s.app.botUserId,
        s.app.privateKeyFile,
        s.item.kind,
        s.item.number,
        s.item.externalId
      ])
    )
    .digest('hex');
const message = (r: FactoryReply) =>
  r.body + '\n\n— Discord member ' + r.author + '\n\n<!-- diswarm:reply ' + r.id + ' -->';
export class FactoryReplies {
  private recovery?: Promise<void>;
  constructor(
    private db: Database,
    private forum: string,
    private scope: ScopeCheck,
    private operator: (id: string) => boolean,
    private writable: () => boolean,
    private io: GitHubHTTP = { request: (url, init) => fetch(url, init) }
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS board_factory_reply_grants(
      id TEXT PRIMARY KEY,request TEXT UNIQUE NOT NULL,scope TEXT NOT NULL,mapping TEXT NOT NULL,channel TEXT NOT NULL,repository TEXT NOT NULL,
      number INTEGER NOT NULL,actor TEXT NOT NULL,author TEXT NOT NULL,allow INTEGER NOT NULL,prior TEXT,approved INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS factory_reply_author ON board_factory_reply_grants(scope,author,approved);
      CREATE TABLE IF NOT EXISTS board_factory_replies(
      id TEXT PRIMARY KEY,request TEXT UNIQUE NOT NULL,scope TEXT NOT NULL,mapping TEXT NOT NULL,channel TEXT NOT NULL,repository TEXT NOT NULL,
      number INTEGER NOT NULL,actor TEXT NOT NULL,author TEXT NOT NULL,grantId TEXT NOT NULL,externalId INTEGER NOT NULL,kind TEXT NOT NULL,
      inlineId INTEGER,parent INTEGER,bot INTEGER NOT NULL,body TEXT NOT NULL,attempted INTEGER NOT NULL DEFAULT 0,retryAt INTEGER NOT NULL DEFAULT 0,
      remote INTEGER,delivered INTEGER NOT NULL DEFAULT 0,declined INTEGER NOT NULL DEFAULT 0);`);
    db.exec(
      'CREATE TABLE IF NOT EXISTS board_factory_reply_checks(id TEXT PRIMARY KEY, nextCheck INTEGER NOT NULL)'
    );
  }
  private write() {
    if (!this.writable()) throw Error('The task writer is parked. Reopen it before changing Factory state.');
  }
  settled() {
    return this.recovery;
  }
  reconcile() {
    return (this.recovery ??= this.scan().finally(() => {
      this.recovery = undefined;
    }));
  }
  private async scan() {
    if (!this.writable()) return;
    const rows = this.db
      .query<FactoryReply, [string, number]>(
        `SELECT r.* FROM board_factory_replies r
      JOIN board_factory_changes m ON m.id=r.mapping LEFT JOIN board_factory_reply_checks c ON c.id=r.id
      WHERE m.forum=? AND r.attempted=1 AND r.delivered=0 AND r.declined=0 AND COALESCE(c.nextCheck,0)<=?
      ORDER BY COALESCE(c.nextCheck,0),r.rowid LIMIT 4`
      )
      .all(this.forum, Date.now());
    for (const row of rows) {
      if (!this.writable()) return;
      const schedule = this.db.query('INSERT OR REPLACE INTO board_factory_reply_checks VALUES(?,?)');
      schedule.run(row.id, Date.now() + 300000);
      try {
        await this.deliver(row.author, row.channel, row.id, false);
      } catch (error) {
        if (error instanceof PublicationThrottled && this.writable())
          schedule.run(row.id, Math.max(Date.now() + 300000, error.retryAt));
        // Other candidates can still reconcile while this source or provider is unavailable.
      }
    }
  }
  private current(scope: string, author: string) {
    return this.db
      .query<
        ReplyGrant,
        [string, string]
      >('SELECT * FROM board_factory_reply_grants WHERE scope=? AND author=? AND approved>0 ORDER BY approved DESC LIMIT 1')
      .get(scope, author);
  }
  private grant(id: string) {
    return this.db.query<ReplyGrant, [string]>('SELECT * FROM board_factory_reply_grants WHERE id=?').get(id);
  }
  private row(id: string) {
    return this.db.query<FactoryReply, [string]>('SELECT * FROM board_factory_replies WHERE id=?').get(id);
  }
  async grantTarget(g: ReplyGrant) {
    const scope = await this.scope(g.actor, g.channel, g.repository, g.number);
    if (scopeKey(scope) !== g.scope || !this.operator(g.actor)) throw denied();
    return { kind: scope.item.kind, bot: scope.app.botUserId };
  }
  async propose(
    actor: string,
    channel: string,
    repository: string,
    number: number,
    author: string,
    allow: boolean,
    request: string
  ) {
    if (!this.operator(actor) || !request) throw denied();
    const scope = await this.scope(actor, channel, repository, number),
      key = scopeKey(scope);
    // Withdrawal remains possible when the named author has lost Discord access.
    if (allow && author !== actor && scopeKey(await this.scope(author, channel, repository, number)) !== key) throw denied();
    if (!this.operator(actor) || scopeKey(await this.scope(actor, channel, repository, number)) !== key)
      throw denied();
    const old = this.db
      .query<ReplyGrant, [string]>('SELECT * FROM board_factory_reply_grants WHERE request=?')
      .get(request);
    if (old) {
      if (old.scope !== key || old.actor !== actor || old.author !== author || old.allow !== Number(allow))
        throw denied();
      return old;
    }
    const id = crypto.randomUUID();
    this.write();
    this.db
      .query(
        `INSERT INTO board_factory_reply_grants(id,request,scope,mapping,channel,repository,number,actor,author,allow,prior)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(
        id,
        request,
        key,
        scope.mapping,
        channel,
        scope.app.repository,
        number,
        actor,
        author,
        Number(allow),
        this.current(key, author)?.id ?? null
      );
    return this.grant(id)!;
  }
  async approve(actor: string, channel: string, id: string) {
    const g = this.grant(id);
    if (!g || g.actor !== actor || g.channel !== channel || !this.operator(actor)) throw denied();
    if (g.allow && g.author !== actor && scopeKey(await this.scope(g.author, channel, g.repository, g.number)) !== g.scope)
      throw denied();
    if (
      scopeKey(await this.scope(actor, channel, g.repository, g.number)) !== g.scope ||
      !this.operator(actor)
    )
      throw denied();
    return this.db
      .transaction(() => {
        this.write();
        const current = this.current(g.scope, g.author);
        if (current?.id === g.id) return current;
        if (g.approved || (current?.id ?? null) !== g.prior)
          throw Error('The reply permission changed. Open a new proposal.');
        this.db
          .query('UPDATE board_factory_reply_grants SET approved=? WHERE id=?')
          .run((current?.approved ?? 0) + 1, g.id);
        return this.grant(id)!;
      })
      .immediate();
  }
  private parent(scope: ReplyScope, selected: number | null) {
    if (selected === null) return null;
    const { item } = scope;
    if (item.kind !== 'pull' || !Number.isSafeInteger(selected) || selected < 1) throw denied();
    const result = this.db
      .query<{ parent: number | null; versions: number; missing: number }, [string, number, number, number]>(
        `SELECT min(COALESCE(l.parent,f.objectId)) parent,count(DISTINCT COALESCE(l.parent,f.objectId)) versions,
       max(f.action='deleted' OR l.delivery IS NULL) missing FROM board_factory_visible_feedback f
       LEFT JOIN board_factory_feedback_locations l ON l.mapping=f.mapping AND l.delivery=f.delivery
       WHERE f.mapping=? AND f.number=? AND f.prId=? AND f.kind='inline' AND f.objectId=?`
      )
      .get(scope.mapping, item.number, item.externalId, selected);
    if (result?.versions !== 1 || result.missing || !result.parent) throw denied();
    // A signed deletion of the parent also retires a child selection.
    if (
      this.db
        .query(
          "SELECT 1 FROM board_factory_visible_feedback WHERE mapping=? AND number=? AND prId=? AND kind='inline' AND objectId=? AND action='deleted'"
        )
        .get(scope.mapping, item.number, item.externalId, result.parent)
    )
      throw denied();
    return result.parent;
  }
  async draft(
    actor: string,
    channel: string,
    repository: string,
    number: number,
    inlineId: number | null,
    body: string,
    request: string
  ) {
    if (!request || !body.trim() || body.length > 1200 || /<!--\s*diswarm:reply/i.test(body))
      throw Error('Enter a reply of 1 to 1,200 characters.');
    const scope = await this.scope(actor, channel, repository, number),
      key = scopeKey(scope),
      grant = this.current(key, actor);
    if (!grant?.allow || !this.operator(grant.actor)) throw denied();
    const parent = this.parent(scope, inlineId);
    const old = this.db
      .query<FactoryReply, [string]>('SELECT * FROM board_factory_replies WHERE request=?')
      .get(request);
    if (old) {
      if (old.grantId !== grant.id || old.body !== body || old.inlineId !== inlineId || old.parent !== parent)
        throw denied();
      return old;
    }
    const id = crypto.randomUUID();
    this.write();
    this.db
      .query(
        `INSERT INTO board_factory_replies(id,request,scope,mapping,channel,repository,number,actor,author,grantId,externalId,kind,inlineId,parent,bot,body)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(
        id,
        request,
        key,
        scope.mapping,
        channel,
        scope.app.repository,
        number,
        actor,
        actor,
        grant.id,
        scope.item.externalId,
        scope.item.kind,
        inlineId,
        parent,
        scope.app.botUserId,
        body
      );
    return this.row(id)!;
  }
  private async access(actor: string, channel: string, id: string) {
    const row = this.row(id);
    if (!row || row.actor !== actor || row.channel !== channel) throw denied();
    const grant = this.grant(row.grantId);
    if (!grant || !this.operator(grant.actor)) throw denied();
    if (grant.actor !== actor && scopeKey(await this.scope(grant.actor, channel, row.repository, row.number)) !== row.scope)
      throw denied();
    const scope = await this.scope(actor, channel, row.repository, row.number);
    if (
      scopeKey(scope) !== row.scope ||
      this.current(row.scope, actor)?.id !== row.grantId ||
      !grant.allow ||
      !this.operator(grant.actor) ||
      this.parent(scope, row.inlineId) !== row.parent
    )
      throw denied();
    return { row: this.row(id)!, scope };
  }
  async receipt(actor: string, channel: string, id: string) {
    return (await this.access(actor, channel, id)).row;
  }
  async deliver(actor: string, channel: string, id: string, confirm: boolean) {
    const { row, scope } = await this.access(actor, channel, id);
    if (row.delivered || row.declined || row.retryAt > Date.now() || (!row.attempted && !confirm)) return row;
    this.write();
    const github = await githubReplies(scope.app, row, this.io),
      body = message(row);
    await github.checkGrant();
    const refreshed = (await this.access(actor, channel, id)).row;
    if (refreshed.delivered || refreshed.declined || refreshed.retryAt > Date.now()) return refreshed;
    this.write();
    let remote = refreshed.remote;
    if (!refreshed.attempted) {
      // Commit before crossing the network. An ambiguous attempt can subsequently perform reads only.
      if (
        !confirm ||
        !this.db.query('UPDATE board_factory_replies SET attempted=1 WHERE id=? AND attempted=0').run(id)
          .changes
      )
        return this.row(id)!;
      try {
        remote = await github.post(body);
      } catch (error) {
        this.write();
        if (error instanceof PublicationThrottled)
          this.db
            .query('UPDATE board_factory_replies SET attempted=0,retryAt=? WHERE id=?')
            .run(error.retryAt, id);
        else if (error instanceof GitHubRejection && error.status !== 408)
          this.db.query('UPDATE board_factory_replies SET declined=1 WHERE id=?').run(id);
        return this.receipt(actor, channel, id);
      }
      this.write();
      this.db.query('UPDATE board_factory_replies SET remote=? WHERE id=?').run(remote, id);
    }
    const verified = remote ? await github.read(remote, body) : await github.find(body);
    if (verified) {
      this.write();
      this.db.query('UPDATE board_factory_replies SET delivered=1,remote=? WHERE id=?').run(verified, id);
    }
    return (await this.access(actor, channel, id)).row;
  }
  echo(mapping: string, f: FactoryFeedback) {
    if (f.kind === 'review' || f.action !== 'created' || f.authorId !== f.sender) return false;
    const id = /<!-- diswarm:reply ([a-f0-9-]{36}) -->$/.exec(f.body)?.[1];
    const r = id && this.row(id);
    return (
      !!r &&
      !!r.attempted &&
      !r.declined &&
      r.mapping === mapping &&
      r.number === f.number &&
      r.bot === f.sender &&
      (r.remote === null || r.remote === f.objectId) &&
      message(r) === f.body &&
      (r.parent === null
        ? f.kind === 'comment'
        : f.kind === 'inline' && f.prId === r.externalId && f.location?.parent === r.parent)
    );
  }
}
