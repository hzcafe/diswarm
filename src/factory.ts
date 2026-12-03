import { factoryOverview, factoryViews, type FactoryView } from './factory-overview.js';
import type { Database } from 'bun:sqlite';
import type { BoardService } from './board-service.js';
import { sourceFenced } from './board-writer-park.js';
import type { Config } from './config.js';
import { factoryRegistration, factoryRepoName, type FactoryRepo } from './factory-config.js';

export type FactoryChange = {
  id: string;
  forum: string;
  request: string;
  action: 'onboard' | 'revoke';
  actor: string;
  repository: string;
  repo: number;
  installation: number;
  registration: string;
  channel: string;
  task: string;
  boundary: string;
  base: number;
  decision: 'approved' | 'declined' | null;
  reviewer: string | null;
  revision: number | null;
  reviewedAt: number | null;
};
export type FactoryItem = {
  number: number;
  externalId: number;
  kind: 'issue' | 'pull';
  title: string;
  state: 'open' | 'closed' | 'merged';
  head: string | null;
  created: number;
  updated: number;
  author: string;
  authorId: number;
};
export type FactoryEvent = { action: string; sender: number; item: FactoryItem };
export type GrantScope = 'installation' | 'repository';
export class FactoryConflict extends Error {}
type Settings = Pick<Config, 'factory' | 'allowedUserIds' | 'boardOperatorUserIds'>;
const unavailable = () => new Error('This Factory mapping is unavailable in this post.');
export class Factory {
  receiverOnline = false;
  constructor(
    private db: Database,
    private board: BoardService,
    private settings: Settings,
    private now = Date.now
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS board_factory_changes(
      id TEXT PRIMARY KEY,forum TEXT NOT NULL,request TEXT NOT NULL,action TEXT NOT NULL,actor TEXT NOT NULL,
      repository TEXT NOT NULL,repo INTEGER NOT NULL,installation INTEGER NOT NULL,registration TEXT NOT NULL,
      channel TEXT NOT NULL,task TEXT NOT NULL,boundary TEXT NOT NULL,base INTEGER NOT NULL,decision TEXT,
      reviewer TEXT,revision INTEGER,reviewedAt INTEGER,UNIQUE(forum,request),UNIQUE(forum,repo,revision));
      CREATE INDEX IF NOT EXISTS board_factory_changes_post ON board_factory_changes(forum,channel,task,boundary);
      CREATE TABLE IF NOT EXISTS board_factory_provider_keys(forum TEXT NOT NULL,repo INTEGER NOT NULL,installation INTEGER NOT NULL,
        key TEXT NOT NULL,PRIMARY KEY(forum,repo,installation));
      CREATE TABLE IF NOT EXISTS board_factory_provider_grants(forum TEXT NOT NULL,repo INTEGER NOT NULL,registration TEXT NOT NULL,
        scope TEXT NOT NULL,available INTEGER NOT NULL,changed INTEGER NOT NULL,epoch INTEGER NOT NULL,PRIMARY KEY(forum,repo,registration,scope));
      CREATE TABLE IF NOT EXISTS board_factory_withdrawals(forum TEXT NOT NULL,repo INTEGER NOT NULL,registration TEXT NOT NULL,
        scope TEXT NOT NULL,changed INTEGER NOT NULL,PRIMARY KEY(forum,repo,registration,scope));
      CREATE TABLE IF NOT EXISTS board_factory_proposal_grants(proposal TEXT PRIMARY KEY,epoch INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS board_factory_deliveries(forum TEXT NOT NULL,repo INTEGER NOT NULL,id TEXT NOT NULL,
        digest TEXT NOT NULL,mapping TEXT,number INTEGER,at INTEGER NOT NULL,PRIMARY KEY(forum,repo,id),UNIQUE(forum,repo,digest));
      CREATE TABLE IF NOT EXISTS board_factory_actions(forum TEXT NOT NULL,repo INTEGER NOT NULL,delivery TEXT NOT NULL,
        action TEXT NOT NULL,sender INTEGER NOT NULL,sourceTime INTEGER NOT NULL,PRIMARY KEY(forum,repo,delivery));
      CREATE TABLE IF NOT EXISTS board_factory_action_heads(forum TEXT NOT NULL,repo INTEGER NOT NULL,delivery TEXT NOT NULL,
        head TEXT NOT NULL,PRIMARY KEY(forum,repo,delivery));
      CREATE INDEX IF NOT EXISTS board_factory_subject_events ON board_factory_deliveries(mapping,number,at);
      CREATE TABLE IF NOT EXISTS board_factory_delivery_ids(forum TEXT NOT NULL,repo INTEGER NOT NULL,id TEXT NOT NULL,
        digest TEXT NOT NULL,PRIMARY KEY(forum,repo,id));
      CREATE INDEX IF NOT EXISTS board_factory_activity ON board_factory_deliveries(mapping,at);
      CREATE TABLE IF NOT EXISTS board_factory_items(mapping TEXT NOT NULL,number INTEGER NOT NULL,externalId INTEGER NOT NULL,
        kind TEXT NOT NULL,title TEXT NOT NULL,state TEXT NOT NULL,head TEXT,created INTEGER NOT NULL,updated INTEGER NOT NULL,
        author TEXT NOT NULL,authorId INTEGER NOT NULL, PRIMARY KEY(mapping,number),UNIQUE(mapping,kind,externalId));`);
    // Pin a provider grant to the numeric installation even if the host moves its secret file
    // or renames the repository. Reuse the original key in registries created before this table.
    db.transaction(() => {
      const pin = db.query(`INSERT OR IGNORE INTO board_factory_provider_keys(forum,repo,installation,key)
        VALUES(?1,?2,?3,COALESCE((SELECT registration FROM board_factory_changes WHERE forum=?1 AND repo=?2 AND installation=?3 ORDER BY rowid LIMIT 1),?4))`);
      for (const repo of settings.factory?.repositories ?? [])
        pin.run(this.forum, repo.repositoryId, repo.installationId, factoryRegistration(repo));
    }).immediate();
  }
  private get forum() {
    return this.board.tasks.forum;
  }
  private member(user: string) {
    return this.settings.allowedUserIds.includes(user);
  }
  isOperator(user: string) {
    return this.member(user) && !!this.settings.boardOperatorUserIds?.includes(user);
  }
  writable() {
    const handoff = this.board.writerHandoff();
    return !sourceFenced(handoff) || handoff?.state === 'native';
  }
  private write() {
    if (!this.writable()) throw new Error('The task writer is parked. Reopen it before changing Factory state.');
  }
  private bound(s: Pick<FactoryChange, 'channel' | 'task' | 'boundary'>) {
    const t = this.board.inThread(s.channel);
    return t?.id === s.task && t.recordAfter === s.boundary;
  }
  private async source(
    member: string,
    s: Pick<FactoryChange, 'channel' | 'task' | 'boundary'>,
    mode: 'read' | 'write'
  ) {
    return (
      this.member(member) &&
      this.bound(s) &&
      (await this.board.postAccess(member, s.channel, mode)) &&
      this.member(member) &&
      this.bound(s)
    );
  }
  private current(repo: number) {
    return this.db
      .query<FactoryChange, [string, number]>(
        `SELECT * FROM board_factory_changes WHERE forum=? AND repo=?
      AND revision IS NOT NULL ORDER BY revision DESC LIMIT 1`
      )
      .get(this.forum, repo);
  }
  private byId(id: string) {
    return this.db
      .query<FactoryChange, string[]>('SELECT * FROM board_factory_changes WHERE forum=? AND id=?')
      .get(this.forum, id);
  }
  registered(id: number) {
    return this.settings.factory?.repositories.find((r) => r.repositoryId === id);
  }
  private providerKey(repo: FactoryRepo) {
    const record = this.db
      .query<
        { key: string },
        [string, number, number]
      >('SELECT key FROM board_factory_provider_keys WHERE forum=? AND repo=? AND installation=?')
      .get(this.forum, repo.repositoryId, repo.installationId);
    if (!record) throw Error('The Factory registration changed. Restart with the new configuration.');
    return record.key;
  }
  private grant(repo: FactoryRepo) {
    return this.db
      .query<
        { epoch: number; available: number },
        [string, number, string]
      >('SELECT COALESCE(sum(epoch),0) epoch,COALESCE(min(available),1) available FROM board_factory_provider_grants WHERE forum=? AND repo=? AND registration=?')
      .get(this.forum, repo.repositoryId, this.providerKey(repo))!;
  }
  private sameGrant(s: FactoryChange) {
    const repo = this.registered(s.repo);
    if (!repo || factoryRegistration(repo) !== s.registration) return false;
    const grant = this.grant(repo);
    return (
      !!grant.available &&
      this.db
        .query<{ epoch: number }, [string]>('SELECT epoch FROM board_factory_proposal_grants WHERE proposal=?')
        .get(s.id)?.epoch === grant.epoch
    );
  }
  private live(s: FactoryChange) {
    return (
      s.action === 'onboard' &&
      this.current(s.repo)?.id === s.id &&
      !!s.reviewer &&
      this.isOperator(s.reviewer) &&
      this.bound(s) &&
      this.sameGrant(s)
    );
  }
  private async active(s: FactoryChange) {
    return this.live(s) && (await this.source(s.reviewer!, s, 'write')) && this.live(s);
  }
  async propose(
    member: string,
    channel: string,
    request: string,
    repository: string,
    action: FactoryChange['action']
  ) {
    const name = factoryRepoName(repository);
    if (!name || !request) throw Error('Enter a GitHub repository as owner/name or its GitHub URL.');
    const task = this.board.inThread(channel);
    if (!task?.recordAfter || !this.member(member)) throw unavailable();
    const source = { channel, task: task.id, boundary: task.recordAfter };
    if (!(await this.source(member, source, 'write'))) throw unavailable();
    const target = this.settings.factory?.repositories.find((r) => r.repository === name);
    const existing = this.db
      .query<FactoryChange, string[]>(
        `SELECT * FROM board_factory_changes WHERE forum=? AND repository=? AND channel=? AND task=? AND boundary=?
      AND revision IS NOT NULL ORDER BY rowid DESC LIMIT 1`
      )
      .get(this.forum, name, channel, source.task, source.boundary);
    const repoId = action === 'revoke' && existing ? existing.repo : target?.repositoryId,
      current = repoId ? this.current(repoId) : null;
    const samePost =
      current?.task === source.task && current.channel === channel && current.boundary === source.boundary;
    const active = action === 'onboard' && samePost && (await this.active(current!));
    if (!(await this.source(member, source, 'write'))) throw unavailable();
    const id = crypto.randomUUID();
    return this.db
      .transaction(() => {
        const duplicate = this.db
          .query<FactoryChange, string[]>('SELECT * FROM board_factory_changes WHERE forum=? AND request=?')
          .get(this.forum, request);
        if (duplicate) {
          if (
            duplicate.actor !== member ||
            duplicate.task !== source.task ||
            duplicate.boundary !== source.boundary ||
            duplicate.channel !== channel ||
            duplicate.action !== action ||
            duplicate.repository !== name
          )
            throw unavailable();
          return duplicate;
        }
        this.write();
        if (!target && !(action === 'revoke' && existing))
          throw Error('This repository needs a host registration before onboarding.');
        if (current && current.action === 'onboard' && !this.bound(current) && !this.isOperator(member))
          throw unavailable();
        if (
          current?.action === 'onboard' &&
          this.bound(current) &&
          (current.task !== source.task || current.boundary !== source.boundary || current.channel !== channel)
        )
          throw Error(
            'The current mapping must be withdrawn in its original post before choosing a new destination.'
          );
        if (
          action === 'revoke' &&
          (!current ||
            current.action !== 'onboard' ||
            current.channel !== channel ||
            current.task !== source.task ||
            current.boundary !== source.boundary)
        )
          throw unavailable();
        if (action === 'onboard' && active) throw Error('This repository already has an active mapping.');
        if (action === 'onboard' && (!target || !this.grant(target).available))
          throw Error('GitHub withdrew this registered installation.');
        if (!repoId) throw unavailable();
        if (this.current(repoId)?.id !== current?.id) throw Error('The mapping changed. Open a new proposal.');
        this.db
          .query(
            `INSERT INTO board_factory_changes(id,forum,request,action,actor,repository,repo,installation,registration,channel,task,boundary,base)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`
          )
          .run(
            id,
            this.forum,
            request,
            action,
            member,
            name,
            repoId,
            action === 'revoke' ? current!.installation : target!.installationId,
            action === 'revoke' ? current!.registration : factoryRegistration(target!),
            channel,
            source.task,
            source.boundary,
            current?.revision ?? 0
          );
        this.db
          .query('INSERT INTO board_factory_proposal_grants VALUES(?,?)')
          .run(id, target ? this.grant(target).epoch : 0);
        return this.byId(id)!;
      })
      .immediate();
  }
  async review(member: string, channel: string, id: string, accept: boolean) {
    const s = this.byId(id);
    if (!this.isOperator(member) || !s || s.channel !== channel || !(await this.source(member, s, 'write')))
      throw unavailable();
    if (
      accept &&
      !s.decision &&
      (!(await this.source(s.actor, s, 'write')) || !(await this.source(member, s, 'write')))
    )
      throw unavailable();
    const decision = accept ? 'approved' : 'declined';
    return this.db
      .transaction(() => {
        this.write();
        const row = this.byId(id)!;
        if (!this.isOperator(member) || !this.bound(row)) throw unavailable();
        if (row.decision) {
          if (row.decision !== decision || row.reviewer !== member)
            throw Error('This proposal already has a review.');
          return row;
        }
        if (
          accept &&
          ((this.current(row.repo)?.revision ?? 0) !== row.base ||
            (row.action === 'onboard' && !this.sameGrant(row)))
        )
          throw Error('The registration or mapping changed. Open a new proposal.');
        this.db
          .query(
            'UPDATE board_factory_changes SET decision=?,reviewer=?,reviewedAt=?,revision=? WHERE id=? AND decision IS NULL'
          )
          .run(decision, member, this.now(), accept ? row.base + 1 : null, id);
        return this.byId(id)!;
      })
      .immediate();
  }
  private async reader(member: string, channel: string) {
    const task = this.board.inThread(channel);
    if (!task?.recordAfter) throw unavailable();
    const source = { channel, task: task.id, boundary: task.recordAfter };
    if (!(await this.source(member, source, 'read'))) throw unavailable();
    return source;
  }
  async overview(member: string, channel: string, view: FactoryView, page: number) {
    if (!factoryViews.includes(view) || !Number.isSafeInteger(page) || page < 1 || page > 100000)
      throw Error('Invalid Factory view or page.');
    const here = channel === this.forum ? undefined : await this.reader(member, channel);
    const permitted = async () =>
      this.member(member) &&
      (here ? await this.source(member, here, 'read') : await this.board.postAccess(member, this.forum, 'read'));
    if (!(await permitted())) throw unavailable();
    const candidates = this.db
      .query<FactoryChange, [string]>(
        `SELECT c.* FROM board_factory_changes c WHERE c.forum=? AND c.action='onboard'
      AND c.revision=(SELECT MAX(o.revision) FROM board_factory_changes o WHERE o.forum=c.forum AND o.repo=c.repo) ORDER BY c.repository`
      )
      .all(this.forum);
    const visible: FactoryChange[] = [];
    const checks = new Map<string, Promise<boolean>>();
    const check = (user: string, row: FactoryChange, mode: 'read' | 'write') => {
      const key = JSON.stringify([user, row.channel, row.task, row.boundary, mode]);
      let proof = checks.get(key);
      if (!proof) {
        proof = this.source(user, row, mode);
        checks.set(key, proof);
      }
      return proof;
    };
    for (const row of candidates) {
      if (this.live(row) && (await check(member, row, 'read')) && (await check(row.reviewer!, row, 'write')))
        visible.push(row);
    }
    if (!(await permitted()) || !this.member(member)) throw unavailable();
    return this.db.transaction(() =>
      factoryOverview(
        this.db,
        visible.filter((r) => this.live(r)).map((r) => r.id),
        this.now(),
        view,
        page
      )
    )();
  }
  async proposal(member: string, channel: string, id: string) {
    const s = this.byId(id);
    if (!s || s.channel !== channel || !(await this.source(member, s, 'read'))) throw unavailable();
    return this.byId(id)!;
  }
  async view(member: string, channel: string, page = 1) {
    if (!Number.isSafeInteger(page) || page < 1 || page > 100000) throw Error('Enter a valid Factory page.');
    const source = await this.reader(member, channel);
    const rows = this.db
      .query<FactoryChange, [string, string, string, string, number]>(
        `SELECT c.* FROM board_factory_changes c
      WHERE c.forum=? AND c.channel=? AND c.task=? AND c.boundary=? AND (c.decision IS NULL OR
      c.revision=(SELECT MAX(o.revision) FROM board_factory_changes o WHERE o.forum=c.forum AND o.repo=c.repo))
      ORDER BY c.rowid DESC LIMIT 6 OFFSET ?`
      )
      .all(this.forum, channel, source.task, source.boundary, (page - 1) * 5);
    const selected = rows.slice(0, 5);
    const authorized = await Promise.all(selected.map((row) => this.active(row)));
    if (!(await this.source(member, source, 'read'))) throw unavailable();
    const now = this.now();
    const records = selected.map((candidate, i) => {
      const row = this.byId(candidate.id)!;
      const active = authorized[i] && this.live(row);
      const week = active
        ? this.db
            .query<{ events: number; subjects: number }, [string, number, number]>(
              `SELECT count(*) events,count(DISTINCT number) subjects
        FROM board_factory_deliveries WHERE mapping=? AND number IS NOT NULL AND at BETWEEN ? AND ?`
            )
            .get(row.id, now - 7 * 86400000, now)!
        : { events: 0, subjects: 0 };
      const recent = active
        ? this.db
            .query<{ number: number }, [string]>(
              'SELECT number FROM board_factory_items WHERE mapping=? ORDER BY updated DESC,number DESC LIMIT 3'
            )
            .all(row.id)
            .map((x) => x.number)
        : [];
      return { row, active, week, recent };
    });
    return { records, more: rows.length > 5 };
  }
  async item(member: string, channel: string, repository: string, number: number, page = 1) {
    const source = await this.reader(member, channel);
    const repo = this.settings.factory?.repositories.find((r) => r.repository === factoryRepoName(repository));
    const mapping = repo && this.current(repo.repositoryId);
    if (
      !mapping ||
      mapping.channel !== channel ||
      !(await this.active(mapping)) ||
      !(await this.source(member, source, 'read')) ||
      !this.live(mapping)
    )
      throw unavailable();
    if (!Number.isSafeInteger(page) || page < 1 || page > 100000) throw Error('Enter a valid history page.');
    const item = this.db
      .query<FactoryItem, [string, number]>('SELECT * FROM board_factory_items WHERE mapping=? AND number=?')
      .get(mapping.id, number);
    if (!item) throw unavailable();
    const actions = this.db
      .query<
        { action: string; sender: number; sourceTime: number; head: string | null },
        [string, number, number]
      >(
        `SELECT a.action,a.sender,a.sourceTime,h.head
      FROM board_factory_deliveries d JOIN board_factory_actions a ON a.forum=d.forum AND a.repo=d.repo AND a.delivery=d.id
      LEFT JOIN board_factory_action_heads h ON h.forum=d.forum AND h.repo=d.repo AND h.delivery=d.id
      WHERE d.mapping=? AND d.number=? ORDER BY a.sourceTime DESC,d.rowid DESC LIMIT 9 OFFSET ?`
      )
      .all(mapping.id, number, (page - 1) * 8);
    return { repository: mapping.repository, item, actions: actions.slice(0, 8), more: actions.length > 8 };
  }
  private replay(repo: number, id: string, digest: string) {
    const seen = this.db
      .query<
        { digest: string },
        [string, number, string]
      >('SELECT digest FROM board_factory_delivery_ids WHERE forum=? AND repo=? AND id=?')
      .get(this.forum, repo, id);
    if (seen && seen.digest !== digest) throw new FactoryConflict('This delivery ID already has another payload.');
    const prior = this.db
      .query<
        { digest: string; mapping: string | null },
        [string, number, string]
      >('SELECT digest,mapping FROM board_factory_deliveries WHERE forum=? AND repo=? AND digest=?')
      .get(this.forum, repo, digest);
    // Remember alternate delivery IDs for a previously accepted body without counting another action.
    return {
      prior,
      remember: () =>
        this.db
          .query('INSERT OR IGNORE INTO board_factory_delivery_ids VALUES(?,?,?,?)')
          .run(this.forum, repo, id, digest)
    };
  }
  observeGrant(
    repo: FactoryRepo,
    scope: GrantScope,
    available: boolean,
    changed: number,
    id: string,
    digest: string
  ) {
    this.db
      .transaction(() => {
        this.write();
        const replay = this.replay(repo.repositoryId, id, digest);
        replay.remember();
        if (replay.prior) return;
        const keys = [this.forum, repo.repositoryId, this.providerKey(repo), scope] as const;
        const prior = this.db
          .query<
            { changed: number; available: number; epoch: number },
            [string, number, string, string]
          >('SELECT changed,available,epoch FROM board_factory_provider_grants WHERE forum=? AND repo=? AND registration=? AND scope=?')
          .get(...keys);
        // A restore can arrive before the withdrawal it followed. The newest provider state wins,
        // but learning of a permission gap still retires every earlier approval.
        const lastWithdrawal = this.db
          .query<
            { changed: number },
            [string, number, string, string]
          >('SELECT changed FROM board_factory_withdrawals WHERE forum=? AND repo=? AND registration=? AND scope=?')
          .get(...keys);
        const withdrawal = !available && (!lastWithdrawal || changed > lastWithdrawal.changed);
        if (withdrawal)
          this.db
            .query(
              `INSERT INTO board_factory_withdrawals VALUES(?,?,?,?,?) ON CONFLICT(forum,repo,registration,scope)
          DO UPDATE SET changed=excluded.changed`
            )
            .run(...keys, changed);
        const newer = !prior || changed > prior.changed || (changed === prior.changed && !available);
        if (newer || withdrawal) {
          this.db
            .query(
              `INSERT INTO board_factory_provider_grants VALUES(?,?,?,?,?,?,?) ON CONFLICT(forum,repo,registration,scope)
            DO UPDATE SET available=excluded.available,changed=excluded.changed,epoch=excluded.epoch`
            )
            .run(
              ...keys,
              newer ? Number(available) : prior!.available,
              newer ? changed : prior!.changed,
              (prior?.epoch ?? 0) + Number(withdrawal)
            );
        }
        this.db
          .query('INSERT INTO board_factory_deliveries VALUES(?,?,?,?,NULL,NULL,?)')
          .run(this.forum, repo.repositoryId, id, digest, this.now());
      })
      .immediate();
  }
  async receive(repo: FactoryRepo, event: FactoryEvent, id: string, digest: string) {
    const mapping = this.current(repo.repositoryId);
    if (!mapping || !(await this.active(mapping))) return 'inactive';
    return this.db
      .transaction(() => {
        this.write();
        if (factoryRegistration(repo) !== mapping.registration || !this.live(mapping)) return 'inactive';
        const replay = this.replay(repo.repositoryId, id, digest);
        if (replay.prior) {
          replay.remember();
          return replay.prior.mapping === mapping.id ? 'duplicate' : 'outside';
        }
        const item = event.item;
        if (item.created < (Math.floor(mapping.reviewedAt! / 1000) + 1) * 1000) return 'outside';
        const previousMapping = this.db
          .query(
            `SELECT 1 FROM board_factory_changes c JOIN board_factory_items i ON i.mapping=c.id
          WHERE c.forum=? AND c.repo=? AND c.id<>? AND i.kind=? AND i.externalId=? LIMIT 1`
          )
          .get(this.forum, mapping.repo, mapping.id, item.kind, item.externalId);
        if (previousMapping) return 'outside';
        replay.remember();
        const prior = this.db
          .query<FactoryItem, [string, number]>('SELECT * FROM board_factory_items WHERE mapping=? AND number=?')
          .get(mapping.id, item.number);
        if (
          prior &&
          (prior.externalId !== item.externalId || prior.kind !== item.kind || prior.created !== item.created)
        )
          throw new FactoryConflict('The GitHub work item identity changed.');
        const newer =
          !prior ||
          item.updated > prior.updated ||
          (item.updated === prior.updated &&
            (item.state === 'merged' || (prior.state === 'open' && item.state === 'closed')));
        if (newer && prior?.state !== 'merged') {
          this.db
            .query(
              `INSERT INTO board_factory_items VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(mapping,number) DO UPDATE SET
          title=excluded.title,state=excluded.state,head=excluded.head,updated=excluded.updated`
            )
            .run(
              mapping.id,
              item.number,
              item.externalId,
              item.kind,
              item.title,
              item.state,
              item.head,
              item.created,
              item.updated,
              item.author,
              item.authorId
            );
        }
        this.db
          .query('INSERT INTO board_factory_deliveries VALUES(?,?,?,?,?,?,?)')
          .run(this.forum, repo.repositoryId, id, digest, mapping.id, item.number, this.now());
        this.db
          .query('INSERT INTO board_factory_actions VALUES(?,?,?,?,?,?)')
          .run(this.forum, repo.repositoryId, id, event.action, event.sender, item.updated);
        if (item.head)
          this.db
            .query('INSERT INTO board_factory_action_heads VALUES(?,?,?,?)')
            .run(this.forum, repo.repositoryId, id, item.head);
        return 'accepted';
      })
      .immediate();
  }
}
