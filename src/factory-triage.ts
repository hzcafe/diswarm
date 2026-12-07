import { createHash } from 'node:crypto';
import type { Database } from 'bun:sqlite';
import type { FactoryItem } from './factory.js';

export type IssueAction = 'triage' | 'implement' | 'resume-review' | 'pull' | 'inactive';
export function issuePost(db: Database, task: { id: string; channel: string | null; recordAfter?: string }) {
  if (!task.channel || task.recordAfter !== task.channel) return;
  return db
    .query<{ mapping: string; number: number }, [string, string]>(
      `SELECT p.mapping,p.number FROM board_factory_posts p JOIN board_factory_changes c ON p.mapping=c.id
     JOIN board_factory_items i ON i.mapping=p.mapping AND i.number=p.number WHERE i.kind='issue'
     AND c.triageScope IS NOT NULL AND p.post=? AND (p.task=? OR p.task IS NULL)`
    )
    .get(task.channel, task.id);
}

export type IssueReport = { body: string; previous?: { title: string; body: string } };
export type IssueTriage = { mapping: string; number: number; report: string; updated: number; work?: string };
export function triageDigest(...fields: unknown[]) {
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}

export class FactoryIssueReports {
  constructor(private db: Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS board_factory_issue_reports(
      mapping TEXT NOT NULL, number INTEGER NOT NULL, updated INTEGER NOT NULL,
      digest TEXT NOT NULL, previous TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
      PRIMARY KEY(mapping,number,updated,digest,previous));
`);
  }

  record(mapping: string, item: FactoryItem, report: IssueReport) {
    const digest = triageDigest(item.title, report.body);
    const previous = report.previous ? triageDigest(report.previous.title, report.previous.body) : '';
    this.db
      .query('INSERT OR IGNORE INTO board_factory_issue_reports VALUES(?,?,?,?,?,?,?)')
      .run(mapping, item.number, item.updated, digest, previous, item.title, report.body);
  }

  // GitHub timestamps have second precision. An edit's "from" links versions even if delivery is reversed.
  current(mapping: string, number: number) {
    const candidates = this.db
      .query<{ title: string; body: string; digest: string; updated: number }, [string, number]>(
        `WITH RECURSIVE versions AS (SELECT r.* FROM board_factory_issue_reports r JOIN board_factory_items i
        ON i.mapping=r.mapping AND i.number=r.number AND i.updated=r.updated
        WHERE r.mapping=? AND r.number=? AND i.kind='issue' AND i.state='open'),
      edits AS (SELECT DISTINCT previous,digest FROM versions WHERE previous<>'' AND previous<>digest),
      heads AS (SELECT digest FROM versions EXCEPT SELECT previous FROM edits),
      ancestors(digest) AS (SELECT digest FROM heads UNION
        SELECT e.previous FROM edits e JOIN ancestors a ON a.digest=e.digest)
      SELECT DISTINCT title,body,digest,updated FROM versions JOIN heads USING(digest)
      WHERE NOT EXISTS (SELECT digest FROM versions EXCEPT SELECT digest FROM ancestors)
        AND NOT EXISTS (SELECT previous FROM edits GROUP BY previous HAVING count(*)>1)
        AND NOT EXISTS (SELECT digest FROM edits GROUP BY digest HAVING count(*)>1) LIMIT 2`
      )
      .all(mapping, number);
    return candidates.length === 1 ? candidates[0] : undefined;
  }
}

export function installIssueWork(db: Database) {
  const exists = (name: string) =>
    !!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  const needsHistory = !exists('board_factory_triaged_issues') && exists('board_workers');
  db.transaction(() => {
    db.exec(`CREATE TABLE IF NOT EXISTS board_factory_triaged_issues(
        mapping TEXT NOT NULL, number INTEGER NOT NULL, report TEXT NOT NULL, updated INTEGER NOT NULL,
        task TEXT NOT NULL, worker TEXT PRIMARY KEY, turn TEXT NOT NULL, kind TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS board_factory_triaged_subject ON board_factory_triaged_issues(mapping,number,report,updated,task);
      CREATE TABLE IF NOT EXISTS board_factory_issue_work(
        id TEXT PRIMARY KEY, request TEXT NOT NULL, member TEXT NOT NULL, channel TEXT NOT NULL, task TEXT NOT NULL,
        epoch INTEGER NOT NULL, version TEXT NOT NULL, mapping TEXT NOT NULL, number INTEGER NOT NULL, report TEXT NOT NULL,
        updated INTEGER NOT NULL, kind TEXT NOT NULL, scope TEXT NOT NULL, command TEXT NOT NULL, UNIQUE(member,request))`);
    if (!needsHistory) return;
    // Earlier releases already stored the supervisor's accepted outcome, including its cited revision.
    // A final assistant message by itself does not establish that the worker passed triage.
    for (const table of ['board_requests', 'board_managed_requests']) {
      if (!exists(table)) continue;
      db.exec(`WITH held AS (
        SELECT w.task,w.id worker,w.turn,json_extract(w.spec,'$.triage.mapping') mapping,
          json_extract(w.spec,'$.triage.number') number,json_extract(w.spec,'$.triage.report') report,
          json_extract(w.spec,'$.triage.updated') updated,json_extract(w.spec,'$.revision') revision,
          json_extract(r.response,'$.question') question
        FROM board_workers w JOIN ${table} r ON r.forum=w.forum AND r.actor='swarm:'||w.id AND r.request=w.id||'-outcome'
        WHERE w.stage='ended' AND w.turn IS NOT NULL AND json_extract(w.spec,'$.readOnly')=1
          AND json_extract(w.spec,'$.triage.report') IS NOT NULL AND json_extract(w.spec,'$.triage.work') IS NULL
          AND json_extract(r.response,'$.state')='blocked' AND json_extract(r.response,'$.id')=w.task
          AND json_extract(r.response,'$.channel')=w.channel AND json_extract(r.response,'$.epoch')=w.epoch),
        kinds(kind) AS (VALUES('bug'),('feature'))
        INSERT OR IGNORE INTO board_factory_triaged_issues
        SELECT mapping,number,report,updated,task,worker,turn,kind FROM held CROSS JOIN kinds
        WHERE instr(question,'Issue triage · '||kind||' · '||revision||char(10))=1`);
    }
  }).immediate();
}
