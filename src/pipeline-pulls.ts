import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ReviewCandidate } from './board.js';
import type { BoardService } from './board-service.js';
import { pullRequestTarget, type PullRequestConfig } from './config.js';
import {
  PipelineGitHub,
  PublicationDenied,
  PublicationThrottled,
  UnconfirmedPublication,
  publicationGit,
  type ForgeTransport,
  type PublicationGuard
} from './github-pipeline.js';
import { prepareWorkerCheckout } from './swarm-provider.js';
import { rememberPullPublisher } from './factory-publications.js';

type Target = { version: string; repository: string; base: string; namespace: 'discordex' | 'diswarm' };
type Receipt = {
  head: string;
  opening: number;
  number: number | null;
  reviewer: string | null;
  verdict: string | null;
  comment: number | null;
};
type Review = {
  run: string;
  task: string;
  worker: string;
  repository: string;
  candidate: ReviewCandidate;
  prerequisites?: readonly (ReviewCandidate & { task: string })[];
};
type Verdict = { turn: string; status: 'completed' | 'failed'; summary: string };
type IssueOrigin = {
  channel: string; boundary: string; mapping: string; number: number; externalId: number;
  work: string; scope: string; command: string; title: string; body: string;
};
const digest = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');

export class PipelinePulls {
  constructor(
    private db: Database,
    private board: BoardService,
    private configured: () => PullRequestConfig | undefined,
    private transport?: ForgeTransport
  ) {
    db.transaction(() => {
      rememberPullPublisher(db,board.tasks.forum,this.configured()?.botUserId);
      db.exec(`CREATE TABLE IF NOT EXISTS board_pull_targets(run TEXT PRIMARY KEY,version TEXT NOT NULL,repository TEXT NOT NULL,base TEXT NOT NULL,namespace TEXT NOT NULL DEFAULT 'discordex');
      CREATE TABLE IF NOT EXISTS board_pull_receipts(run TEXT NOT NULL,task TEXT NOT NULL,entry INTEGER NOT NULL,hash TEXT NOT NULL,head TEXT NOT NULL,
      opening INTEGER NOT NULL DEFAULT 0,number INTEGER,reviewer TEXT,verdict TEXT,status TEXT,comment INTEGER,PRIMARY KEY(run,task),UNIQUE(run,number));`);
      const columns = db.query<{ name: string }, []>('PRAGMA table_info(board_pull_targets)').all();
      if (!columns.some(column => column.name === 'namespace')) {
        db.exec("ALTER TABLE board_pull_targets ADD COLUMN namespace TEXT NOT NULL DEFAULT 'discordex'");
      }
    }).immediate();
  }

  target(run: string) {
    return this.db
      .query<Target, [string]>('SELECT version,repository,base,namespace FROM board_pull_targets WHERE run=?')
      .get(run);
  }

  current(run: string) {
    const target = this.target(run),
      config = this.configured();
    return !target || (!!config && target.version === pullRequestTarget(config));
  }

  private config(version: string) {
    const c = this.configured();
    if (!c || pullRequestTarget(c) !== version)
      throw new PublicationDenied('The selected GitHub publication target changed.');
    return c;
  }

  async preflight(version: string, revision: string) {
    const c = this.config(version);
    const github = await PipelineGitHub.connect(c, this.transport);
    await github.requireRef(c.baseBranch, revision);
  }

  register(run: string, version: string) {
    const c = this.config(version);
    rememberPullPublisher(this.db,this.board.tasks.forum,c.botUserId);
    this.db.query("INSERT INTO board_pull_targets(run,version,repository,base,namespace) VALUES(?,?,?,?,'diswarm')").run(run, version, c.repository, c.baseBranch);
  }

  status(repository: string, run: string, task: string) {
    const row = this.db
      .query<Receipt, string[]>('SELECT * FROM board_pull_receipts WHERE run=? AND task=?')
      .get(run, task);
    const pull = row?.number ? 'https://github.com/' + repository + '/pull/' + row.number : undefined;
    let pendingPublication: string | undefined;
    if (row?.verdict && !row.comment) pendingPublication = 'GitHub verdict comment awaiting confirmation';
    else if (row?.opening && !row.number) pendingPublication = 'GitHub pull request awaiting confirmation';
    return { pull, pendingPublication };
  }

  confirmed(run: string, task: string, reviewer: string, c: ReviewCandidate) {
    return !!this.db
      .query(
        `SELECT 1 FROM board_pull_receipts WHERE run=? AND task=? AND reviewer=? AND entry=? AND hash=? AND status='completed' AND comment IS NOT NULL`
      )
      .get(run, task, reviewer, c.entry, c.hash);
  }

  private assertSource(r: Review, target: Target) {
    const c = r.candidate;
    const parents = this.db
      .query<{ implementer: string; reviewer: string | null; candidate: string }, (string | number)[]>(
        `SELECT v.implementer,v.reviewer,v.candidate FROM board_worker_reviews v
      JOIN board_run_workers l ON l.worker=v.implementer JOIN board_workers w ON w.id=l.worker
      WHERE l.run=? AND w.task=? AND v.hash=? AND json_extract(v.candidate,'$.entry')=? AND json_extract(v.candidate,'$.revision')=?`
      )
      .all(r.run, r.task, c.hash, c.entry, c.revision);
    const parent = parents[0];
    // A replacement after a blocked review must belong to the same run and hold the same accepted candidate.
    const worker = this.db
      .query(
        `SELECT 1 FROM board_workers w JOIN board_run_workers l ON w.id=l.worker
      WHERE l.run=? AND w.task=? AND w.id=? AND json_extract(w.spec,'$.candidate.entry')=? AND json_extract(w.spec,'$.candidate.hash')=?
        AND json_extract(w.spec,'$.candidate.revision')=? AND coalesce(json_extract(w.spec,'$.candidate.base'),json_extract(w.spec,'$.candidate.revision'))=?`
      )
      .get(r.run, r.task, r.worker, c.entry, c.hash, c.revision, c.base ?? c.revision);
    if (
      parents.length !== 1 ||
      !parent ||
      !worker ||
      parent.implementer === r.worker ||
      parent.reviewer === null ||
      (JSON.parse(parent.candidate).base ?? c.revision) !== (c.base ?? c.revision) ||
      (parent.reviewer !== r.worker &&
        this.db.query("SELECT 1 FROM board_workers WHERE id=? AND stage<>'ended'").get(parent.reviewer))
    )
      throw new PublicationDenied('The accepted patch and independent reviewer do not belong to this run.');
    for (const dep of r.prerequisites ?? []) {
      if (
        !this.db
          .query(
            `SELECT 1 FROM board_pull_receipts p JOIN board_pull_targets t USING(run) JOIN board_runs r ON r.id=p.run
        WHERE r.forum=? AND t.version=? AND p.task=? AND p.entry=? AND p.hash=? AND p.status='completed' AND p.comment IS NOT NULL`
          )
          .get(this.board.tasks.forum, target.version, dep.task, dep.entry, dep.hash)
      )
        throw new PublicationDenied('An inherited patch has no confirmed review on this GitHub target.');
    }
  }

  private async publishBranches(
    r: Review,
    github: PipelineGitHub,
    refs: { source: string; base: string; baseRef: string; branch: string; marker: string; namespace: Target['namespace'] },
    guard: PublicationGuard
  ) {
    const { source, base, baseRef, branch, marker } = refs,
      candidate = r.candidate;
    const receipt = () =>
      this.db
        .query<Receipt, (string | number)[]>(
          `SELECT head,opening,number,reviewer,verdict,comment FROM board_pull_receipts
      WHERE run=? AND task=? AND entry=? AND hash=?`
        )
        .get(r.run, r.task, candidate.entry, candidate.hash);

    let saved = receipt();
    if (!saved || !saved.opening) {
      const temp = await mkdtemp(join(tmpdir(), 'discordex-publish-')),
        cwd = join(temp, 'repo');
      try {
        const deps = (r.prerequisites ?? []).map((dep) => ({
          ...dep,
          read: () => this.board.readEvidence(dep.task, dep.entry, dep.hash)
        }));
        const bytes = await this.board.readEvidence(r.task, candidate.entry, candidate.hash);
        if (digest(bytes) !== candidate.hash) throw new PublicationDenied('The saved candidate digest changed.');
        let head: string;
        try {
          const prepared = await prepareWorkerCheckout(
            { id: r.worker, cwd, repository: r.repository, revision: candidate.revision },
            undefined,
            undefined,
            deps
          );
          if (prepared !== base) throw new Error();
          const patch = join(cwd, '.git', 'candidate.patch');
          await writeFile(patch, bytes, { mode: 0o600, flag: 'wx' });
          await publicationGit(cwd, ['apply', '--cached', '--binary', '--whitespace=nowarn', '--', patch]);
          const tree = await publicationGit(cwd, ['write-tree']);
          head = await publicationGit(cwd, [
            '-c',
            'user.name=' + (refs.namespace === 'diswarm' ? 'Diswarm' : 'Discordex'),
            '-c',
            'user.email=board@localhost',
            'commit-tree',
            tree,
            '-p',
            base,
            '-m',
            marker
          ]);
        } catch {
          throw new PublicationDenied('Could not reproduce the accepted candidate tree on its reviewed base.');
        }
        if (!saved) {
          this.db
            .query('INSERT OR IGNORE INTO board_pull_receipts(run,task,entry,hash,head) VALUES(?,?,?,?,?)')
            .run(r.run, r.task, candidate.entry, candidate.hash, head);
          saved = receipt();
        }
        if (!saved || saved.head !== head)
          throw new PublicationDenied('The original publication has a different candidate or commit.');
        const branchGuard = async () => {
          await github.requireRef(source, candidate.revision);
          await guard();
        };
        await branchGuard();
        if (baseRef !== source) await github.ensureRef(cwd, baseRef, base, branchGuard);
        await github.ensureRef(cwd, branch, head, branchGuard);
      } finally {
        await rm(temp, { recursive: true, force: true });
      }
    }
    return saved;
  }

  private async publishVerdict(
    r: Review,
    verdict: Verdict,
    namespace: Target['namespace'],
    saved: Receipt,
    github: PipelineGitHub,
    number: number,
    guard: PublicationGuard,
    verifyDestination: PublicationGuard,
    readBack = false
  ) {
    const head = saved.head;
    const stamp = '<!-- ' + namespace + ' verdict ' + r.run + ' ' + r.task + ' ' + r.worker + ' ' + verdict.turn + ' -->';
    const body = [
      stamp,
      '',
      (namespace === 'discordex' ? '**Independent Codex review · ' : '**Independent review · ') + verdict.status + '**',
      '',
      'Task `' + r.task + '` · reviewer `' + r.worker + '`',
      'Reviewed commit `' + head + '` · patch SHA-256 `' + r.candidate.hash + '`',
      '',
      '    ' + verdict.summary.replace(/\r\n?/g, '\n').replaceAll('\n', '\n    ')
    ].join('\n');
    const hash = digest(body);
    let comment = await github.findComment(number, stamp, body, guard);
    if (saved.verdict && (saved.reviewer !== r.worker || saved.verdict !== hash))
      throw new PublicationDenied('Another verdict is already recorded for this candidate.');
    if (saved.comment && comment !== saved.comment)
      throw new PublicationDenied('The confirmed GitHub review comment changed.');
    if (!comment) {
      await verifyDestination();
      const attempt = this.db
        .query(
          'UPDATE board_pull_receipts SET reviewer=?,verdict=?,status=? WHERE run=? AND task=? AND verdict IS NULL'
        )
        .run(r.worker, hash, verdict.status, r.run, r.task);
      if (!attempt.changes)
        throw new UnconfirmedPublication('Waiting for GitHub to confirm the original verdict comment.');
      try {
        comment = await github.comment(number, body);
      } catch (error) {
        if (error instanceof PublicationThrottled)
          this.db
            .query(
              'UPDATE board_pull_receipts SET verdict=NULL,reviewer=NULL,status=NULL WHERE run=? AND task=? AND comment IS NULL AND verdict=?'
            )
            .run(r.run, r.task, hash);
        throw error;
      }
      if (readBack) {
        const actual = await github.findComment(number, stamp, body, guard);
        if (actual === undefined) throw new UnconfirmedPublication('Waiting for the published review to appear on GitHub.');
        if (actual !== comment) throw new PublicationDenied('GitHub returned a different review comment on read-back.');
      }
    }
    await verifyDestination();
    if (
      !this.db
        .query('UPDATE board_pull_receipts SET comment=? WHERE run=? AND task=? AND reviewer=? AND verdict=?')
        .run(comment, r.run, r.task, r.worker, hash).changes
    )
      throw new PublicationDenied('The GitHub comment has no matching local reviewer receipt.');
  }

  async publish(r: Review, authorize: PublicationGuard, verdict?: Verdict) {
    const target = this.target(r.run);
    if (!target) return;
    const authorizeSource = async () => {
      await authorize();
      this.config(target.version);
      this.assertSource(r, target);
    };
    return this.publishReviewed(r, target, authorizeSource, verdict);
  }

  async publishIssue(review: Omit<Review, 'run' | 'prerequisites'>, version: string, issue: IssueOrigin,
    verdict: Verdict, authorize: PublicationGuard) {
    const run = 'issue-' + review.task;
    await authorize();
    const target = this.db.transaction(() => {
      const c = this.config(version);
      let target = this.target(run);
      if (!target) {
        this.register(run, version);
        this.db.query('INSERT INTO board_issue_pull_origins VALUES(?,?,?,?,?,?,?,?,?)')
          .run(run, this.board.tasks.forum, review.task, issue.channel, issue.boundary, issue.mapping, issue.number, issue.externalId, issue.work);
        target = this.target(run)!;
      }
      if (target.version !== version || target.repository !== c.repository ||
          !this.db.query('SELECT 1 FROM board_issue_pull_origins WHERE run=? AND forum=? AND task=? AND channel=? AND boundary=? AND mapping=? AND issue=? AND externalId=? AND work=?')
            .get(run, this.board.tasks.forum, review.task, issue.channel, issue.boundary, issue.mapping, issue.number, issue.externalId, issue.work))
        throw new PublicationDenied('The approved issue publication has a different origin or destination.');
      return target;
    }).immediate();
    return this.publishReviewed({ ...review, run }, target, authorize, verdict, issue);
  }

  private async publishReviewed(r: Review, target: Target, authorizeSource: PublicationGuard, verdict?: Verdict, issue?: IssueOrigin) {
    const c = this.config(target.version), candidate = r.candidate;
    await authorizeSource();
    const github = await PipelineGitHub.connect(c, this.transport, !!issue);
    const guard = async () => {
      await github.checkGrant();
      if (issue) await github.requireIssue(issue);
      await authorizeSource();
      this.config(target.version);
    };
    const base = candidate.base ?? candidate.revision;
    const prefix = target.namespace + '/' + r.run + '/' + r.task;
    const baseRef = base === candidate.revision ? c.baseBranch : prefix + '/base',
      branch = prefix + '/work';
    const marker =
      '<!-- ' + target.namespace + ' run ' +
      r.run +
      ' task ' +
      r.task +
      ' entry ' +
      candidate.entry +
      ' sha256 ' +
      candidate.hash +
      ' -->';
    const saved = await this.publishBranches(r, github, { source: c.baseBranch, base, baseRef, branch, marker, namespace: target.namespace }, guard);
    const { head } = saved;
    const issueLink = issue && 'Refs ' + target.repository + '#' + issue.number;
    const description = [marker, 'Candidate commit `' + head + '`.'];
    if (issue) description.push(issueLink!, 'Approved scope\n\n    ' + issue.scope.replace(/\r\n?|\n/g, '\n    '),
      'Verified with `' + issue.command + '`.');
    const refs = async () => {
      await github.requireRef(c.baseBranch, candidate.revision);
      if (baseRef !== c.baseBranch) await github.requireRef(baseRef, base);
      await github.requireRef(branch, head);
    };
    await refs();
    let pull = saved.number ? await github.pull(saved.number) : await github.findPull(branch, baseRef);
    if (pull && !saved.opening)
      throw new PublicationDenied('An existing pull request has no matching creation attempt by this run.');
    if (!pull) {
      await guard();
      const attempt = this.db
        .query('UPDATE board_pull_receipts SET opening=1 WHERE run=? AND task=? AND opening=0 AND number IS NULL')
        .run(r.run, r.task);
      if (!attempt.changes)
        throw new UnconfirmedPublication('Waiting for GitHub to confirm the original draft pull request.');
      try {
        pull = await github.open(
          issue ? ('#' + issue.number + ' · ' + issue.title).slice(0, 240) : 'Diswarm task ' + r.task,
          description.join('\n\n'),
          branch,
          baseRef
        );
      } catch (error) {
        if (error instanceof PublicationThrottled)
          this.db
            .query('UPDATE board_pull_receipts SET opening=0 WHERE run=? AND task=? AND number IS NULL')
            .run(r.run, r.task);
        throw error;
      }
    }
    const verify = (p: typeof pull) => {
      github.verifyPull(p, branch, head, baseRef, base, marker);
      if (issueLink && !p.body?.split('\n').includes(issueLink))
        throw new PublicationDenied('The draft pull request lost its reference to the original issue.');
      if (saved.number && p.number !== saved.number)
        throw new PublicationDenied('The pull request number changed.');
      const known = this.db
        .query<
          { pullId: number },
          string[]
        >('SELECT pullId FROM board_pull_github_subjects WHERE run=? AND task=?')
        .get(r.run, r.task);
      if (known && known.pullId !== p.id)
        throw new PublicationDenied('The published pull request identity changed.');
    };
    await guard();
    this.db
      .transaction(() => {
        verify(pull);
        const result = this.db
          .query(
            'UPDATE board_pull_receipts SET number=? WHERE run=? AND task=? AND (number IS NULL OR number=?)'
          )
          .run(pull.number, r.run, r.task, pull.number);
        if (!result.changes) throw new PublicationDenied('The stored pull request receipt changed.');
        this.db
          .query('INSERT OR IGNORE INTO board_pull_github_subjects VALUES(?,?,?,?,?,?)')
          .run(r.run, r.task, pull.id, this.board.tasks.forum, c.repositoryId, pull.number);
      })
      .immediate();
    if (verdict) {
      const verifyDestination = async () => {
        await refs();
        verify(await github.pull(pull.number));
        await guard();
      };
      await this.publishVerdict(
        r,
        verdict,
        target.namespace,
        saved,
        github,
        pull.number,
        guard,
        verifyDestination,
        !!issue
      );
    }
    return 'https://github.com/' + target.repository + '/pull/' + pull.number;
  }
}
