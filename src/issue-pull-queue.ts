import { DueQueue } from './due-queue.js';
import type { Database } from 'bun:sqlite';
import type { Factory } from './factory.js';
import type { PipelinePulls } from './pipeline-pulls.js';
import { PublicationDenied, PublicationThrottled } from './github-pipeline.js';

type Approval = { task: string; member: string; channel: string; token: string; scope: string;
  state: 'pending' | 'denied' | 'sent'; detail: string; due: number };

/** A confirmed Discord interaction can outlive its process and GitHub's acknowledgement. */
export class IssuePullQueue {
  private readonly queue: DueQueue<Approval>;
  constructor(private db: Database, private forum: string, private factory: Factory, private pulls: PipelinePulls) {
    db.exec(`CREATE TABLE IF NOT EXISTS board_issue_pull_approvals(
      forum TEXT NOT NULL,task TEXT NOT NULL,member TEXT NOT NULL,channel TEXT NOT NULL,token TEXT NOT NULL,
      scope TEXT NOT NULL,state TEXT NOT NULL,detail TEXT NOT NULL,due INTEGER NOT NULL,PRIMARY KEY(forum,task));`);
    this.queue = new DueQueue(
      () => this.db.query<Approval, [string]>(
        "SELECT * FROM board_issue_pull_approvals WHERE forum=? AND state='pending' ORDER BY due,task"
      ).iterate(this.forum),
      row => this.deliver(row),
      { key: row => row.task }
    );
  }
  private get(task: string) {
    return this.db.query<Approval, [string, string]>('SELECT * FROM board_issue_pull_approvals WHERE forum=? AND task=?').get(this.forum, task);
  }
  status(task: string, scope: string) {
    const row = this.get(task);
    if (row?.scope !== scope) return;
    return { state: row.state, detail: row.detail };
  }
  async approve(member: string, channel: string, token: string) {
    const p = await this.factory.reviewedIssue(member, channel);
    if (this.queue.closed || p.token !== token) throw Error('The issue publication preview changed. Open it again.');
    const task = p.review.task;
    this.db.transaction(() => {
      const old = this.get(task);
      if (!old || old.state === 'denied') {
        this.db.query("INSERT OR REPLACE INTO board_issue_pull_approvals VALUES(?,?,?,?,?,?,'pending','',0)")
          .run(this.forum,task,member,channel,token,p.scopeKey);
      } else if (old.scope !== p.scopeKey)
        throw Error('Another issue publication already belongs to this task.');
    }).immediate();
    const saved = this.get(task)!;
    if (saved.state === 'pending' && saved.due <= Date.now()) await this.queue.run(saved);
    const result = this.get(task)!;
    if (result.state === 'denied') throw Error(result.detail);
    return result.state === 'sent' ? 'Confirmed the reviewed draft pull request · ' + result.detail :
      'Draft PR publication is pending. Diswarm will check the original request again. ' + result.detail;
  }
  private deliver(row: Approval) {
    const guard = () => {
      if (this.queue.closed) throw Error('Publication supervisor stopped.');
      if (!this.factory.writable()) throw Error('Waiting for the task writer to reopen.');
      const current = this.get(row.task);
      if (current?.token !== row.token || current.state !== 'pending') throw new PublicationDenied('The publication approval changed.');
    };
    const settle = (state: Approval['state'], detail: string, due: number) =>
      this.db.query("UPDATE board_issue_pull_approvals SET state=?,detail=?,due=? WHERE forum=? AND task=? AND token=? AND state='pending'")
        .run(state, detail, due, this.forum, row.task, row.token);
    return this.factory.publishIssue(row.member, row.channel, row.token, this.pulls, guard).then(link => {
      settle('sent', link, 0);
    }, error => {
      if (this.queue.closed) return;
      const denied = error instanceof PublicationDenied;
      const retry = error instanceof PublicationThrottled ? error.retryAt : Date.now() + 30000;
      settle(denied ? 'denied' : 'pending', error instanceof Error ? error.message : 'Delivery needs verification.', denied ? 0 : retry);
    });
  }
  close() {
    return this.queue.close();
  }
}
