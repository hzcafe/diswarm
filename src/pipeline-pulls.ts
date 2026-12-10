import { addColumns } from './sqlite-columns.js';
import { sha256Hex } from './digest.js';
import type { Database } from 'bun:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ReviewCandidate } from './board.js';
import type { BoardService } from './board-service.js';
import { pullRequestTarget, type PullRequestConfig } from './config.js';
import {
  PipelineGitHub,
  PublicationDenied,
  UnconfirmedPublication,
  commitReviewedPatch,
  publicationRefs,
  publishOnce,
  type ForgeTransport,
  type PublicationNamespace,
  type PublicationGuard
} from './github-pipeline.js';
import { prepareWorkerCheckout } from './swarm-provider.js';
import { rememberPullPublisher } from './factory-publications.js';

type Target = { version: string; repository: string; base: string; namespace: PublicationNamespace };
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
type Publication = { issue?: undefined; verdict?: Verdict } | { issue: IssueOrigin; verdict: Verdict };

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
      addColumns(db, 'board_pull_targets', { namespace: "TEXT NOT NULL DEFAULT 'discordex'" });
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
    // The publisher is the reviewer named in the parent row, or a later worker once that reviewer has
    // ended: the replacement after a blocked review.
    const pair = this.db.query(`WITH parents AS (
      SELECT v.implementer,v.reviewer,coalesce(json_extract(v.candidate,'$.base'),$revision) base
      FROM board_worker_reviews v JOIN board_run_workers l ON l.worker=v.implementer JOIN board_workers w ON w.id=l.worker
      WHERE l.run=$run AND w.task=$task AND v.hash=$hash AND json_extract(v.candidate,'$.entry')=$entry
        AND json_extract(v.candidate,'$.revision')=$revision LIMIT 2)
      SELECT 1 FROM parents p JOIN board_run_workers l ON l.worker=$worker AND l.run=$run
      JOIN board_workers w ON w.id=l.worker AND w.task=$task
      WHERE (SELECT count(*) FROM parents)=1 AND p.implementer<>w.id AND p.base=$base AND p.reviewer IS NOT NULL
        AND (p.reviewer=w.id OR NOT EXISTS (SELECT 1 FROM board_workers WHERE id=p.reviewer AND stage<>'ended'))
        AND json_extract(w.spec,'$.candidate.entry')=$entry AND json_extract(w.spec,'$.candidate.hash')=$hash
        AND json_extract(w.spec,'$.candidate.revision')=$revision AND coalesce(json_extract(w.spec,'$.candidate.base'),$revision)=$base`)
      .get({ $run: r.run, $task: r.task, $worker: r.worker, $entry: c.entry, $hash: c.hash, $revision: c.revision, $base: c.base ?? c.revision });
    if (!pair)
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
    refs: ReturnType<typeof publicationRefs>,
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
    if (!saved?.opening) {
      const temp = await mkdtemp(join(tmpdir(), 'discordex-publish-')),
        cwd = join(temp, 'repo');
      try {
        const deps = (r.prerequisites ?? []).map((dep) => ({
          ...dep,
          read: () => this.board.readEvidence(dep.task, dep.entry, dep.hash)
        }));
        const bytes = await this.board.readEvidence(r.task, candidate.entry, candidate.hash);
        if (sha256Hex(bytes) !== candidate.hash) throw new PublicationDenied('The saved candidate digest changed.');
        let head: string;
        try {
          const prepared = await prepareWorkerCheckout(
            { id: r.worker, cwd, repository: r.repository, revision: candidate.revision },
            undefined,
            undefined,
            deps
          );
          if (prepared !== base) throw new Error();
          head = await commitReviewedPatch(cwd, base, bytes, marker, refs.namespace);
        } catch {
          throw new PublicationDenied('Could not reproduce the accepted candidate tree on its reviewed base.');
        }
        if (!saved) {
          this.db
            .query('INSERT OR IGNORE INTO board_pull_receipts(run,task,entry,hash,head) VALUES(?,?,?,?,?)')
            .run(r.run, r.task, candidate.entry, candidate.hash, head);
          saved = receipt();
        }
        if (saved?.head !== head)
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
    const hash = sha256Hex(body);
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
      comment = await publishOnce(attempt.changes, 'Waiting for GitHub to confirm the original verdict comment.',
        () => github.comment(number, body),
        () => this.db.query('UPDATE board_pull_receipts SET verdict=NULL,reviewer=NULL,status=NULL WHERE run=? AND task=? AND comment IS NULL AND verdict=?')
          .run(r.run, r.task, hash));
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
    return this.publishReviewed(r, target, authorizeSource, { verdict });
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
    return this.publishReviewed({ ...review, run }, target, authorize, { issue, verdict });
  }

  private async publishReviewed(r: Review, target: Target, authorizeSource: PublicationGuard, { issue, verdict }: Publication) {
    const c = this.config(target.version), candidate = r.candidate;
    await authorizeSource();
    const github = await PipelineGitHub.connect(c, this.transport, !!issue);
    const guard = async () => {
      await github.checkGrant();
      if (issue) await github.requireIssue(issue);
      await authorizeSource();
      this.config(target.version);
    };
    const branches = publicationRefs(target.namespace, r.run, r.task, c.baseBranch, candidate);
    const { base, baseRef, branch, marker } = branches;
    const saved = await this.publishBranches(r, github, branches, guard);
    const { head } = saved;
    const description = [marker, 'Candidate commit `' + head + '`.'];
    let title = 'Diswarm task ' + r.task, issueLink: string | undefined;
    if (issue) {
      title = ('#' + issue.number + ' · ' + issue.title).slice(0, 240);
      issueLink = 'Refs ' + target.repository + '#' + issue.number;
      description.push(issueLink, 'Approved scope\n\n    ' + issue.scope.replace(/\r\n?|\n/g, '\n    '), 'Verified with `' + issue.command + '`.');
    }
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
      pull = await publishOnce(attempt.changes, 'Waiting for GitHub to confirm the original draft pull request.',
        () => github.open(title, description.join('\n\n'), branch, baseRef),
        () => this.db.query('UPDATE board_pull_receipts SET opening=0 WHERE run=? AND task=? AND number IS NULL')
          .run(r.run, r.task));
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
