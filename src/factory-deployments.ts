import type { Database } from 'bun:sqlite';

export type DeploymentEvent = {
  deploymentId: number;
  statusId: number;
  sha: string;
  ref: string;
  branch: string | null;
  environment: string;
  environmentUrl: string | null;
  state: string;
  created: number;
  reported: number;
  actor: number;
  run: number | null;
  explicit: boolean;
  pulls: { number: number; externalId: number }[];
};
export type DeploymentPolicy = {
  id: string;
  mapping: string;
  actor: string;
  enabled: number;
  base: number;
  revision: number | null;
  reviewed: number | null;
};
export type DeploymentRow = Pick<
  DeploymentEvent,
  'deploymentId' | 'statusId' | 'sha' | 'environment' | 'environmentUrl' | 'state' | 'reported' | 'actor' | 'run'
> & { basis: string };

export class FactoryDeployments {
  constructor(private db: Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS board_factory_deployment_policy(
      id TEXT PRIMARY KEY,request TEXT NOT NULL,mapping TEXT NOT NULL,actor TEXT NOT NULL,enabled INTEGER NOT NULL,
      base INTEGER NOT NULL,revision INTEGER,reviewed INTEGER,UNIQUE(mapping,request),UNIQUE(mapping,revision));
      CREATE VIEW IF NOT EXISTS board_factory_deployment_enabled AS SELECT p.* FROM board_factory_deployment_policy p
      WHERE p.enabled=1 AND p.revision=(SELECT max(n.revision) FROM board_factory_deployment_policy n WHERE n.mapping=p.mapping);
      CREATE TABLE IF NOT EXISTS board_factory_deployments(
      policy TEXT NOT NULL,id INTEGER NOT NULL,sha TEXT NOT NULL,ref TEXT NOT NULL,branch TEXT,created INTEGER NOT NULL,explicit INTEGER NOT NULL,
      PRIMARY KEY(policy,id));
      CREATE TABLE IF NOT EXISTS board_factory_deployment_events(
      policy TEXT NOT NULL,deployment INTEGER NOT NULL,status INTEGER NOT NULL,delivery TEXT NOT NULL,environment TEXT NOT NULL,
      state TEXT NOT NULL,reported INTEGER NOT NULL,actor INTEGER NOT NULL,run INTEGER,
      PRIMARY KEY(policy,deployment,status));
      CREATE TABLE IF NOT EXISTS board_factory_deployment_pulls(
      policy TEXT NOT NULL,deployment INTEGER NOT NULL,number INTEGER NOT NULL,externalId INTEGER NOT NULL,
      PRIMARY KEY(policy,deployment,number,externalId));
      CREATE TABLE IF NOT EXISTS board_factory_pull_refs(
      mapping TEXT NOT NULL,number INTEGER NOT NULL,externalId INTEGER NOT NULL,head TEXT NOT NULL,ref TEXT NOT NULL,
      PRIMARY KEY(mapping,number,externalId,head,ref));
      CREATE INDEX IF NOT EXISTS board_factory_ref_lookup ON board_factory_pull_refs(mapping,head,ref);
      CREATE INDEX IF NOT EXISTS board_factory_deployment_receipt ON board_factory_deployment_events(deployment,status,policy);
      CREATE VIEW IF NOT EXISTS board_factory_deployment_routes AS
      SELECT g.mapping,d.policy,d.id deployment,i.number,'workflow' basis FROM board_factory_deployments d
      JOIN board_factory_deployment_enabled g ON g.id=d.policy
      JOIN board_factory_deployment_pulls p ON p.policy=d.policy AND p.deployment=d.id
      JOIN board_factory_items i ON i.mapping=g.mapping AND i.kind='pull' AND i.number=p.number
        AND i.externalId=p.externalId AND i.created<=d.created
      UNION ALL
      SELECT g.mapping,d.policy,d.id deployment,i.number,'branch and commit' basis FROM board_factory_deployments d
      JOIN board_factory_deployment_enabled g ON g.id=d.policy
      JOIN board_factory_pull_refs r ON r.mapping=g.mapping AND r.head=d.sha AND r.ref=d.branch
      JOIN board_factory_items i ON i.mapping=g.mapping AND i.kind='pull' AND i.number=r.number
        AND i.externalId=r.externalId AND i.created<=d.created
      WHERE d.explicit=0 AND NOT EXISTS(SELECT 1 FROM board_factory_pull_refs other
        JOIN board_factory_items o ON o.mapping=other.mapping AND o.number=other.number AND o.externalId=other.externalId
        WHERE other.mapping=r.mapping AND other.head=r.head AND other.ref=r.ref AND other.number<>r.number AND o.created<=d.created);
      CREATE VIEW IF NOT EXISTS board_factory_deployment_activity AS
      SELECT r.mapping,r.number,d.id,d.at FROM board_factory_deployment_routes r JOIN board_factory_deployment_events e
        ON e.policy=r.policy AND e.deployment=r.deployment JOIN board_factory_deliveries d ON d.mapping=r.mapping AND d.id=e.delivery;`);
    if (!db.query("SELECT 1 FROM pragma_table_info('board_factory_deployment_events') WHERE name='environmentUrl'").get())
      db.exec('ALTER TABLE board_factory_deployment_events ADD COLUMN environmentUrl TEXT');
  }
  current(mapping: string) {
    return this.db
      .query<
        DeploymentPolicy,
        [string]
      >('SELECT * FROM board_factory_deployment_policy WHERE mapping=? AND revision IS NOT NULL ORDER BY revision DESC LIMIT 1')
      .get(mapping);
  }
  policy(id: string) {
    return this.db
      .query<DeploymentPolicy, [string]>('SELECT * FROM board_factory_deployment_policy WHERE id=?')
      .get(id);
  }
  propose(mapping: string, actor: string, enabled: boolean, request: string) {
    const prior = this.db
      .query<
        DeploymentPolicy,
        [string, string]
      >('SELECT * FROM board_factory_deployment_policy WHERE mapping=? AND request=?')
      .get(mapping, request);
    if (prior) {
      if (prior.actor !== actor || prior.enabled !== Number(enabled))
        throw Error('This interaction already selected a different deployment policy.');
      return prior;
    }
    const id = crypto.randomUUID(),
      base = this.current(mapping)?.revision ?? 0;
    this.db
      .query('INSERT INTO board_factory_deployment_policy VALUES(?,?,?,?,?,?,NULL,NULL)')
      .run(id, request, mapping, actor, Number(enabled), base);
    return this.policy(id)!;
  }
  confirm(row: DeploymentPolicy, now: number) {
    return this.db
      .transaction(() => {
        const current = this.current(row.mapping);
        if (current?.id === row.id) return current;
        if (row.revision !== null || row.base !== (current?.revision ?? 0))
          throw Error('Deployment access changed. Open a fresh preview.');
        if (Boolean(current?.enabled) === Boolean(row.enabled))
          throw Error('The selected deployment setting is already in effect.');
        this.db
          .query('UPDATE board_factory_deployment_policy SET revision=?,reviewed=? WHERE id=?')
          .run(row.base + 1, now, row.id);
        return this.policy(row.id)!;
      })
      .immediate();
  }
  retired(policy: string, event: DeploymentEvent, forum: string, repo: number) {
    return !!this.db
      .query(
        `SELECT 1 FROM board_factory_deployment_events e JOIN board_factory_deployment_policy p ON p.id=e.policy
      JOIN board_factory_changes m ON m.id=p.mapping WHERE e.deployment=? AND e.status=? AND e.policy<>? AND m.forum=? AND m.repo=? LIMIT 1`
      )
      .get(event.deploymentId, event.statusId, policy, forum, repo);
  }
  record(policy: string, delivery: string, e: DeploymentEvent) {
    const d = this.db
      .query<
        { sha: string; ref: string; created: number },
        [string, number]
      >('SELECT sha,ref,created FROM board_factory_deployments WHERE policy=? AND id=?')
      .get(policy, e.deploymentId);
    if (d && (d.sha !== e.sha || d.ref !== e.ref || d.created !== e.created)) return false;
    this.db
      .query(
        `INSERT INTO board_factory_deployments VALUES(?,?,?,?,?,?,?) ON CONFLICT(policy,id) DO UPDATE SET explicit=max(explicit,excluded.explicit),branch=coalesce(branch,excluded.branch)`
      )
      .run(policy, e.deploymentId, e.sha, e.ref, e.branch, e.created, Number(e.explicit));
    const binding = this.db.query('INSERT OR IGNORE INTO board_factory_deployment_pulls VALUES(?,?,?,?)');
    for (const p of e.pulls) binding.run(policy, e.deploymentId, p.number, p.externalId);
    const prior = this.db
      .query<
        Pick<DeploymentRow, 'environment' | 'environmentUrl' | 'state' | 'reported' | 'actor'>,
        [string, number, number]
      >('SELECT environment,environmentUrl,state,reported,actor FROM board_factory_deployment_events WHERE policy=? AND deployment=? AND status=?')
      .get(policy, e.deploymentId, e.statusId);
    if (prior)
      return (
        prior.environment === e.environment &&
        prior.environmentUrl === e.environmentUrl &&
        prior.state === e.state &&
        prior.reported === e.reported &&
        prior.actor === e.actor
      );
    this.db
      .query('INSERT INTO board_factory_deployment_events(policy,deployment,status,delivery,environment,state,reported,actor,run,environmentUrl) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(policy, e.deploymentId, e.statusId, delivery, e.environment, e.state, e.reported, e.actor, e.run, e.environmentUrl);
    return true;
  }
  page(mapping: string, number: number, page: number) {
    return this.db
      .query<DeploymentRow, [string, number, number]>(
        `SELECT e.deployment deploymentId,e.status statusId,d.sha,
      e.environment,e.environmentUrl,e.state,e.reported,e.actor,e.run,r.basis FROM board_factory_deployment_routes r
      JOIN board_factory_deployments d ON d.policy=r.policy AND d.id=r.deployment
      JOIN board_factory_deployment_events e ON e.policy=d.policy AND e.deployment=d.id
      WHERE r.mapping=? AND r.number=? ORDER BY e.reported DESC,e.deployment DESC,e.status DESC LIMIT 4 OFFSET ?`
      )
      .all(mapping, number, (page - 1) * 3);
  }
}
