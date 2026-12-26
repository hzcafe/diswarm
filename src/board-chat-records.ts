import type { Database } from 'bun:sqlite';

export const pageSize = 3;
export interface ChatEntry {
  position: number;
  author: string;
  body: string;
  seen: number;
  at: number;
  replyTo: number | null;
}
export interface Pair {
  agent: string;
  owner: string;
  name: string;
  generation: number;
  enabled: number;
}
export type PageOrder = 'older' | 'after' | 'incoming';
export interface ChatPost { actor: string; request: string; body: string; replyTo: number | null }

function fitPage(rows: ChatEntry[], forward: boolean) {
  const items: ChatEntry[] = [];
  let chars = 0;
  for (const entry of rows.slice(0, pageSize)) {
    chars += entry.body.length;
    if (!forward && chars > 5400) break;
    items.push(entry);
  }
  return items;
}

/** One page of a conversation, read forward from a position or backward to it. */
export function chatPage(db: Database, forum: string, { pair, actor, order, cursor }: {
  pair: Pair; actor: string; order: PageOrder; cursor: number;
}) {
  const forward = order !== 'older';
  const incoming = order === 'incoming';
  const rows = db
    .query<
      ChatEntry,
      Array<string | number>
    >(`SELECT position,author,body,seen,at,replyTo FROM board_chat_messages WHERE forum=? AND owner=? AND agent=? AND position ${forward ? '>' : '<'} ?${incoming ? ' AND author!=?' : ''} ORDER BY position ${forward ? 'ASC' : 'DESC'} LIMIT 4`)
    .all(forum, pair.owner, pair.agent, cursor, ...(incoming ? [actor] : []));
  const items = fitPage(rows, forward);
  const more = rows.length > items.length;
  const next = items.at(-1)?.position ?? cursor;
  return { items: forward ? items : items.toReversed(), more, next };
}

export function unreadChats(db: Database, forum: string, pair: Pair, actor: string) {
  return db
    .query<
      { n: number },
      [string, string, string, string]
    >('SELECT count(*) AS n FROM board_chat_messages WHERE forum=? AND owner=? AND agent=? AND author!=? AND seen=0')
    .get(forum, pair.owner, pair.agent, actor)?.n ?? 0;
}

export function chatPreferences(db: Database, forum: string, pair: Pair) {
  return (
    db
      .query<
        { before: number | null; draft: string; draftVersion: number },
        [string, string, string]
      >('SELECT before,draft,draftVersion FROM board_chat_preferences WHERE forum=? AND owner=? AND agent=?')
      .get(forum, pair.owner, pair.agent) ?? { before: null, draft: '', draftVersion: 0 }
  );
}

export function insertChat(db: Database, forum: string, p: Pair, { actor, request, body, replyTo }: ChatPost) {
  const agent = p.agent;
  const prior = db
    .query<
      { agent: string; owner: string; position: number; body: string; replyTo: number | null },
      [string, string, string]
    >('SELECT agent,owner,position,body,replyTo FROM board_chat_messages WHERE forum=? AND author=? AND request=?')
    .get(forum, actor, request);
  if (prior) {
    if (prior.agent !== agent || prior.owner !== p.owner || prior.body !== body || prior.replyTo !== replyTo)
      {throw new Error('This request ID already has a different chat message.');}
    return { position: prior.position };
  }
  const inserted = db
    .query<{ position: number }, Array<string | number | null>>(
      `INSERT INTO board_chat_messages(forum,owner,agent,position,author,request,body,at,replyTo)
      SELECT ?,?,?,COALESCE(MAX(position),0)+1,?,?,?,?,? FROM board_chat_messages WHERE forum=? AND owner=? AND agent=? RETURNING position`
    )
    .get(forum, p.owner, agent, actor, request, body, Date.now(), replyTo, forum, p.owner, agent);
  if (!inserted) throw new Error('The chat message was not saved.');
  return inserted;
}
