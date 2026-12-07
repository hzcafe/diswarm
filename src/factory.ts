import { ownedPulls, publicationOrigins, rememberPullPublisher, type PublishedPull } from './factory-publications.js';
import { factoryOverview, factoryStatus, factoryViews, type FactoryView } from './factory-overview.js';
import { FactoryPosts } from './factory-posts.js';
import { FactoryDeployments, type DeploymentEvent } from './factory-deployments.js';
import { FactoryReplies } from './factory-replies.js';
import { PublicationDenied, type GitHubHTTP } from './github-app.js';
import { regressionCommand, type IssueWork } from './issue-implementation.js';
import { FactoryIssueReports, installIssueWork, triageDigest, issuePost, type IssueAction, type IssueReport, type IssueTriage } from './factory-triage.js';
import { pullRequestTarget, swarmLaunchVersion } from './config.js';
import type { PipelinePulls } from './pipeline-pulls.js';
import { currentWorkflowResults, installFactoryCI, recordWorkflow, type FactoryWorkflow } from './factory-ci.js';
import { feedbackPage, installFactoryFeedback, recordFeedback, type FactoryFeedback } from './factory-feedback.js';
import type { Database } from 'bun:sqlite';
import type { Task } from './board.js';
import type { BoardService } from './board-service.js';
import { sourceFenced } from './board-writer-park.js';
import type { Config } from './config.js';
import { factoryRegistration, factoryRepoName, type FactoryRepo } from './factory-config.js';

export type FactoryChange = {
  triageScope: string | null;
  itemPosts: number;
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
  headRef?: string;
  created: number;
  updated: number;
  author: string;
  authorId: number;
};
export type FactoryEvent = { action: string; sender: number; item: FactoryItem; before?: string; report?: IssueReport };
export type GrantScope = 'installation' | 'repository';
export class FactoryConflict extends Error {}
type Settings = Pick<Config, 'factory' | 'allowedUserIds' | 'boardOperatorUserIds' | 'swarm' | 'artifacts'>;
const unavailable = () => new Error('This Factory mapping is unavailable in this post.');
export class Factory {
  readonly posts: FactoryPosts;
  readonly replies: FactoryReplies;
  private deployments: FactoryDeployments;
  private reports: FactoryIssueReports;
  receiverOnline = false;
  constructor(
    private db: Database,
    private board: BoardService,
    private settings: Settings,
    private now = Date.now,
    replyHTTP?: GitHubHTTP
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
    if (!db.query("SELECT 1 FROM pragma_table_info('board_factory_changes') WHERE name='itemPosts'").get())
      db.exec('ALTER TABLE board_factory_changes ADD COLUMN itemPosts INTEGER NOT NULL DEFAULT 0');
    if (!db.query("SELECT 1 FROM pragma_table_info('board_factory_changes') WHERE name='triageScope'").get())
      db.exec('ALTER TABLE board_factory_changes ADD COLUMN triageScope TEXT');
    this.reports = new FactoryIssueReports(db);
    installIssueWork(db);
    rememberPullPublisher(db, this.forum, settings.swarm?.pullRequests?.botUserId);
    this.posts = new FactoryPosts(
      db,
      board,
      (id) => this.byId(id),
      (row) => this.live(row),
      (row) => this.active(row),
      () => this.writable(),
      now
    );
    installFactoryCI(db);
    installFactoryFeedback(db);
    this.deployments = new FactoryDeployments(db);
    this.replies = new FactoryReplies(db, this.forum, async (member, channel, repository, number) => {
      const {source, mapping, item, repo} = await this.selectItem(member,channel,repository,number,'write');
      if (!repo.replyApp) throw unavailable();
      return { ...source, mapping: mapping.id, item,
        app: { ...repo.replyApp, repository: repo.repository, repositoryId: repo.repositoryId, installationId: repo.installationId } };
    }, (member) => this.isOperator(member), () => this.writable(), replyHTTP);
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
  async deploymentPolicy(
    member: string,
    channel: string,
    input: { repository: string; enabled: boolean; request: string } | { id: string }
  ) {
    if (!this.isOperator(member)) throw unavailable();
    const proposal = 'id' in input ? this.deployments.policy(input.id) : null;
    const repo =
      'repository' in input &&
      this.settings.factory?.repositories.find((r) => r.repository === factoryRepoName(input.repository));
    const mapping = proposal ? this.byId(proposal.mapping) : repo ? this.current(repo.repositoryId) : null;
    if (
      !mapping ||
      mapping.channel !== channel ||
      (proposal && proposal.actor !== member) ||
      !(await this.active(mapping)) ||
      !(await this.source(member, mapping, 'write')) ||
      !this.live(mapping) ||
      !this.isOperator(member)
    )
      throw unavailable();
    this.write();
    const change =
      'repository' in input
        ? this.deployments.propose(mapping.id, member, input.enabled, input.request)
        : this.deployments.confirm(proposal!, this.now());
    return { change, repository: mapping.repository };
  }
  async propose(
    member: string,
    channel: string,
    request: string,
    repository: string,
    action: FactoryChange['action'],
    itemPosts = false,
    issueTriage = false
  ) {
    const name = factoryRepoName(repository);
    if (!name || !request) throw Error('Enter a GitHub repository as owner/name or its GitHub URL.');
    const task = this.board.inThread(channel);
    if (!task?.recordAfter || !this.member(member)) throw unavailable();
    const source = { channel, task: task.id, boundary: task.recordAfter };
    if (!(await this.source(member, source, 'write'))) throw unavailable();
    const target = this.settings.factory?.repositories.find((r) => r.repository === name);
    const checkout = target?.triageCheckout;
    if (issueTriage && (!itemPosts || !checkout || !this.settings.swarm || action !== 'onboard'))
      throw Error('Configure a pinned Factory triage checkout and swarm before enabling issue triage.');
    const triageScope = issueTriage ? JSON.stringify(checkout) : null;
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
            duplicate.repository !== name ||
            duplicate.itemPosts !== Number(itemPosts) || duplicate.triageScope !== triageScope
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
            `INSERT INTO board_factory_changes(id,forum,request,action,actor,repository,repo,installation,registration,channel,task,boundary,base,itemPosts,triageScope)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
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
            current?.revision ?? 0, Number(itemPosts), triageScope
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
            (row.action === 'onboard' && !this.sameGrant(row)) ||
            (row.triageScope && row.triageScope !== JSON.stringify(this.registered(row.repo)?.triageCheckout)))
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
  private async publications(member: string, mappings: FactoryChange[], number?: number, channel?: string) {
    const candidates = () =>
      publicationOrigins(
        this.db,
        this.forum,
        mappings.filter((m) => this.live(m)),
        this.settings.swarm?.pullRequests,
        number
      ).filter((r) => !channel || r.channel === channel);
    const permitted = new Set<string>();
    const checks = new Map<string, Promise<boolean>>();
    const read = (task: string, channel: string, boundary: string) => {
      const key = JSON.stringify([task, channel, boundary]);
      let existing = checks.get(key);
      if (!existing) {
        existing = this.source(member, { task, channel, boundary }, 'read');
        checks.set(key, existing);
      }
      return existing;
    };
    const root = (r: PublishedPull) => ({ task: r.runTask, channel: r.runChannel, boundary: r.runBoundary });
    for (const r of candidates()) {
      if ((await read(r.task, r.channel, r.boundary)) && (await read(r.runTask, r.runChannel, r.runBoundary)))
        permitted.add(JSON.stringify(r));
    }
    return () =>
      permitted.size && this.member(member)
        ? candidates().filter((r) => permitted.has(JSON.stringify(r)) && this.bound(r) && this.bound(root(r)))
        : [];
  }
  async followAccess(member: string, channel: string, number: number) {
    const target = this.settings.swarm?.pullRequests;
    const mapping = target && this.current(target.repositoryId);
    const unavailable = () => new PublicationDenied('PR check-ins are unavailable for this member and task.');
    if (!mapping?.reviewer || !target || !this.isOperator(member) || !this.live(mapping)) throw unavailable();
    const version = pullRequestTarget(target);
    const currentRoute = () => publicationOrigins(this.db,this.forum,[mapping],this.settings.swarm?.pullRequests,number,true)
      .find(r => r.channel === channel);
    const route = currentRoute();
    if (!route?.pullId) throw unavailable();
    const root = {task:route.runTask,channel:route.runChannel,boundary:route.runBoundary};
    const checks = [this.source(mapping.reviewer,mapping,'write'),this.source(member,mapping,'read'),
      this.source(member,route,'write'),this.source(member,route,'read')];
    if (route.channel !== root.channel) checks.push(this.source(member,root,'read'));
    const allowed = await Promise.all(checks);
    if (!allowed.every(Boolean) || !this.isOperator(member) || !this.live(mapping) || !this.bound(root) || !this.bound(route) ||
        !this.settings.swarm?.pullRequests || pullRequestTarget(this.settings.swarm.pullRequests) !== version ||
        JSON.stringify(currentRoute()) !== JSON.stringify(route)) throw unavailable();
    return { route, target, scope: triageDigest(this.forum, route, version) };
  }

  async overview(member: string, channel: string, view: FactoryView, page: number) {
    if (!factoryViews.includes(view) || !Number.isSafeInteger(page) || page < 1 || page > 100000)
      throw Error('Invalid Factory view or page.');
    const here = channel === this.forum ? undefined : await this.reader(member, channel);
    const permitted = async () =>
      this.member(member) &&
      (here
        ? await this.source(member, here, 'read')
        : await this.board.postAccess(member, this.forum, 'read'));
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
    const publications = await this.publications(member, visible);
    const links: { mapping: string; number: number; post: string; task: string }[] = [];
    if (view !== 'repositories' && visible.some((row) => row.itemPosts)) {
      const first = factoryOverview(
        this.db,
        visible.map((m) => m.id),
        publications(),
        this.now(),
        view,
        page
      );
      for (const row of first.rows) {
        const mapping = visible.find((m) => m.itemPosts && m.repository === row.repository);
        const dest = mapping && row.number && this.posts.destination(mapping.id, row.number);
        if (
          dest &&
          (await this.source(member, { channel: dest.post, task: dest.task, boundary: dest.post }, 'read'))
        )
          links.push(dest);
      }
    }
    // Checking a destination can cross a Discord round trip. Recheck the source audience
    // after that lookup before including even aggregate counts in the forum-wide view.
    const current: FactoryChange[] = [];
    for (const row of visible) {
      if ((await this.source(member, row, 'read')) && (await this.active(row))) current.push(row);
    }
    if (!(await permitted()) || !this.member(member)) throw unavailable();
    return this.db.transaction(() => {
      const mappings = current.filter((r) => this.live(r));
      const result = factoryOverview(
        this.db,
        mappings.map((r) => r.id),
        publications(),
        this.now(),
        view,
        page
      );
      for (const row of result.rows) {
        const destination = links.find(
          (d) =>
            d.number === row.number &&
            mappings.some((m) => m.id === d.mapping && m.repository === row.repository)
        );
        if (
          destination &&
          this.posts.destination(destination.mapping, destination.number)?.task === destination.task
        )
          row.channel = destination.post;
      }
      return result;
    })();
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
    const publications = await this.publications(
      member,
      selected.filter((_, i) => authorized[i]),
      undefined,
      channel
    );
    if (!(await this.source(member, source, 'read'))) throw unavailable();
    const now = this.now();
    const routes = publications().filter((r) => r.channel === channel);
    const records = selected.map((candidate, i) => {
      const row = this.byId(candidate.id)!;
      const active = authorized[i] && this.live(row);
      const { week, recent } = active
        ? factoryStatus(this.db, row.id, routes, now)
        : { week: { events: 0, subjects: 0 }, recent: [] };
      return { row, active, week, recent, posts: active && row.itemPosts ? this.posts.counts(row.id) : undefined };
    });
    return { records, more: rows.length > 5 };
  }
  async postItem(member: string, channel: string, mappingId: string, page: number, view: string) {
    const mapping = this.byId(mappingId);
    const subject = this.db
      .query<
        { number: number },
        [string, string]
      >('SELECT number FROM board_factory_posts WHERE mapping=? AND post=? AND task IS NOT NULL')
      .get(mappingId, channel);
    if (
      !mapping ||
      !this.live(mapping) ||
      !subject ||
      this.posts.destination(mappingId, subject.number)?.post !== channel
    )
      throw unavailable();
    const detail = await this.item(member, channel, mapping.repository, subject.number, page, view);
    if (!this.live(mapping) || this.posts.destination(mappingId, subject.number)?.post !== channel)
      throw unavailable();
    return detail;
  }
  private async selectItem(member:string, channel:string, repository:string, number:number, mode:'read'|'write') {
    const source = await this.reader(member, channel);
    const repo = this.settings.factory?.repositories.find(
      (r) => r.repository === factoryRepoName(repository)
    );
    const mapping = repo && this.current(repo.repositoryId);
    if (!repo || !mapping || !(await this.active(mapping)) || !(await this.source(member, mapping, 'read')))
      throw unavailable();
    const publications = await this.publications(member, [mapping], number, channel);
    if (
      !(await this.source(member, mapping, 'read')) ||
      !(await this.source(member, source, mode)) ||
      !this.live(mapping)
    )
      throw unavailable();
    const item = this.db
      .query<FactoryItem, [string, number]>('SELECT * FROM board_factory_items WHERE mapping=? AND number=?')
      .get(mapping.id, number);
    if (!item) throw unavailable();
    const own =
      item.kind === 'pull' &&
      this.db.query(`SELECT 1 FROM (${ownedPulls}) WHERE mapping=? AND number=?`).get(mapping.id, number);
    const publication = own
      ? publications().find(
          (r) =>
            r.number === number &&
            r.task === source.task &&
            r.channel === channel &&
            r.boundary === source.boundary
        )
      : undefined;
    if (own ? !publication : mapping.channel !== channel && this.posts.destination(mapping.id,number)?.post !== channel)
      throw unavailable();
    return {source, mapping, item, publication, repo};
  }
  issueAction(task: Task): IssueAction | undefined {
    const subject = issuePost(this.db, task);
    if (!subject) return;
    const mapping = this.byId(subject.mapping);
    const report = this.reports.current(subject.mapping, subject.number);
    if (!mapping || !report || !this.live(mapping) ||
        mapping.triageScope !== JSON.stringify(this.registered(mapping.repo)?.triageCheckout)) return 'inactive';
    if (task.state === 'completed') {
      return task.reviewedPatch && this.issueTarget(mapping) ? 'pull' : 'inactive';
    }
    if (task.review) return 'resume-review';
    return this.triagedKind(subject.mapping, subject.number, report.digest, report.updated, task.id) ? 'implement' : 'triage';
  }

  currentIssueControl(channel: string, taskId: string, epoch: number, action: string) {
    const task = this.board.inThread(channel);
    return task && task.id === taskId && task.state === (action === 'pull' ? 'completed' : 'ready') &&
      task.epoch === epoch && this.issueAction(task) === action;
  }

  private triagedKind(mapping: string, number: number, report: string, updated: number, task: string) {
    return this.db.query<{kind: 'bug' | 'feature'}, [string, number, string, number, string]>(
      'SELECT kind FROM board_factory_triaged_issues WHERE mapping=? AND number=? AND report=? AND updated=? AND task=? ORDER BY rowid DESC LIMIT 1'
    ).get(mapping, number, report, updated, task)?.kind;
  }

  triageSource(channel: string, ref: IssueTriage) {
    const mapping = this.byId(ref.mapping);
    if (!mapping?.triageScope || !this.live(mapping)) return;
    const checkout = this.registered(mapping.repo)?.triageCheckout;
    if (!checkout || JSON.stringify(checkout) !== mapping.triageScope ||
        this.posts.destination(mapping.id, ref.number)?.post !== channel) return;
    const report = this.reports.current(mapping.id, ref.number);
    if (!report || report.digest !== ref.report || report.updated !== ref.updated) return;
    const work = ref.work ? this.workDraft(ref.work) : null;
    if (ref.work && (!work || work.channel !== channel || work.mapping !== mapping.id ||
        work.number !== ref.number || work.report !== report.digest || work.updated !== report.updated ||
        !this.isOperator(work.member) || this.posts.destination(mapping.id, ref.number)?.task !== work.task)) return;
    return { report, checkout, work };
  }

  private workDraft(id: string) {
    return this.db.query<IssueWork, [string]>('SELECT * FROM board_factory_issue_work WHERE id=?').get(id);
  }

  recordTriage(ref: IssueTriage, task: string, worker: string, turn: string, kind: 'bug' | 'feature') {
    this.write();
    this.db.query('INSERT OR IGNORE INTO board_factory_triaged_issues VALUES(?,?,?,?,?,?,?,?)')
      .run(ref.mapping, ref.number, ref.report, ref.updated, task, worker, turn, kind);
  }

  async proposeIssueWork(member: string, channel: string, request: string, scope: string, check: string) {
    if (!this.isOperator(member)) throw Error('A Board operator must approve sharing the candidate patch in this forum.');
    const issue = await this.prepareTriage(member, channel);
    const task = this.board.inThread(channel);
    const command = regressionCommand(check);
    scope = scope.trim();
    if (!scope || scope.length > 500) throw Error('Describe the agreed change in up to 500 characters.');
    const { mapping, number, report, updated } = issue.ref;
    const kind = this.triagedKind(mapping, number, report, updated, issue.task);
    if (!kind) throw Error('Triage this version of the issue as a bug or feature first.');
    if (task?.state !== 'ready' || task.assignee) throw Error('The task owner must unblock the issue and leave it ready for a worker.');
    this.write();
    const id = triageDigest(member, request).slice(0, 40);
    this.db.query('INSERT OR IGNORE INTO board_factory_issue_work VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, request, member, channel, issue.task, issue.epoch, issue.version, mapping, number, report, updated, kind, scope, command);
    const draft = this.workDraft(id)!;
    if (draft.channel !== channel || draft.epoch !== issue.epoch || draft.scope !== scope ||
        draft.command !== command || draft.task !== issue.task || draft.version !== issue.version ||
        draft.mapping !== mapping || draft.report !== report || draft.updated !== updated) throw Error('The implementation preview changed.');
    return { draft, issue };
  }

  async confirmIssueWork(member: string, channel: string, id: string) {
    const draft = this.workDraft(id);
    if (!draft || draft.member !== member || draft.channel !== channel || !this.isOperator(member)) throw unavailable();
    const issue = await this.prepareTriage(member, channel);
    const ref = { ...issue.ref, work: id };
    if (draft.version !== issue.version || issue.task !== draft.task || !this.triageSource(channel, ref))
      throw Error('The implementation preview changed. Open it again.');
    return { draft, ref };
  }

  async prepareTriage(member: string, channel: string) {
    const swarm = this.settings.swarm;
    if (!swarm?.launcherUserIds.includes(member)) throw Error('Only a configured swarm launcher can start issue triage.');
    const subject = this.db.query<{ mapping: string; number: number }, [string]>(
      'SELECT mapping,number FROM board_factory_posts WHERE post=? AND task IS NOT NULL'
    ).get(channel);
    const mapping = subject && this.byId(subject.mapping);
    if (!subject || !mapping?.triageScope) throw Error('Open an imported issue in a mapping with issue triage enabled.');
    await this.selectItem(member, channel, mapping.repository, subject.number, 'write');
    const report = this.reports.current(mapping.id, subject.number);
    if (!report) throw Error('An open issue with an unambiguous signed description is required for triage.');
    const ref = { mapping: mapping.id, number: subject.number, report: report.digest, updated: report.updated };
    const source = this.triageSource(channel, ref), task = this.board.inThread(channel);
    if (!source || !task || task.needs.length || task.review) throw unavailable();
    const version = swarmLaunchVersion(swarm);
    const token = triageDigest(member, channel, task.id, task.epoch, version, mapping.triageScope, ref);
    return { ref, token, epoch: task.epoch, task: task.id, version, title: report.title,
      revision: source.checkout.revision, repository: mapping.repository };
  }

  async triageAccess(member: string, channel: string, ref: IssueTriage) {
    const mapping = this.byId(ref.mapping);
    if (!mapping || !(await this.active(mapping)) || !(await this.source(member, mapping, 'read')) ||
        !(await this.board.postAccess(member, channel, 'write'))) return false;
    const source = this.triageSource(channel, ref);
    return !!source && (!source.work || source.work.member === member);
  }

  private issueTarget(mapping: FactoryChange) {
    const target = this.settings.swarm?.pullRequests;
    return target && target.repositoryId === mapping.repo && target.installationId === mapping.installation &&
      target.repository.toLowerCase() === mapping.repository ? target : undefined;
  }

  async reviewedIssue(member: string, channel: string) {
    const available = () => this.writable() && this.settings.artifacts?.enabled !== false &&
      this.isOperator(member) && this.settings.swarm?.launcherUserIds.includes(member);
    const task = this.board.inThread(channel);
    const subject = task && issuePost(this.db, task);
    const mapping = subject && this.byId(subject.mapping);
    if (!available() || !mapping || !subject) throw unavailable();
    const {item} = await this.selectItem(member, channel, mapping.repository, subject.number, 'write');
    const current = this.board.inThread(channel);
    const candidate = current?.reviewedPatch;
    const target = this.issueTarget(mapping);
    if (!available() || !target || current?.id !== task?.id || current?.state !== 'completed' ||
        !current.recordAfter || !candidate || !current.result || !current.holder?.startsWith('swarm:') ||
        !this.live(mapping) || item.kind !== 'issue') throw Error('A reviewed issue and matching GitHub publication target are required.');
    const worker = current.holder.slice(6);
    const receipt = this.db.query<{triage: string; turn: string}, (string | number)[]>(
      `SELECT json_extract(w.spec,'$.triage') triage,w.turn FROM board_workers w
       JOIN board_workers i ON i.task=w.task AND i.forum=w.forum AND i.channel=w.channel AND i.stage='ended'
         AND json_extract(i.spec,'$.triage.work')=json_extract(w.spec,'$.triage.work')
       JOIN board_worker_reviews v ON v.implementer=i.id AND v.hash=?
       WHERE w.forum=? AND w.id=? AND w.task=? AND w.channel=? AND w.epoch=? AND w.stage='ended'
         AND w.turn IS NOT NULL AND i.thread<>w.thread AND json_extract(v.candidate,'$.entry')=?
         AND json_extract(v.candidate,'$.revision')=? AND json_extract(w.spec,'$.candidate.hash')=v.hash
         AND json_extract(w.spec,'$.candidate.entry')=json_extract(v.candidate,'$.entry')
         AND json_extract(w.spec,'$.candidate.revision')=json_extract(v.candidate,'$.revision')`
    ).get(candidate.hash, this.forum, worker, current.id, channel, current.epoch, candidate.entry, candidate.revision);
    const ref: IssueTriage | undefined = receipt && JSON.parse(receipt.triage);
    const source = ref && this.triageSource(channel, ref);
    if (!receipt || !ref || ref.mapping !== mapping.id || ref.number !== item.number || !source?.work ||
        source.checkout.revision !== candidate.revision || (candidate.base && candidate.base !== candidate.revision))
      throw Error('The independent review or original issue has changed.');
    const review = { task: current.id, worker, repository: source.checkout.repository, candidate };
    const issue = { channel, boundary: current.recordAfter, mapping: mapping.id, number: item.number,
      externalId: item.externalId, work: source.work.id, scope: source.work.scope, command: source.work.command,
      title: source.report.title, body: source.report.body };
    const verdict = { turn: receipt.turn, status: 'completed' as const, summary: current.result };
    const version = pullRequestTarget(target);
    const scopeKey = triageDigest(this.forum, review, issue, verdict, version, ref);
    return { issue, review, verdict, version, repository: target.repository, base: target.baseBranch,
      scopeKey, token: triageDigest(member, scopeKey) };
  }

  async publishIssue(member: string, channel: string, token: string, pulls: PipelinePulls, active: () => void) {
    const checked = async () => {
      active();
      const p = await this.reviewedIssue(member, channel).catch(error => {
        active();
        throw new PublicationDenied(error instanceof Error ? error.message : 'Issue publication access changed.');
      });
      active();
      if (p.token !== token) throw new PublicationDenied('The issue publication preview changed. Open it again.');
      return p;
    };
    const preview = await checked();
    const guard = async () => { await checked(); };
    const {review, issue, verdict} = preview;
    const run = 'issue-' + review.task;
    const alreadySent = pulls.target(run)?.version === preview.version &&
      pulls.confirmed(run, review.task, review.worker, review.candidate);
    const link = alreadySent ? pulls.status(preview.repository, run, review.task).pull :
      await pulls.publishIssue(review, preview.version, issue, verdict, guard);
    if (!link) throw Error('The draft pull request has no confirmed receipt.');
    await this.board.postLocal('discord:' + member, 'issue-pull-' + review.task, review.task,
      'Published reviewed issue #' + issue.number + ' as a draft pull request · ' + link + '\nPatch SHA-256 `' + review.candidate.hash + '`.',
      { audit: {member, recordAfter: issue.boundary}, withAccess: async work => { await guard(); return work(); } });
    return link;
  }

  async item(
    member: string,
    channel: string,
    repository: string,
    number: number,
    page = 1,
    view = 'activity'
  ) {
    if (!Number.isSafeInteger(page) || page < 1 || page > 100000) throw Error('Enter a valid history page.');
    const {mapping, item, publication} = await this.selectItem(member,channel,repository,number,'read');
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
    const workflows = item.head
      ? currentWorkflowResults(this.db, mapping.id, { ...item, head: item.head }, page)
      : [];
    const feedback = item.head && view === 'feedback' ? feedbackPage(this.db, mapping.id, number, page) : [];
    const deploymentAccess = item.kind==='pull' && !!this.deployments.current(mapping.id)?.enabled;
    const deployments = deploymentAccess && view==='deployments' ? this.deployments.page(mapping.id,number,page) : [];
    return {
      publication,
      deploymentAccess, deployments:deployments.slice(0,3),moreDeployments:deployments.length>3,
      feedback: feedback.slice(0, 2),
      moreFeedback: feedback.length > 2,
      repository: mapping.repository,
      item,
      actions: actions.slice(0, 8),
      more: actions.length > 8,
      workflows: workflows.slice(0, 4),
      moreWorkflows: workflows.length > 4
    };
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
  private saveSubject(mapping: FactoryChange, item: FactoryItem, event?: FactoryEvent) {
    const previousMapping = this.db
      .query(
        `SELECT 1 FROM board_factory_changes c JOIN board_factory_items i ON i.mapping=c.id
          WHERE c.forum=? AND c.repo=? AND c.id<>? AND i.kind=? AND i.externalId=? LIMIT 1`
      )
      .get(this.forum, mapping.repo, mapping.id, item.kind, item.externalId);
    if (previousMapping) return false;
    const prior = this.db
      .query<FactoryItem, [string, number]>('SELECT * FROM board_factory_items WHERE mapping=? AND number=?')
      .get(mapping.id, item.number);
    if (
      prior &&
      (prior.externalId !== item.externalId || prior.kind !== item.kind || prior.created !== item.created)
    )
      throw new FactoryConflict('The GitHub work item identity changed.');
    if (item.headRef && item.head)
      this.db.query('INSERT OR IGNORE INTO board_factory_pull_refs VALUES(?,?,?,?,?)')
        .run(mapping.id,item.number,item.externalId,item.head,item.headRef);
    if (prior && !event) return true;
    const newer =
      !prior ||
      item.updated > prior.updated ||
      (item.updated === prior.updated &&
        (item.state === 'merged' ||
          (prior.state === 'open' && item.state === 'closed') ||
          (event?.before === prior.head && item.state === prior.state)));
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
    if (!prior) this.posts.enqueue(mapping, item);
    return true;
  }
  async receive(
    repo: FactoryRepo,
    event: FactoryEvent | FactoryWorkflow | FactoryFeedback | DeploymentEvent,
    id: string,
    digest: string
  ) {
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
        const created = 'item' in event ? event.item.created : 'created' in event ? event.created : event.opened;
        if (created < (Math.floor(mapping.reviewedAt! / 1000) + 1) * 1000) return 'outside';
        if (!('item' in event)) {
          if('deploymentId' in event) {
            const policy=this.deployments.current(mapping.id);
            if(!policy?.enabled || event.reported<(Math.floor(policy.reviewed!/1000)+1)*1000 ||
              this.deployments.retired(policy.id,event,this.forum,repo.repositoryId)) return 'outside';
            if(!this.deployments.record(policy.id,id,event)) throw new FactoryConflict('The GitHub deployment identity changed.');
          }
          if ('kind' in event && this.replies.echo(mapping.id,event)) {
            replay.remember();
            this.db.query('INSERT INTO board_factory_deliveries VALUES(?,?,?,?,NULL,NULL,?)')
              .run(this.forum, repo.repositoryId, id, digest, this.now());
            return 'accepted';
          }
          if (
            mapping.itemPosts &&
            'subject' in event &&
            event.subject &&
            !this.saveSubject(mapping, event.subject)
          )
            return 'outside';
          replay.remember();
          this.db
            .query('INSERT INTO board_factory_deliveries VALUES(?,?,?,?,?,NULL,?)')
            .run(this.forum, repo.repositoryId, id, digest, mapping.id, this.now());
          if ('workflowId' in event) recordWorkflow(this.db, mapping.id, id, event);
          if ('kind' in event) recordFeedback(this.db, mapping.id, id, event);
          return 'accepted';
        }
        const item = event.item;
        if (!this.saveSubject(mapping, item, event)) return 'outside';
        if (event.report && mapping.triageScope && mapping.triageScope === JSON.stringify(repo.triageCheckout))
          this.reports.record(mapping.id, item, event.report);
        replay.remember();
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
