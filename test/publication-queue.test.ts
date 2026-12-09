import { expect, jest, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import type { BoardService } from '../src/board-service.js';
import type { Config } from '../src/config.js';
import type { Factory } from '../src/factory.js';
import { IssuePullQueue } from '../src/issue-pull-queue.js';
import type { PipelinePulls } from '../src/pipeline-pulls.js';
import type { PRFollowups } from '../src/pr-followups.js';
import { PRRevisions } from '../src/pr-revisions.js';

test('a restarted revision honors a deadline longer than one timer and a later change in storage', async () => {
  const db = new Database(':memory:');
  let attempts = 0;
  const board = { tasks: { forum: 'f' }, factory: { writable: () => { attempts++; return false; } } } as unknown as BoardService;
  const start = () => new PRRevisions(db, board, {} as Config, {} as PRFollowups, () => {});
  const maxDelay = 2_147_483_647;
  jest.useFakeTimers({ now: 0 });
  let revisions = start();
  try {
    await revisions.close();
    db.query(`INSERT INTO board_pr_revisions
      (id,forum,member,channel,number,run,originTask,scope,generation,head,fingerprint,version,change,command,feedback,state,due)
      VALUES ('r','f','m','c',1,'run','task','scope',1,'head','','v','change','check','','waiting',?)`).run(maxDelay + 10);
    revisions = start();
    jest.advanceTimersByTime(maxDelay);
    expect(attempts).toBe(0);
    db.query("UPDATE board_pr_revisions SET due=? WHERE id='r'").run(maxDelay + 25);
    jest.advanceTimersByTime(10);
    expect(attempts).toBe(0);
    jest.advanceTimersByTime(15);
    expect(attempts).toBe(1);
  } finally {
    await revisions.close();
    jest.useRealTimers();
    db.close();
  }
});

test('concurrent issue approvals share one delivery per task and shutdown waits for other tasks', async () => {
  const db = new Database(':memory:');
  const calls: string[] = [];
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const factory = {
    reviewedIssue: async (_member: string, channel: string) => ({ review: { task: channel }, token: channel, scopeKey: channel }),
    publishIssue: async (_member: string, channel: string) => {
      calls.push(channel);
      if (channel === 'b') started.resolve();
      await release.promise;
      return 'pull/' + channel;
    }
  } as unknown as Factory;
  const queue = new IssuePullQueue(db, 'forum', factory, {} as PipelinePulls);
  try {
    const approving = ['a', 'a', 'b'].map(task => queue.approve('member', task, task));
    await started.promise;
    let closed = false;
    const closing = queue.close().then(() => { closed = true; });
    await Promise.resolve();
    expect(closed).toBe(false);
    expect(calls).toEqual(['a', 'b']);
    release.resolve();
    const [a, duplicate, b] = await Promise.all(approving);
    await closing;
    expect(duplicate).toBe(a);
    expect(b).toContain('pull/b');
    expect(queue.status('a', 'a')?.state).toBe('sent');
  } finally {
    release.resolve();
    await queue.close();
    db.close();
  }
});
