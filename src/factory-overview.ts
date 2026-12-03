import type { Database } from 'bun:sqlite';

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

// IDs are the current mapping revisions for which the reader and the delegating operator passed
// their Discord checks. Apply that same set before counting, sorting or paging in every view.
export function factoryOverview(db: Database, ids: string[], now: number, view: FactoryView, page: number) {
  const scope = JSON.stringify(ids),
    since = now - 7 * 86400000;
  const counts = db
    .query<Counts, [string, number, number]>(
      `WITH visible(id) AS (SELECT value FROM json_each(?)),
    week AS (SELECT mapping,number FROM board_factory_deliveries WHERE mapping IN visible AND number IS NOT NULL AND at BETWEEN ? AND ?)
    SELECT (SELECT count(*) FROM visible) repositories,(SELECT count(*) FROM week) events,
      (SELECT count(*) FROM (SELECT DISTINCT mapping,number FROM week)) subjects,
      (SELECT count(*) FROM board_factory_items WHERE mapping IN visible AND kind='pull' AND state='open') openPulls`
    )
    .get(scope, since, now)!;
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
      .query<OverviewRow, [string, number]>(
        `SELECT c.repository,c.channel,i.number,i.title,i.state,i.kind
      FROM board_factory_changes c JOIN board_factory_items i ON i.mapping=c.id
      WHERE c.id IN (SELECT value FROM json_each(?)) AND i.kind='pull' AND i.state='open'
      ORDER BY i.updated DESC,c.repository,i.number LIMIT 6 OFFSET ?`
      )
      .all(scope, offset);
  } else {
    rows = db
      .query<OverviewRow, [string, number, number, number]>(
        `WITH week AS (
        SELECT mapping,number,max(at) latest FROM board_factory_deliveries
        WHERE mapping IN (SELECT value FROM json_each(?)) AND number IS NOT NULL AND at BETWEEN ? AND ? GROUP BY mapping,number)
        SELECT c.repository,c.channel,i.number,i.title,i.state,i.kind FROM week w JOIN board_factory_changes c ON c.id=w.mapping
        JOIN board_factory_items i ON i.mapping=w.mapping AND i.number=w.number
        ORDER BY w.latest DESC,c.repository,i.number LIMIT 6 OFFSET ?`
      )
      .all(scope, since, now, offset);
  }
  return { counts, rows: rows.slice(0, 5), more: rows.length > 5 };
}
