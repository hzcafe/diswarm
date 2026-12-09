import type { Database } from 'bun:sqlite';
import { pullRequestTarget, type PullRequestConfig } from './config.js';
import type { FactoryChange } from './factory.js';
import type { PRCheckDelivery } from './types.js';

export type PublishedPull = {
  mapping: string;
  number: number;
  pullId: number | null;
  run: string;
  task: string;
  channel: string;
  boundary: string;
  runTask: string;
  runChannel: string;
  runBoundary: string;
  head: string;
  entry: number;
  hash: string;
};

export function checkInAccess(
  { member, number, generation, scope }: PRCheckDelivery & { member: string },
  recordAfter: string,
  authorize: () => Promise<unknown>
) {
  return {
    audit: { member, recordAfter, checkIn: { number, generation, scope } },
    async withAccess<T>(work: () => T) {
      await authorize();
      return work();
    }
  };
}

export const ownedPulls = `SELECT i.mapping,i.number
      FROM board_factory_items i JOIN board_factory_changes c ON c.id=i.mapping WHERE i.kind='pull' AND (
      EXISTS(SELECT 1 FROM board_pull_publishers p WHERE p.forum=c.forum AND p.bot=i.authorId) OR
      EXISTS(SELECT 1 FROM board_pull_github_subjects g WHERE g.forum=c.forum AND g.repo=c.repo AND g.number=i.number))`;

// Keep the publisher identity even when the target is temporarily disabled. A missing publication
// receipt must never turn an app-authored pull into an ordinary repository import.
export function rememberPullPublisher(db: Database, forum: string, bot?: number) {
  db.exec(`CREATE TABLE IF NOT EXISTS board_pull_publishers(forum TEXT NOT NULL,bot INTEGER NOT NULL,PRIMARY KEY(forum,bot));
    CREATE TABLE IF NOT EXISTS board_pull_github_subjects(run TEXT NOT NULL,task TEXT NOT NULL,pullId INTEGER NOT NULL,forum TEXT NOT NULL,repo INTEGER NOT NULL,number INTEGER NOT NULL,PRIMARY KEY(run,task));
    CREATE INDEX IF NOT EXISTS board_pull_github_subject_number ON board_pull_github_subjects(forum,repo,number);
    CREATE TABLE IF NOT EXISTS board_issue_pull_origins(
      run TEXT PRIMARY KEY,forum TEXT NOT NULL,task TEXT NOT NULL,channel TEXT NOT NULL,boundary TEXT NOT NULL,mapping TEXT NOT NULL,
      issue INTEGER NOT NULL,externalId INTEGER NOT NULL,work TEXT NOT NULL,UNIQUE(forum,task));`);
  if (bot) db.query('INSERT OR IGNORE INTO board_pull_publishers VALUES(?,?)').run(forum, bot);
}

export function publicationOrigins(
  db: Database,
  forum: string,
  mappings: FactoryChange[],
  target?: PullRequestConfig,
  number?: number,
  includeUnobserved = false
) {
  if (!target) return [];
  const mapping = mappings.find(
    (m) =>
      m.repo === target.repositoryId &&
      m.installation === target.installationId &&
      m.repository === target.repository.toLowerCase()
  );
  if (
    !mapping ||
    !db
      .query(
        "SELECT count(*) FROM sqlite_master WHERE name IN ('board_pull_receipts','board_pull_targets','board_runs','board_run_tasks') HAVING count(*)=4"
      )
      .get()
  )
    return [];
  return db
    .query<PublishedPull, [string, string, string, number | null, string, number, number]>(
      `WITH origins AS (
    SELECT r.id run,r.forum,t.task,t.channel,t.boundary,r.task runTask,r.channel runChannel,r.boundary runBoundary FROM board_runs r JOIN board_run_tasks t ON t.run=r.id
    UNION ALL SELECT run,forum,task,channel,boundary,task,channel,boundary FROM board_issue_pull_origins WHERE mapping=?5),
    confirmed AS (
    SELECT p.number,p.run,p.task,p.head,p.entry,p.hash,t.channel,t.boundary,gid.pullId,
      t.runTask,t.runChannel,t.runBoundary,count(*) OVER(PARTITION BY p.number) owners
    FROM board_pull_receipts p JOIN board_pull_targets g ON g.run=p.run
    JOIN origins t ON t.run=p.run AND t.task=p.task
    LEFT JOIN board_pull_github_subjects gid ON gid.run=p.run AND gid.task=p.task
    WHERE t.forum=?1 AND g.version=?2 AND g.repository=?3 AND p.opening=1 AND p.number IS NOT NULL AND (?4 IS NULL OR p.number=?4))
    SELECT ?5 mapping,c.number,CASE WHEN ?7=1 THEN coalesce(c.pullId,i.externalId) ELSE c.pullId END pullId,
      c.run,c.task,c.head,c.entry,c.hash,c.channel,c.boundary,c.runTask,c.runChannel,c.runBoundary
    FROM confirmed c LEFT JOIN board_factory_items i ON i.number=c.number AND i.mapping=?5
    WHERE c.owners=1 AND ((?7=1 AND i.mapping IS NULL AND c.pullId IS NOT NULL) OR (i.kind='pull' AND
      (c.pullId=i.externalId OR (c.pullId IS NULL AND i.authorId=?6 AND EXISTS(SELECT 1 FROM board_factory_deliveries d JOIN board_factory_action_heads h
      ON h.forum=d.forum AND h.repo=d.repo AND h.delivery=d.id
      WHERE d.mapping=i.mapping AND d.number=i.number AND h.head=c.head)))))`
    )
    .all(forum, pullRequestTarget(target), target.repository, number ?? null, mapping.id, target.botUserId, Number(includeUnobserved));
}
