import type { Database } from 'bun:sqlite';
import type { BoardService } from './board-service.js';
import { triageDigest } from './factory-triage.js';
import { GitHubRejection, PublicationDenied, PublicationThrottled, type GitHubHTTP } from './github-app.js';
import { failedWorkflow, workflowAttempt } from './github-workflow-retry.js';
import type { PRFollowups } from './pr-followups.js';

export type CIRetry = {
  id: string;
  forum: string;
  member: string;
  channel: string;
  number: number;
  task: string;
  repo: number;
  repository: string;
  scope: string;
  generation: number;
  head: string;
  runId: number;
  workflow: number;
  path: string;
  reason: string;
  state: string;
  spent: number;
  detail: string;
  after: number;
};

export const workflowSelection = (token: string, head: string, run: number) =>
  triageDigest(token, head, run).slice(0, 24);

export class PRWorkflowRetries {
  private readonly running = new Map<string, Promise<void>>();
  private closed = false;
  constructor(
    private db: Database,
    private board: BoardService,
    private follows: PRFollowups,
    private io?: GitHubHTTP,
    private now = Date.now
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS board_pr_ci_retries(
      id TEXT PRIMARY KEY, forum TEXT NOT NULL, member TEXT NOT NULL, channel TEXT NOT NULL, number INTEGER NOT NULL,
      task TEXT NOT NULL, repo INTEGER NOT NULL, repository TEXT NOT NULL, scope TEXT NOT NULL, generation INTEGER NOT NULL,
      head TEXT NOT NULL, runId INTEGER NOT NULL, workflow INTEGER NOT NULL, path TEXT NOT NULL, reason TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'draft', spent INTEGER NOT NULL DEFAULT 0, detail TEXT NOT NULL DEFAULT '', after INTEGER NOT NULL DEFAULT 0);
      CREATE UNIQUE INDEX IF NOT EXISTS board_pr_ci_retry_once ON board_pr_ci_retries(repo,runId)
      WHERE spent=1 OR state IN ('armed','notifying');
      CREATE INDEX IF NOT EXISTS board_pr_ci_retry_watch ON board_pr_ci_retries(forum,task,generation,state);`);
  }
  private get(id: string) {
    return this.db
      .query<CIRetry, [string, string]>('SELECT * FROM board_pr_ci_retries WHERE forum=? AND id=?')
      .get(this.board.tasks.forum, id);
  }
  private async access(member: string, channel: string, number: number) {
    const p = await this.follows.panel(member, channel, number);
    if (
      this.closed ||
      !this.board.factory?.writable() ||
      p.owner !== member ||
      p.state !== 'watching' ||
      p.last?.state !== 'open'
    )
      throw new PublicationDenied('Start check-ins in the publishing task to manage a workflow retry.');
    return p;
  }
  private async current(r: CIRetry) {
    const p = await this.access(r.member, r.channel, r.number);
    if (p.generation !== r.generation || p.source.scope !== r.scope || p.last?.head !== r.head)
      throw new PublicationDenied('The PR commit, check-in permission or publishing task changed.');
    return p.source;
  }
  async receipt(member: string, channel: string, number: number, runId: number) {
    const p = await this.follows.panel(member, channel, number);
    const r = this.db
      .query<
        CIRetry,
        [string, string, string, string, number]
      >("SELECT * FROM board_pr_ci_retries WHERE forum=? AND scope=? AND channel=? AND member=? AND runId=? ORDER BY spent DESC,generation DESC,(state IN ('armed','notifying')) DESC,rowid DESC LIMIT 1")
      .get(this.board.tasks.forum, p.source.scope, channel, member, runId);
    if (!r) throw Error('No retry receipt yet. Supply the reason this failure is flaky or unrelated.');
    return r;
  }
  async propose(
    member: string,
    channel: string,
    number: number,
    runId: number,
    reason: string,
    request: string,
    selection?: string
  ) {
    reason = reason.trim();
    if (!Number.isSafeInteger(runId) || runId < 1 || !reason || reason.length > 300)
      throw Error('Provide an Actions run ID and the reason this failure is flaky or unrelated.');
    const p = await this.access(member, channel, number);
    const { target, route, scope } = p.source;
    const head = p.last!.head;
    if (selection !== undefined && selection !== workflowSelection(p.token, head, runId))
      throw new PublicationDenied('The displayed CI result changed. Open CI for the current head.');
    const existing = this.db
      .query<
        CIRetry,
        [number, number]
      >("SELECT * FROM board_pr_ci_retries WHERE repo=? AND runId=? AND (spent=1 OR state IN ('armed','notifying'))")
      .get(target.repositoryId, runId);
    if (existing) {
      if (
        existing.member !== member ||
        existing.scope !== scope ||
        existing.generation !== p.generation ||
        existing.channel !== channel
      )
        throw Error('This workflow run already has a retry decision.');
      return existing;
    }
    const guard = async () => {
      const next = await this.access(member, channel, number);
      if (next.token !== p.token || next.last?.head !== head)
        throw new PublicationDenied('The PR check-in changed.');
    };
    const { run } = await workflowAttempt(
      target,
      { number, pullId: route.pullId!, head },
      runId,
      false,
      guard,
      this.io
    );
    if (run.run_attempt !== 1 || (run.status === 'completed' && !failedWorkflow(run.conclusion)))
      throw Error('Select a first attempt that is still running, failed, or timed out.');
    const id = triageDigest(
      member,
      scope,
      request,
      p.generation,
      head,
      runId,
      run.workflow_id,
      run.path,
      reason
    ).slice(0, 40);
    this.db
      .query(
        `INSERT OR IGNORE INTO board_pr_ci_retries
      (id,forum,member,channel,number,task,repo,repository,scope,generation,head,runId,workflow,path,reason)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(
        id,
        this.board.tasks.forum,
        member,
        channel,
        number,
        route.task,
        target.repositoryId,
        target.repository,
        scope,
        p.generation,
        head,
        runId,
        run.workflow_id,
        run.path,
        reason
      );
    return this.get(id)!;
  }
  async decide(member: string, channel: string, id: string, action: 'confirm' | 'withdraw') {
    const r = this.get(id);
    if (!r || r.member !== member || r.channel !== channel)
      throw Error('This workflow retry is unavailable.');
    await this.current(r);
    if (action === 'withdraw') {
      this.db
        .query(
          "UPDATE board_pr_ci_retries SET state='withdrawn',detail='Retry withdrawn before submission.' WHERE id=? AND spent=0 AND state IN ('draft','armed')"
        )
        .run(id);
      return this.get(id)!;
    }
    if (r.state === 'draft') {
      const saved = this.db
        .query("UPDATE OR IGNORE board_pr_ci_retries SET state='armed' WHERE id=? AND state='draft'")
        .run(id);
      if (!saved.changes && this.get(id)?.state === 'draft')
        throw Error('This workflow run already has a retry decision.');
    }
    await this.tick(id);
    return this.get(id)!;
  }
  async observe(task: string, generation: number) {
    const rows = this.db
      .query<
        { id: string },
        [string, string, number]
      >("SELECT id FROM board_pr_ci_retries WHERE forum=? AND task=? AND generation=? AND state IN ('armed','submitted','notifying')")
      .all(this.board.tasks.forum, task, generation);
    for (const r of rows) await this.tick(r.id);
  }
  retire(task: string, generation: number) {
    this.db
      .query(
        `UPDATE board_pr_ci_retries SET state='stopped',detail=CASE WHEN spent=1
      THEN 'Check-ins ended after a submission was attempted. Inspect the run on GitHub.'
      ELSE 'Check-ins ended before a retry was submitted.' END
      WHERE forum=? AND task=? AND generation=? AND state IN ('armed','submitted','notifying','draft')`
      )
      .run(this.board.tasks.forum, task, generation);
  }
  private tick(id: string) {
    const prior = this.running.get(id);
    if (prior) return prior;
    const work = this.advance(id)
      .catch((error) => {
        if (this.closed) return;
        const r = this.get(id);
        if (!r || !['armed', 'submitted', 'notifying'].includes(r.state)) return;
        const detail = error instanceof Error ? error.message : 'Unable to check the workflow run.';
        if (error instanceof PublicationDenied) {
          this.db.query("UPDATE board_pr_ci_retries SET state='stopped',detail=? WHERE id=?").run(detail, id);
        } else if (r.state !== 'notifying') {
          this.db
            .query('UPDATE board_pr_ci_retries SET detail=?,after=? WHERE id=?')
            .run(detail, error instanceof PublicationThrottled ? error.retryAt : 0, id);
        }
      })
      .finally(() => this.running.delete(id));
    this.running.set(id, work);
    return work;
  }
  private async advance(id: string) {
    const r = this.get(id);
    if (!r || this.closed || r.after > this.now() || !['armed', 'submitted', 'notifying'].includes(r.state))
      return;
    const source = await this.current(r);
    const guard = async () => {
      await this.current(r);
      if (this.get(id)?.state !== r.state) throw Error('The workflow retry state changed.');
    };
    let outcome = r.detail;
    if (r.state !== 'notifying') {
      const { run, retry } = await workflowAttempt(
        source.target,
        { number: r.number, pullId: source.route.pullId!, head: r.head },
        r.runId,
        r.state === 'armed',
        guard,
        this.io
      );
      if (run.workflow_id !== r.workflow || run.path !== r.path)
        throw new PublicationDenied('The approved workflow changed.');
      if (run.run_attempt === 1 && r.spent) return;
      if (run.run_attempt === 1 && run.status === 'completed' && failedWorkflow(run.conclusion)) {
        let claimed = false;
        await retry(() => {
          claimed = !!this.db
            .query(
              `UPDATE board_pr_ci_retries SET state='submitted',spent=1,detail='Waiting for GitHub to show the next attempt.'
            WHERE id=? AND state='armed' AND spent=0`
            )
            .run(id).changes;
          return claimed;
        }).catch((error) => {
          // Only reset the intent after an explicit refusal of this POST.
          if (claimed && error instanceof PublicationThrottled)
            this.db
              .query(
                "UPDATE board_pr_ci_retries SET state='armed',spent=0,after=?,detail=? WHERE id=? AND state='submitted'"
              )
              .run(error.retryAt, error.message, id);
          else if (claimed && error instanceof GitHubRejection)
            this.db
              .query(
                "UPDATE board_pr_ci_retries SET state='stopped',spent=0,detail=? WHERE id=? AND state='submitted'"
              )
              .run(error.message, id);
          throw error;
        });
        return;
      }
      if (run.status !== 'completed') return;
      outcome =
        run.run_attempt === 1
          ? 'The first attempt finished with ' + run.conclusion + '. No retry was needed.'
          : 'GitHub attempt ' +
            run.run_attempt +
            ' finished with ' +
            run.conclusion +
            '.' +
            (failedWorkflow(run.conclusion) ? ' Investigate the repeated failure.' : '');
      if (
        !this.db
          .query("UPDATE board_pr_ci_retries SET state='notifying',detail=?,after=0 WHERE id=? AND state=?")
          .run(outcome, id, r.state).changes
      )
        return;
    }
    const text = [
      'Workflow retry · ' + r.path,
      outcome,
      'Reason · ' + r.reason,
      'Commit ' + r.head.slice(0, 12) + ' · https://github.com/' + r.repository + '/actions/runs/' + r.runId
    ].join('\n');
    await this.board.postLocal('discord:' + r.member, 'ci-retry-' + r.id, r.task, text, {
      audit: {
        member: r.member,
        recordAfter: source.route.boundary,
        checkIn: { scope: r.scope, generation: r.generation, number: r.number }
      },
      withAccess: async (work) => {
        await this.current(r);
        if (this.get(id)?.state !== 'notifying') throw Error('The workflow receipt was withdrawn.');
        return work();
      }
    });
    this.db.query("UPDATE board_pr_ci_retries SET state='finished' WHERE id=? AND state='notifying'").run(id);
  }
  async close() {
    this.closed = true;
    await Promise.allSettled(this.running.values());
  }
}
