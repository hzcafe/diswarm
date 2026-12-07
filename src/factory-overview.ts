import type { Database } from 'bun:sqlite';
import { ownedPulls } from './factory-publications.js';

export const factoryViews = ['repositories', 'recent', 'open-pulls'] as const;
export type FactoryView = (typeof factoryViews)[number];
type Counts = { repositories: number; events: number; subjects: number; openPulls: number };
export type OverviewRow = {
  repository: string;
  channel: string;
  number: number | null;
  title: string | null;
  state: string | null;
  kind: string | null;
};

// JSON inputs contain the mappings and publication receipts authorized for this reader. Apply
// the destination before counting or paging, so an unreachable pull cannot affect any result.
const items = `WITH visible(id) AS (SELECT value FROM json_each(?1)),
  routes AS (SELECT json_extract(value,'$.mapping') mapping,json_extract(value,'$.number') number,json_extract(value,'$.channel') channel FROM json_each(?2)),
  items AS (SELECT i.*,c.repository,coalesce(r.channel,c.channel) channel FROM board_factory_items i
    JOIN board_factory_changes c ON c.id=i.mapping
    LEFT JOIN (${ownedPulls}) p ON p.mapping=i.mapping AND p.number=i.number
    LEFT JOIN routes r ON r.mapping=i.mapping AND r.number=i.number
    WHERE i.mapping IN visible AND (p.mapping IS NULL OR r.channel IS NOT NULL))`;
const week = `, week AS (SELECT d.mapping,d.number,d.id,d.at FROM (SELECT * FROM board_factory_activity_deliveries
  UNION ALL SELECT * FROM board_factory_deployment_activity) d
  JOIN items i ON i.mapping=d.mapping AND i.number=d.number WHERE d.at BETWEEN ?3 AND ?4)`;
type Destination = { mapping: string; number: number; channel: string };

export function factoryStatus(db: Database, id: string, routes: Destination[], now: number) {
  const scope = JSON.stringify([id]),
    published = JSON.stringify(routes);
  const counts = db
    .query<
      { events: number; subjects: number },
      [string, string, number, number]
    >(items + week + ' SELECT count(DISTINCT id) events,count(DISTINCT number) subjects FROM week')
    .get(scope, published, now - 7 * 86400000, now)!;
  const recent = db
    .query<{ number: number }, string[]>(
      items + ' SELECT number FROM items ORDER BY updated DESC,number DESC LIMIT 3'
    )
    .all(scope, published)
    .map((i) => i.number);
  return { week: counts, recent };
}

export function factoryOverview(
  db: Database,
  ids: string[],
  routes: Destination[],
  now: number,
  view: FactoryView,
  page: number
) {
  const scope = JSON.stringify(ids),
    published = JSON.stringify(routes),
    since = now - 7 * 86400000;
  const counts = db
    .query<Counts, [string, string, number, number]>(
      items +
        week +
        `
    SELECT (SELECT count(*) FROM visible) repositories,(SELECT count(*) FROM (SELECT DISTINCT mapping,id FROM week)) events,
      (SELECT count(*) FROM (SELECT DISTINCT mapping,number FROM week)) subjects,
      (SELECT count(*) FROM items WHERE kind='pull' AND state='open') openPulls`
    )
    .get(scope, published, since, now)!;
  const offset = (page - 1) * 5;
  let rows: OverviewRow[];
  if (view === 'repositories') {
    rows = db
      .query<OverviewRow, [string, number]>(
        `SELECT repository,channel,NULL number,NULL title,NULL state,NULL kind FROM board_factory_changes
      WHERE id IN (SELECT value FROM json_each(?)) ORDER BY repository LIMIT 6 OFFSET ?`
      )
      .all(scope, offset);
  } else if (view === 'open-pulls') {
    rows = db
      .query<OverviewRow, [string, string, number]>(
        items +
          `
      SELECT repository,channel,number,title,state,kind FROM items WHERE kind='pull' AND state='open'
      ORDER BY updated DESC,repository,number LIMIT 6 OFFSET ?3`
      )
      .all(scope, published, offset);
  } else {
    rows = db
      .query<OverviewRow, [string, string, number, number, number]>(
        items +
          week +
          `
      SELECT i.repository,i.channel,i.number,i.title,i.state,i.kind FROM items i JOIN week w
      ON w.mapping=i.mapping AND w.number=i.number GROUP BY i.mapping,i.number
      ORDER BY max(w.at) DESC,i.repository,i.number LIMIT 6 OFFSET ?5`
      )
      .all(scope, published, since, now, offset);
  }
  return { counts, rows: rows.slice(0, 5), more: rows.length > 5 };
}
