import type { Store } from './store.js';

export const activityViews = ['unread', 'all', 'mentions', 'replies', 'reactions'] as const;
export type ActivityView = (typeof activityViews)[number];
export interface ActivityScope {
  id: string;
  boundary: number;
  channel: string | null;
}
export interface ActivityItem {
  event: number;
  entry: number;
  root: string;
  actor: string;
  reason: 'mention' | 'reply' | 'reaction';
  emoji: string;
  seen: boolean;
  text: string;
  channel: string | null;
  message: string | null;
}
export interface ActivityQuery { view: ActivityView; head: number; before: number | null; after?: number }

export function activityPage(store: Store, { forum, actor, scopes, view, head, before, after }: ActivityQuery & {
  forum: string; actor: string; scopes: ActivityScope[];
}) {
  const selector = {
    all: '1',
    unread: 'i.seen=0',
    mentions: 'i.mentioned=1',
    replies: 'i.followed=1 AND i.mentioned=0',
    reactions: "i.kind='reaction'"
  }[view];
  const from = ` FROM board_activity_items i JOIN json_each(?) s ON i.root=json_extract(s.value,'$.id') AND i.boundary=json_extract(s.value,'$.boundary')
    WHERE i.forum=? AND i.recipient=? AND i.event<=?`;
  const args = [JSON.stringify(scopes), forum, actor, head] as const;
  const unread = store.db
    .query<{ n: number }, [string, string, string, number]>('SELECT COUNT(*) AS n' + from + ' AND i.seen=0')
    .get(...args)?.n ?? 0;
  const rows = store.db
    .query<Omit<ActivityItem, 'seen'> & { seen: number }, Array<string | number>>(
      `WITH page AS (
    SELECT i.*,json_extract(s.value,'$.channel') AS channel ${from} AND ${selector} AND i.event ${after !== undefined ? '>' : '<'} ?
    ORDER BY i.event ${after !== undefined ? 'ASC' : 'DESC'} LIMIT 6)
    SELECT p.event,p.entry,p.root,p.actor,p.emoji,p.seen,p.channel,CASE WHEN p.kind='reaction' THEN 'reaction' WHEN p.mentioned=1 THEN 'mention' ELSE 'reply' END AS reason,
    substr(COALESCE(NULLIF(json_extract(e.fact,'$.text'),''),json_extract(e.fact,'$.files[0].name'),''),1,200) AS text,COALESCE(json_extract(e.fact,'$.source.message'),o.message) AS message
    FROM page p JOIN board_activity_messages m ON m.forum=p.forum AND m.root=p.root AND m.entry=p.entry JOIN board_events e ON e.seq=m.revision
    LEFT JOIN board_tasks t ON t.forum=p.forum AND t.id=p.root LEFT JOIN outbox o ON o.channel=p.channel AND o.key=CASE WHEN p.entry=json_extract(t.view,'$.cursor')
    THEN 'board:'||p.forum||':'||p.root||':'||p.channel ELSE 'board-entry:'||p.forum||':'||p.entry END ORDER BY p.event ${after !== undefined ? 'ASC' : 'DESC'}`
    )
    .all(...args, after ?? before ?? Number.MAX_SAFE_INTEGER);
  return { items: rows.slice(0, 5).map((r) => ({ ...r, seen: Boolean(r.seen) })), more: rows.length > 5, unread };
}
