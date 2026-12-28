import { cursorPage } from './pagination.js';
import { SnowflakeUtil } from 'discord.js';
import type { Database } from 'bun:sqlite';
import type { BoardEventRow, BoardHistoryFact } from './board.js';
import type { Store } from './store.js';
import type { Search, SearchPosition } from './board-search-query.js';

export { compileSearch, searchQuery, type Search, type SearchPosition, type SearchQuery, type SearchSort } from './board-search-query.js';

export interface SearchScope {
  id: string;
  channel: string | null;
  after: number;
}
export interface DirectoryEntry {
  kind: 'post' | 'actor';
  id: string;
  name: string;
}
export interface SearchHit {
  task: string;
  entry: number;
  revision: number;
  actor: string;
  at: number;
  channel: string | null;
  message: string | null;
  snippet: string;
  highlights: Array<[number, number]>;
  files: string[];
}

const scopeTable = `WITH scope AS MATERIALIZED (
  SELECT json_extract(value,'$.id') AS id,json_extract(value,'$.channel') AS channel,json_extract(value,'$.after') AS boundary FROM json_each(?))`;
const inScope = '(d.isRoot OR (d.entry>scope.boundary AND (d.origin IS NULL OR d.origin=scope.channel)))';
type SearchFact = Extract<BoardHistoryFact, { type: 'message.posted' | 'message.replied' | 'message.edited' | 'message.deleted' }>;
type SearchBody = { text: string; files: string; mentions: string };
function searchBody(fact: Exclude<SearchFact, { type: 'message.deleted' }>): SearchBody {
  const text = fact.text;
  const files = JSON.stringify((fact.files ?? []).map((f) => f.name));
  const mentions = JSON.stringify([...new Set([...text.matchAll(/<@!?(\d{1,20})>/g)].map((m) => m[1]))]);
  return { text, files, mentions };
}
const sourceTime = (message: string | undefined, at: number) =>
  message !== undefined && /^\d{15,20}$/.test(message) ? SnowflakeUtil.timestampFrom(message) : at;

const replyFilter = ` AND EXISTS (SELECT 1 FROM board_search_docs child WHERE child.forum=d.forum AND child.root=d.root
        AND child.isRoot=0 AND child.entry>scope.boundary AND child.revision<=? AND (child.origin IS NULL OR child.origin=scope.channel)
        AND (d.isRoot=1 OR child.replyTo=d.message OR child.replyTo=outbox.message))`;
const copyJoin = (channel: string) => ` LEFT JOIN outbox ON outbox.channel=${channel} AND outbox.key=CASE WHEN d.isRoot
      THEN 'board:'||d.forum||':'||d.root||':'||${channel} ELSE 'board-entry:'||d.forum||':'||d.entry END `;

type PagePlan = { relevance: boolean; oldest: boolean; score: string; snippet: string; order: string };
function pagePlan({ sort, fts }: Search): PagePlan {
  const relevance = sort === 'relevance' && Boolean(fts); const oldest = sort === 'oldest';
  // Count highlighted spans in this document. bm25 would fold corpus statistics, hidden posts included, into the score.
  const score = relevance
    ? "length(CAST(highlight(board_search_fts,0,'',char(1)) AS BLOB))-length(CAST(d.body AS BLOB))"
    : '0';
  const snippet = fts ? "snippet(board_search_fts,0,?,?,'…',20)" : 'substr(d.body,1,180)';
  const direction = oldest ? 'ASC' : 'DESC';
  const order = (relevance ? 'score DESC,' : '') + 'at ' + direction + ',entry ' + direction;
  return { relevance, oldest, score, snippet, order };
}

function seekClause({ relevance, oldest, score }: PagePlan, position: SearchPosition | undefined, params: Array<string | number>) {
  if (!position) return '';
  if (relevance) {
    params.push(position.score, position.at, position.entry);
    return ' AND (' + score + ',d.at,d.entry)<(?,?,?)';
  }
  params.push(position.at, position.entry);
  return ' AND (d.at,d.entry)' + (oldest ? '>' : '<') + '(?,?)';
}

function highlighted(marked: string, mark: string) {
  const highlights: Array<[number, number]> = [];
  let snippet = '';
  for (const [i, chunk] of marked.split(mark).entries()) {
    const start = snippet.length;
    snippet += chunk.slice(0, 220 - start);
    if (i % 2 && start < snippet.length) highlights.push([start, snippet.length]);
    if (snippet.length >= 220) break;
  }
  return { snippet, highlights };
}

export class BoardSearch {
  private initialized = false;
  constructor(
    private readonly store: Store,
    private readonly forum: string
  ) {}
  private get cursorKey() { return 'board-search-v1:' + this.forum; }
  private checkpoint() { return Number(this.store.getMeta(this.cursorKey) ?? 0); }
  // Search is a disposable projection. Replaying the journal produces no deliveries or unread events.
  private initialize() {
    const db = this.store.db;
    db.transaction(() => {
      db.exec(`CREATE TABLE IF NOT EXISTS board_search_docs(
        entry INTEGER PRIMARY KEY,forum TEXT NOT NULL,root TEXT NOT NULL,at INTEGER NOT NULL,actor TEXT NOT NULL,
        revision INTEGER NOT NULL,isRoot INTEGER NOT NULL,origin TEXT,message TEXT,replyTo TEXT,body TEXT NOT NULL,
        files TEXT NOT NULL,mentions TEXT NOT NULL,edited INTEGER NOT NULL);
        CREATE UNIQUE INDEX IF NOT EXISTS board_search_message ON board_search_docs(forum,root,origin,message);
        CREATE INDEX IF NOT EXISTS board_search_root ON board_search_docs(forum,root,entry);
        CREATE VIRTUAL TABLE IF NOT EXISTS board_search_fts USING fts5(body,content='board_search_docs',content_rowid='entry',tokenize='unicode61');
        CREATE TRIGGER IF NOT EXISTS board_search_insert AFTER INSERT ON board_search_docs BEGIN
          INSERT INTO board_search_fts(rowid,body) VALUES(new.entry,new.body); END;
        CREATE TRIGGER IF NOT EXISTS board_search_remove AFTER DELETE ON board_search_docs BEGIN
          INSERT INTO board_search_fts(board_search_fts,rowid,body) VALUES('delete',old.entry,old.body); END;
        CREATE TRIGGER IF NOT EXISTS board_search_edit AFTER UPDATE OF body ON board_search_docs BEGIN
          INSERT INTO board_search_fts(board_search_fts,rowid,body) VALUES('delete',old.entry,old.body);
          INSERT INTO board_search_fts(rowid,body) VALUES(new.entry,new.body); END;`);
      const timestampKey = 'board-search-source-time:' + this.forum;
      if (this.store.getMeta(timestampKey)) return;
      const update = db.query('UPDATE board_search_docs SET at=? WHERE entry=?');
      const sources = db.query<{ entry: number; message: string }, [string]>(
        "SELECT entry,message FROM board_search_docs WHERE forum=? AND origin IS NOT NULL AND length(message) BETWEEN 15 AND 20 AND message NOT GLOB '*[^0-9]*'");
      for (const row of sources.iterate(this.forum)) update.run(SnowflakeUtil.timestampFrom(row.message), row.entry);
      this.store.setMeta(timestampKey, '1');
    }).immediate();
    this.initialized = !db.inTransaction;
  }
  private prepare(through = this.latest(), batched = false) {
    if (!this.initialized) this.initialize();
    if (this.checkpoint() >= through) return through;
    const db = this.store.db;
    return db.transaction(() => {
      const after = this.checkpoint();
      if (after >= through) return through;
      if (batched) {
        const boundary = db.query<{ seq: number }, [string, number, number]>(
          'SELECT seq FROM board_events WHERE forum=? AND seq>? AND seq<=? ORDER BY seq LIMIT 1 OFFSET 255');
        through = boundary.get(this.forum, after, through)?.seq ?? through;
      }
      const messages = db.query<BoardEventRow, [string, number, number]>(
        `SELECT seq,root,at,actor,fact FROM board_events WHERE forum=? AND seq>? AND seq<=?
         AND json_extract(fact,'$.type') IN ('message.posted','message.replied','message.edited','message.deleted') ORDER BY seq`);
      for (const row of messages.iterate(this.forum, after, through)) this.project(db, row, JSON.parse(row.fact));
      this.store.setMeta(this.cursorKey, String(through));
      return through;
    }).immediate();
  }
  private latest() {
    return this.store.db
      .query<{ seq: number }, [string]>('SELECT COALESCE(MAX(seq),0) AS seq FROM board_events WHERE forum=?')
      .get(this.forum)?.seq ?? 0;
  }
  async catchUp(checkOpen: () => void) {
    const last = this.latest();
    if (this.checkpoint() >= last) return;
    for (;;) {
      checkOpen();
      if (this.prepare(last, true) === last) return;
      await new Promise<void>(resolve => setImmediate(resolve));
    }
  }
  private project(db: Database, row: BoardEventRow, fact: SearchFact) {
    if (fact.type === 'message.deleted') this.remove(db, row, fact);
    else if (fact.revises !== undefined) {
      if (!fact.hostOnly) this.revise(db, row, { ...searchBody(fact), revises: fact.revises });
    } else this.insert(db, row, fact);
  }
  private remove(db: Database, row: BoardEventRow, fact: Extract<SearchFact, { type: 'message.deleted' }>) {
    const source = fact.source;
    if (fact.revises !== undefined)
      {db.query('DELETE FROM board_search_docs WHERE forum=? AND root=? AND entry=?').run(this.forum,row.root,fact.revises);}
    else if (source) {db.query('DELETE FROM board_search_docs WHERE forum=? AND root=? AND origin=? AND message=?').run(
      this.forum,
      row.root,
      source.channel,
      source.message
    );}
  }
  private revise(db: Database, row: BoardEventRow, { text, files, mentions, revises }: SearchBody & { revises: number }) {
    db.query(
      'UPDATE board_search_docs SET revision=?, body=?, files=?, mentions=?, edited=1 WHERE forum=? AND root=? AND entry=?'
    ).run(row.seq, text, files, mentions, this.forum, row.root, revises);
  }
  private insert(db: Database, row: BoardEventRow, fact: Exclude<SearchFact, { type: 'message.deleted' }>) {
    const source = fact.source;
    const { text, files, mentions } = searchBody(fact);
    db.query(
      `INSERT INTO board_search_docs(entry,forum,root,at,actor,revision,isRoot,origin,message,replyTo,body,files,mentions,edited)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(forum,root,origin,message) DO UPDATE SET revision=excluded.revision,
      replyTo=excluded.replyTo,body=excluded.body,files=excluded.files,mentions=excluded.mentions,edited=1`
    ).run(
      row.seq,
      this.forum,
      row.root,
      sourceTime(source?.message, row.at),
      row.actor,
      row.seq,
      Number(fact.type === 'message.posted'),
      source?.channel ?? null,
      source?.message ?? null,
      source?.replyTo ?? fact.replyTo ?? null,
      text,
      files,
      mentions,
      Number(Boolean(source?.editedAt))
    );
  }

  // Only root IDs leave this query for permission checks. Snippets, navigation and page limits are applied after authorization.
  candidates(search: Search) {
    this.prepare();
    const scope = search.channel ? `JOIN (SELECT forum,id,json_extract(view,'$.channel') AS channel FROM board_tasks) scope
      ON scope.forum=d.forum AND scope.id=d.root` : '';
    return this.store.db.query<{ root: string }, Array<number | string>>(
      'SELECT DISTINCT d.root FROM board_search_docs d' + search.ftsJoin + scope + ' WHERE d.forum=?' + search.where)
      .all(this.forum, ...search.bindings)
      .map((r) => r.root);
  }

  participants(scopes: SearchScope[]) {
    this.prepare();
    return this.store.db
      .query<{ actor: string; name: string | null }, [string, string]>(
        scopeTable + `
      SELECT DISTINCT d.actor,a.name FROM scope JOIN board_search_docs d ON d.forum=? AND d.root=scope.id
      LEFT JOIN board_agents a ON a.forum=d.forum AND d.actor='agent:'||a.agent
      WHERE ` + inScope
      )
      .all(JSON.stringify(scopes), this.forum);
  }

  page(search: Search, scopes: SearchScope[]) {
    const { position, clock, fts } = search;
    const latest = this.prepare(); const through = position?.through ?? latest;
    const params: Array<string | number> = [JSON.stringify(scopes), this.forum, through, ...search.bindings];
    let where = ' WHERE d.forum=? AND d.revision<=? AND ' + inScope + search.where;
    if (search.replies) {
      where += replyFilter;
      params.push(through);
    }
    const plan = pagePlan(search);
    const mark = crypto.randomUUID();
    const matches = ' FROM board_search_docs d' + search.ftsJoin + 'JOIN scope ON scope.id=d.root' +
      (search.replies ? copyJoin('scope.channel') : '') + where;
    const count = this.store.db
      .query<
        { n: number },
        Array<number | string>
      >(scopeTable + ' SELECT COUNT(*) AS n FROM (SELECT 1' + matches + ' LIMIT 1001)')
      .get(...params)?.n ?? 0;
    const seek = seekClause(plan, position, params);
    // Compute excerpts only for the returned page. A common prefix can match thousands of messages.
    const rows = this.store.db
      .query<Omit<SearchHit, 'files' | 'highlights'> & { score: number; fileJson: string }, Array<number | string>>(
        scopeTable +
          `, selected AS MATERIALIZED (
      SELECT d.entry,d.at,scope.channel,${plan.score} AS score ${matches}${seek} ORDER BY ${plan.order} LIMIT 6)
      SELECT d.root AS task,d.entry AS entry,d.revision,d.actor,d.at AS at,s.channel,COALESCE(d.message,outbox.message) AS message,s.score AS score,
      ${plan.snippet} AS snippet,d.files AS fileJson FROM selected s JOIN board_search_docs d ON d.entry=s.entry ${copyJoin('s.channel')}
      ${fts ? 'JOIN board_search_fts ON board_search_fts.rowid=s.entry WHERE board_search_fts MATCH ?' : ''}
      ORDER BY ${plan.order}`
      )
      .all(...params, ...(fts ? [mark, mark, fts] : []));
    const { items, next } = cursorPage(rows, 5, ({ at, entry, score }) => ({ through, at, entry, score, clock }));
    const hits = items.map(({ score: _score, fileJson, snippet, ...hit }): SearchHit => {
      const files: string[] = JSON.parse(fileJson);
      return { ...hit, ...highlighted(snippet, mark), files };
    });
    return {
      hits,
      total: Math.min(1000, count),
      capped: count > 1000,
      next: next ?? undefined
    };
  }
}
