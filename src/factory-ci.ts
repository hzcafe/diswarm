import type { Database } from 'bun:sqlite';

export type FactoryWorkflow = {
  pulls: { number: number; externalId: number }[];
  workflowId: number;
  path: string;
  runId: number;
  runNumber: number;
  attempt: number;
  head: string;
  conclusion: string;
  created: number;
  completed: number;
};

export function installFactoryCI(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS board_factory_workflows(
    mapping TEXT NOT NULL, delivery TEXT NOT NULL, workflowId INTEGER NOT NULL, path TEXT NOT NULL,
    runId INTEGER NOT NULL, runNumber INTEGER NOT NULL, attempt INTEGER NOT NULL, head TEXT NOT NULL,
    conclusion TEXT NOT NULL, created INTEGER NOT NULL, completed INTEGER NOT NULL, PRIMARY KEY(mapping,delivery));
    CREATE TABLE IF NOT EXISTS board_factory_workflow_pulls(
    mapping TEXT NOT NULL, number INTEGER NOT NULL, externalId INTEGER NOT NULL, delivery TEXT NOT NULL,
    PRIMARY KEY(mapping,number,externalId,delivery));
    CREATE VIEW IF NOT EXISTS board_factory_subject_deliveries AS
    SELECT mapping,number,id,at FROM board_factory_deliveries WHERE number IS NOT NULL
    UNION ALL
    SELECT p.mapping,p.number,p.delivery,d.at FROM board_factory_workflow_pulls p
    JOIN board_factory_items i ON i.mapping=p.mapping AND i.number=p.number AND i.externalId=p.externalId AND i.kind='pull'
    JOIN board_factory_workflows w ON w.mapping=p.mapping AND w.delivery=p.delivery AND w.created>=i.created
    JOIN board_factory_changes c ON c.id=p.mapping
    JOIN board_factory_deliveries d ON d.forum=c.forum AND d.repo=c.repo AND d.id=p.delivery AND d.mapping=p.mapping;`);
}

export function recordWorkflow(db: Database, mapping: string, delivery: string, run: FactoryWorkflow) {
  db.query('INSERT INTO board_factory_workflows VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(
    mapping,
    delivery,
    run.workflowId,
    run.path,
    run.runId,
    run.runNumber,
    run.attempt,
    run.head,
    run.conclusion,
    run.created,
    run.completed
  );
  const bind = db.query('INSERT OR IGNORE INTO board_factory_workflow_pulls VALUES(?,?,?,?)');
  for (const pr of run.pulls) bind.run(mapping, pr.number, pr.externalId, delivery);
}

export function currentWorkflowResults(
  db: Database,
  mapping: string,
  pr: { number: number; externalId: number; head: string; created: number },
  page: number
) {
  // Rank by the provider's run sequence, not the time a webhook happened to reach us.
  // A rerun of an older workflow run cannot supersede a later run of the same workflow.
  return db
    .query<
      Pick<FactoryWorkflow, 'path' | 'runId' | 'attempt' | 'conclusion'>,
      [string, number, number, string, number, number]
    >(
      `WITH ranked AS (
    SELECT w.*,row_number() OVER (PARTITION BY workflowId ORDER BY runNumber DESC,attempt DESC,completed DESC,runId DESC,w.delivery) rank
    FROM board_factory_workflow_pulls p JOIN board_factory_workflows w ON w.mapping=p.mapping AND w.delivery=p.delivery
    WHERE p.mapping=? AND p.number=? AND p.externalId=? AND w.head=? AND w.created>=?)
    SELECT path,runId,attempt,conclusion FROM ranked WHERE rank=1
    ORDER BY (conclusion='success'),path,workflowId LIMIT 5 OFFSET ?`
    )
    .all(mapping, pr.number, pr.externalId, pr.head, pr.created, (page - 1) * 4);
}
