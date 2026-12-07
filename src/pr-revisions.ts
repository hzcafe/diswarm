import type { Database } from 'bun:sqlite';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import type { BoardService } from './board-service.js';
import { swarmLaunchVersion, type Config } from './config.js';
import { triageDigest } from './factory-triage.js';
import { PublicationDenied, PublicationThrottled } from './github-app.js';
import { PipelineGitHub, type ForgeTransport } from './github-pipeline.js';
import { inspectPull, type PRObservation } from './github-pr-check.js';
import { regressionCommand } from './issue-implementation.js';
import { InvalidPipelinePlan, type PipelineForum } from './pipeline-planner.js';
import type { PRFollowups } from './pr-followups.js';
import { openRevisionSource, revisionCommit, type RevisionOrigin } from './pr-revision-git.js';

export type RevisionRequest = {
  id: string;
  forum: string;
  member: string;
  channel: string;
  number: number;
  run: string;
  originTask: string;
  scope: string;
  generation: number;
  head: string;
  fingerprint: string;
  version: string;
  change: string;
  command: string;
  feedback: string;
  excerpts: string;
  mustReproduce: number;
  state: string;
  attempted: number;
  post: string | null;
  task: string | null;
  detail: string;
  due: number;
  nextHead: string | null;
  commenting: number;
  comment: number | null;
};
type Launch = (r: RevisionRequest, epoch: number, reviewing?: boolean) => Promise<void> | void;

function feedbackText(observation: PRObservation) {
  return [...observation.failed, ...observation.changes]
    .slice(0, 6)
    .map((e) => e.label + ' · ' + e.link)
    .join('\n');
}

export class PRRevisions {
  private timer?: ReturnType<typeof setTimeout>;
  private running?: Promise<void>;
  private closed = false;
  constructor(
    private db: Database,
    private board: BoardService,
    private config: Config,
    private follows: PRFollowups,
    private launch: Launch,
    private posts?: PipelineForum,
    private io?: ForgeTransport
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS board_pr_revisions (
      id TEXT PRIMARY KEY, forum TEXT NOT NULL, member TEXT NOT NULL, channel TEXT NOT NULL, number INTEGER NOT NULL,
      run TEXT NOT NULL, originTask TEXT NOT NULL, scope TEXT NOT NULL, generation INTEGER NOT NULL, head TEXT NOT NULL,
      fingerprint TEXT NOT NULL, version TEXT NOT NULL, change TEXT NOT NULL, command TEXT NOT NULL, feedback TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'draft', attempted INTEGER NOT NULL DEFAULT 0, post TEXT, task TEXT, detail TEXT NOT NULL DEFAULT '', due INTEGER NOT NULL DEFAULT 0, nextHead TEXT, commenting INTEGER NOT NULL DEFAULT 0, comment INTEGER);
      CREATE UNIQUE INDEX IF NOT EXISTS board_pr_revision_post ON board_pr_revisions(forum,post);
      CREATE UNIQUE INDEX IF NOT EXISTS board_pr_revision_task ON board_pr_revisions(forum,task);
      CREATE UNIQUE INDEX IF NOT EXISTS board_pr_revision_head ON board_pr_revisions(forum,run,originTask,head)
      WHERE state NOT IN ('draft','denied','failed','stopped');`);
    const columns = new Set(
      db
        .query<{ name: string }, []>('PRAGMA table_info(board_pr_revisions)')
        .all()
        .map((c) => c.name)
    );
    if (!columns.has('mustReproduce'))
      db.exec('ALTER TABLE board_pr_revisions ADD COLUMN mustReproduce INTEGER NOT NULL DEFAULT 1');
    if (!columns.has('excerpts'))
      db.exec("ALTER TABLE board_pr_revisions ADD COLUMN excerpts TEXT NOT NULL DEFAULT ''");
    this.follows.onObservation = (run, task) => {
      const due = this.db
        .query("UPDATE board_pr_revisions SET due=0 WHERE run=? AND originTask=? AND state='waiting'")
        .run(run, task);
      if (due.changes) this.schedule();
    };
    this.schedule();
  }
  get(id: string) {
    return this.db
      .query<RevisionRequest, [string, string]>('SELECT * FROM board_pr_revisions WHERE forum=? AND id=?')
      .get(this.board.tasks.forum, id);
  }
  forPost(post: string) {
    return this.db
      .query<RevisionRequest, [string, string]>('SELECT * FROM board_pr_revisions WHERE forum=? AND post=?')
      .get(this.board.tasks.forum, post);
  }
  checkout(r: RevisionRequest) {
    return { repository: join(this.config.stateDir, 'board', 'pr-checkouts', r.id), revision: r.head };
  }
  private launcher(member: string) {
    const setup = this.config.swarm;
    if (
      !setup ||
      !setup.launcherUserIds.includes(member) ||
      !this.config.allowedUserIds.includes(member) ||
      this.config.artifacts?.enabled === false
    )
      throw new PublicationDenied('PR revisions require a configured launcher and patch sharing.');
    return setup;
  }
  async propose(member: string, channel: string, number: number, change: string, check: string) {
    const version = swarmLaunchVersion(this.launcher(member));
    const p = await this.follows.panel(member, channel, number),
      last = p.last;
    const command = regressionCommand(check);
    change = change.trim();
    if (!this.posts || !change || change.length > 500 || p.state !== 'watching' || last?.state !== 'open')
      throw Error('Start check-ins and inspect the open PR before preparing a revision.');
    const feedback = feedbackText(last);
    const fingerprint = feedback ? last.fingerprint : '';
    const retired = this.db
      .query<
        { id: string },
        [string, string, string, string, string, string, string]
      >("SELECT id FROM board_pr_revisions WHERE forum=? AND scope=? AND member=? AND head=? AND version=? AND change=? AND command=? AND state IN ('stopped','failed','denied') ORDER BY rowid DESC LIMIT 1")
      .get(this.board.tasks.forum, p.source.scope, member, last.head, version, change, command);
    const id = triageDigest(
      member,
      p.source.scope,
      p.generation,
      last.head,
      fingerprint,
      version,
      change,
      command,
      ...(retired ? [retired.id] : [])
    );
    this.db
      .query(
        `INSERT OR IGNORE INTO board_pr_revisions(id,forum,member,channel,number,run,originTask,scope,generation,head,fingerprint,version,change,command,feedback,mustReproduce)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(
        id,
        this.board.tasks.forum,
        member,
        channel,
        number,
        p.source.route.run,
        p.source.route.task,
        p.source.scope,
        p.generation,
        last.head,
        fingerprint,
        version,
        change,
        command,
        feedback,
        Number(!!last.failed.length)
      );
    return this.get(id)!;
  }
  private async access(r: RevisionRequest) {
    if (this.closed || !this.board.factory?.writable())
      throw Error('The revision supervisor is stopped or its writer is parked.');
    const p = await this.follows.panel(r.member, r.channel, r.number);
    if (
      swarmLaunchVersion(this.launcher(r.member)) !== r.version ||
      p.source.scope !== r.scope ||
      p.generation !== r.generation ||
      p.state !== 'watching' ||
      p.last?.state !== 'open' ||
      (p.last.head !== r.head && p.last.head !== r.nextHead) ||
      (r.fingerprint && !r.nextHead && !(p.last.failed.length || p.last.changes.length))
    )
      throw new PublicationDenied('The approved PR feedback, check-ins or launcher settings changed.');
    return p;
  }
  async workerAccess(r: RevisionRequest) {
    try {
      await this.access(r);
      return r.state === 'launching' || r.state === 'running';
    } catch (error) {
      if (error instanceof PublicationDenied) return false;
      throw error;
    }
  }
  async confirm(member: string, channel: string, id: string) {
    const r = this.get(id);
    if (!r || r.member !== member || r.channel !== channel)
      throw new PublicationDenied('This revision proposal is unavailable.');
    await this.access(r);
    if (r.state === 'draft') {
      const other = this.db
        .query(
          "SELECT 1 FROM board_pr_revisions WHERE forum=? AND run=? AND originTask=? AND head=? AND state NOT IN ('draft','denied','failed','stopped') AND id<>?"
        )
        .get(r.forum, r.run, r.originTask, r.head, id);
      if (other) throw Error('Another approved revision already covers this PR commit.');
      this.db
        .query(
          "UPDATE board_pr_revisions SET state=CASE WHEN fingerprint='' THEN 'waiting' ELSE 'preparing' END WHERE id=? AND state='draft'"
        )
        .run(id);
    }
    this.schedule();
    return this.get(id)!;
  }
  async latest(member: string, channel: string, number: number) {
    const p = await this.follows.panel(member, channel, number);
    return this.db
      .query<
        RevisionRequest,
        [string, string, string, string]
      >("SELECT * FROM board_pr_revisions WHERE forum=? AND originTask=? AND member=? AND scope=? AND state<>'draft' ORDER BY rowid DESC LIMIT 1")
      .get(this.board.tasks.forum, p.source.route.task, member, p.source.scope);
  }
  async stop(member: string, channel: string, id: string) {
    const r = this.get(id);
    if (!r || r.member !== member || r.channel !== channel || !this.board.factory?.writable())
      throw new PublicationDenied('The revision is unavailable.');
    const current = await this.latest(member, channel, r.number);
    if (current?.id !== id) throw new PublicationDenied('The revision control changed.');
    this.db
      .query(
        "UPDATE board_pr_revisions SET state='stopped',detail='Further work stopped.' WHERE id=? AND state IN ('waiting','preparing','posting','launching','running','publishing')"
      )
      .run(id);
    this.schedule();
    return this.get(id)!;
  }
  private origin(r: RevisionRequest, pullId: number): RevisionOrigin {
    const receipt = this.db
      .query<
        {
          namespace: string;
          baseBranch: string;
          entry: number;
          hash: string;
          revision: string;
          base: string | null;
        },
        [string, string, string]
      >(
        `SELECT t.namespace,t.base baseBranch,p.entry,p.hash,json_extract(v.candidate,'$.revision') revision,json_extract(v.candidate,'$.base') base
       FROM board_pull_targets t JOIN board_pull_receipts p ON p.run=t.run JOIN board_workers w ON w.task=p.task AND w.forum=?3
       JOIN board_worker_reviews v ON v.implementer=w.id AND v.hash=p.hash AND json_extract(v.candidate,'$.entry')=p.entry
       WHERE t.run=?1 AND p.task=?2`
      )
      .get(r.run, r.originTask, r.forum);
    if (!receipt?.revision)
      throw new PublicationDenied('The original reviewed publication receipt is unavailable.');
    const prefix = receipt.namespace + '/' + r.run + '/' + r.originTask;
    return {
      number: r.number,
      pullId,
      head: r.head,
      branch: prefix + '/work',
      base: receipt.base && receipt.base !== receipt.revision ? prefix + '/base' : receipt.baseBranch,
      marker:
        '<!-- ' +
        receipt.namespace +
        ' run ' +
        r.run +
        ' task ' +
        r.originTask +
        ' entry ' +
        receipt.entry +
        ' sha256 ' +
        receipt.hash +
        ' -->'
    };
  }
  async restoreCheckout(id: string) {
    const r = this.get(id);
    if (!r) throw new PublicationDenied('The revision receipt is unavailable.');
    const directory = this.checkout(r).repository;
    const exists = await lstat(directory).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== 'ENOENT') throw e;
    });
    if (exists?.isDirectory()) return;
    const p = await this.access(r);
    const source = this.origin(r, p.source.route.pullId!);
    const fetch = await openRevisionSource(
      p.source.target,
      source,
      async () => {
        await this.access(r);
      },
      this.io,
      r.nextHead ?? undefined
    );
    await fetch(directory);
  }
  private originNote(
    r: RevisionRequest,
    boundary: string,
    key: string,
    text: string,
    authorize: () => Promise<void>
  ) {
    return this.board.postLocal('discord:' + r.member, 'revision-' + key + '-' + r.id, r.originTask, text, {
      audit: {
        member: r.member,
        recordAfter: boundary,
        checkIn: { number: r.number, generation: r.generation, scope: r.scope }
      },
      withAccess: async (work) => {
        await authorize();
        return work();
      }
    });
  }
  private async advance(r: RevisionRequest) {
    if (
      r.state === 'running' &&
      this.db.query("SELECT 1 FROM board_workers WHERE forum=? AND task=? AND stage<>'ended'").get(r.forum, r.task)
    ) {
      this.db.query('UPDATE board_pr_revisions SET due=? WHERE id=?').run(Date.now() + 3000, r.id);
      return;
    }
    const p = await this.access(r);
    if (r.state === 'waiting') {
      const feedback = feedbackText(p.last!);
      if (feedback) {
        this.db
          .query(
            "UPDATE board_pr_revisions SET state='preparing',fingerprint=?,feedback=?,mustReproduce=?,due=0 WHERE id=? AND state='waiting'"
          )
          .run(p.last!.fingerprint, feedback, Number(!!p.last!.failed.length), r.id);
      } else {
        this.db
          .query("UPDATE board_pr_revisions SET due=? WHERE id=? AND state='waiting'")
          .run(Date.now() + 300000, r.id);
      }
      return;
    }
    const authorize = async () => {
      await this.access(r);
    };
    if (!this.posts || !p.source.route.pullId)
      throw new PublicationDenied('The PR publishing task is unavailable.');
    const origin = this.origin(r, p.source.route.pullId);
    if (r.state === 'preparing') {
      let excerpts = '';
      const current = await inspectPull(p.source.target, r.number, origin.pullId, authorize, this.io, (parts) => {
        excerpts = parts.join('\n');
      });
      if (current.fingerprint !== r.fingerprint)
        throw new PublicationDenied('PR feedback changed. Refresh check-ins and prepare the revision again.');
      const fetch = await openRevisionSource(p.source.target, origin, authorize, this.io);
      await fetch(this.checkout(r).repository);
      await authorize();
      this.db
        .query(
          "UPDATE board_pr_revisions SET state='posting',detail='',excerpts=? WHERE id=? AND state='preparing'"
        )
        .run(excerpts, r.id);
    } else if (r.state === 'posting') {
      const title = 'Revise ' + p.source.target.repository + '#' + r.number;
      const post =
        r.post ??
        (await this.posts.publish(
          { title, marker: 'PR revision ' + r.id, origin: r.channel, launcher: r.member },
          () =>
            !!this.db
              .query("UPDATE board_pr_revisions SET attempted=1 WHERE id=? AND attempted=0 AND state='posting'")
              .run(r.id).changes,
          authorize
        ));
      if (!/^[1-9]\d{0,19}$/.test(post) || post === r.channel)
        throw new PublicationDenied('Invalid revision post receipt.');
      this.db
        .query('UPDATE board_pr_revisions SET post=? WHERE id=? AND (post IS NULL OR post=?)')
        .run(post, r.id, post);
      const checkPost = async () => {
        if (!(await this.board.postAccess(r.member, post, 'write')))
          throw new PublicationDenied('The revision post is unavailable.');
        await authorize();
      };
      const text = [
        title,
        'Original work <#' + r.channel + '> · commit ' + r.head,
        'Approved change · ' + r.change,
        'Local check · ' + r.command,
        r.feedback
      ].join('\n\n');
      const child = await this.board.createTask(
        'discord:' + r.member,
        post,
        { action: 'create', text, needs: [], channel: post, recordAfter: post },
        false,
        checkPost
      );
      if (
        child.channel !== post ||
        child.recordAfter !== post ||
        child.text !== text ||
        child.owner !== 'discord:' + r.member ||
        child.needs.length
      )
        throw new PublicationDenied('The adopted revision task changed.');
      await checkPost();
      this.db
        .query("UPDATE board_pr_revisions SET state='launching',task=?,detail='' WHERE id=? AND state='posting'")
        .run(child.id, r.id);
    } else if (r.state === 'launching') {
      const child = await this.board.readTask(r.task!);
      if (
        !(await this.board.postAccess(r.member, r.post!, 'write')) ||
        child.channel !== r.post ||
        child.recordAfter !== r.post
      )
        throw new PublicationDenied('The revision task is unavailable.');
      await this.originNote(
        r,
        p.source.route.boundary,
        'task',
        'PR revision at ' + r.head + ' · paired work in <#' + r.post + '>.',
        authorize
      );
      await authorize();
      await this.launch(r, 0);
      this.db
        .query("UPDATE board_pr_revisions SET state='running',detail='' WHERE id=? AND state='launching'")
        .run(r.id);
    } else if (r.state === 'publishing') {
      await this.publish(r, origin);
    } else {
      const child = await this.board.readTask(r.task!);
      if (
        !(await this.board.postAccess(r.member, r.post!, 'read')) ||
        child.channel !== r.post ||
        child.recordAfter !== r.post
      )
        throw new PublicationDenied('The independent review post is unavailable.');
      if (child.state === 'completed' && child.reviewedPatch?.revision === r.head) {
        await this.originNote(
          r,
          p.source.route.boundary,
          'review',
          'Independently reviewed PR revision · ' +
            child.reviewedPatch.hash +
            ' · base ' +
            r.head +
            ' · <#' +
            r.post +
            '>.',
          authorize
        );
        this.db
          .query("UPDATE board_pr_revisions SET state='publishing',detail='' WHERE id=? AND state='running'")
          .run(r.id);
      } else if (child.state === 'failed' || child.state === 'completed')
        throw new PublicationDenied('The paired revision ended without an accepted patch.');
      else {
        if (child.state === 'ready') {
          await authorize();
          await this.launch(r, child.epoch, Boolean(child.review));
        }
        this.db
          .query("UPDATE board_pr_revisions SET due=?,detail=? WHERE id=? AND state='running'")
          .run(
            Date.now() + 5000,
            child.state === 'blocked' ? 'Waiting for an answer and Unblock in the revision task.' : '',
            r.id
          );
      }
    }
  }
  private async publish(r: RevisionRequest, origin: RevisionOrigin) {
    const source = await this.access(r),
      target = source.source.target;
    const task = await this.board.readTask(r.task!),
      candidate = task.reviewedPatch;
    if (
      task.channel !== r.post ||
      task.recordAfter !== r.post ||
      task.state !== 'completed' ||
      !candidate ||
      candidate.revision !== r.head ||
      (candidate.base ?? candidate.revision) !== r.head
    )
      throw new PublicationDenied('The accepted patch or revision post changed.');
    const pair =
      task.holder?.startsWith('swarm:') &&
      this.db
        .query<{ reviewer: string; turn: string }, (string | number)[]>(
          `SELECT w.id reviewer,w.turn FROM board_workers w JOIN board_workers i ON i.task=w.task AND i.forum=w.forum
       JOIN board_worker_reviews v ON v.implementer=i.id AND v.hash=? AND json_extract(v.candidate,'$.entry')=?
       WHERE w.id=? AND w.task=? AND w.forum=? AND w.channel=? AND w.epoch=? AND w.stage='ended'
       AND i.stage='ended' AND i.thread<>w.thread AND w.turn IS NOT NULL
       AND json_extract(w.spec,'$.revisionWork')=? AND json_extract(i.spec,'$.revisionWork')=?
       AND json_extract(w.spec,'$.candidate.entry')=json_extract(v.candidate,'$.entry')
       AND json_extract(w.spec,'$.candidate.hash')=v.hash AND json_extract(w.spec,'$.candidate.revision')=?
       AND json_extract(v.candidate,'$.revision')=?`
        )
        .get(
          candidate.hash,
          candidate.entry,
          task.holder.slice(6),
          task.id,
          r.forum,
          r.post!,
          task.epoch,
          r.id,
          r.id,
          r.head,
          r.head
        );
    if (!pair) throw new PublicationDenied('The accepted revision lacks its independent worker receipts.');
    const authorize = async () => {
      if (!(await this.board.postAccess(r.member, r.post!, 'read')))
        throw new PublicationDenied('The repair post is unavailable.');
      const live = this.get(r.id);
      if (live?.state !== 'publishing')
        throw new PublicationDenied('The revision publication is no longer active.');
      await this.access(live);
    };
    const bytes = await this.board.readEvidence(task.id, candidate.entry, candidate.hash);
    if (Bun.SHA256.hash(bytes, 'hex') !== candidate.hash)
      throw new PublicationDenied('The reviewed patch bytes changed.');
    await this.restoreCheckout(r.id);
    const github = await PipelineGitHub.connect(target, this.io);
    const marker = '<!-- diswarm revision ' + r.id + ' patch ' + candidate.hash + ' -->';
    await revisionCommit(this.checkout(r).repository, r.head, bytes, marker, async (cwd, head) => {
      if (r.nextHead && r.nextHead !== head)
        throw new PublicationDenied('Rebuilding the accepted patch gave a different commit.');
      const guard = async () => {
        await authorize();
        await github.checkGrant();
        const pr = await github.pull(r.number);
        if (
          pr.id !== origin.pullId ||
          pr.number !== r.number ||
          pr.state !== 'open' ||
          pr.user?.id !== target.botUserId ||
          pr.head.repo?.id !== target.repositoryId ||
          pr.base.repo?.id !== target.repositoryId ||
          pr.head.repo.full_name.toLowerCase() !== target.repository.toLowerCase() ||
          pr.base.repo.full_name.toLowerCase() !== target.repository.toLowerCase() ||
          pr.base.ref !== origin.base ||
          pr.head.ref !== origin.branch ||
          !pr.body?.split('\n').includes(origin.marker) ||
          (pr.head.sha !== r.head && pr.head.sha !== head)
        )
          throw new PublicationDenied('The PR, its origin or reviewed head changed.');
        return pr.head.sha;
      };
      const before = await guard();
      if (before !== r.head && r.nextHead !== head)
        throw new PublicationDenied('The PR advanced before the approved update was recorded.');
      if (before === r.head) {
        const observation = await inspectPull(target, r.number, origin.pullId, authorize, this.io);
        if (observation.fingerprint !== r.fingerprint)
          throw new PublicationDenied('The feedback changed before the reviewed fix could be published.');
      }
      this.db.query("UPDATE board_pr_revisions SET nextHead=? WHERE id=? AND state='publishing'").run(head, r.id);
      await github.updateReviewedHead(cwd, origin.branch, r.head, head, async () => {
        await guard();
      });
      const check = async () => {
        if ((await guard()) !== head) throw new PublicationDenied('The new reviewed commit is unavailable.');
      };
      await check();
      const body = [
        marker,
        'Independent revision review for commit `' + head + '`.',
        'Patch SHA-256 `' + candidate.hash + '`.',
        'Check: `' + r.command + '`.'
      ].join('\n\n');
      let comment = await github.findComment(r.number, marker, body, check);
      if (!comment) {
        await check();
        if (
          !this.db.query('UPDATE board_pr_revisions SET commenting=1 WHERE id=? AND commenting=0').run(r.id)
            .changes
        )
          throw Error('Waiting for GitHub to confirm the original revision comment.');
        try {
          comment = await github.comment(r.number, body);
        } catch (error) {
          if (error instanceof PublicationThrottled)
            this.db.query('UPDATE board_pr_revisions SET commenting=0 WHERE id=?').run(r.id);
          throw error;
        }
      }
      await check();
      const url = 'https://github.com/' + target.repository + '/pull/' + r.number + '#issuecomment-' + comment;
      await this.originNote(
        r,
        source.source.route.boundary,
        'published',
        'Published independently reviewed revision ' + head + ' · ' + url,
        check
      );
      this.db
        .query(
          "UPDATE board_pr_revisions SET state='published',comment=?,detail='' WHERE id=? AND state='publishing'"
        )
        .run(comment, r.id);
    });
  }
  private schedule() {
    clearTimeout(this.timer);
    if (this.closed || this.running) return;
    const row = this.db
      .query<
        RevisionRequest,
        [string]
      >("SELECT * FROM board_pr_revisions WHERE forum=? AND state IN ('waiting','preparing','posting','launching','running','publishing') ORDER BY due,rowid LIMIT 1")
      .get(this.board.tasks.forum);
    if (!row) return;
    this.timer = setTimeout(
      () => {
        this.running = this.advance(row)
          .catch((error) => {
            if (this.closed) return;
            const denied = error instanceof PublicationDenied || error instanceof InvalidPipelinePlan;
            this.db
              .query('UPDATE board_pr_revisions SET state=?,detail=?,due=? WHERE id=? AND state=?')
              .run(
                denied ? 'denied' : row.state,
                error instanceof Error ? error.message : 'Revision needs another attempt.',
                error instanceof PublicationThrottled ? error.retryAt : Date.now() + 30000,
                row.id,
                row.state
              );
          })
          .finally(() => {
            this.running = undefined;
            this.schedule();
          });
      },
      Math.min(2147483647, Math.max(0, row.due - Date.now()))
    );
  }
  async close() {
    this.closed = true;
    this.follows.onObservation = undefined;
    clearTimeout(this.timer);
    await this.running;
  }
}
