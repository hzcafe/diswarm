import { sha256Hex } from './digest.js';
import type { Database } from 'bun:sqlite';
import type { FactoryItem } from './factory.js';

type InlineLocation = { path: string; line: number | null; side: 'LEFT' | 'RIGHT' | null; parent: number | null };
export type FactoryFeedback = {
  objectId: number;
  number: number;
  opened: number;
  changed: number;
  action: string;
  state: string;
  authorId: number | null;
  author: string | null;
  sender: number;
  body: string;
  previous: string | null;
} & (
  | { kind: 'comment'; prId: null; head: null; location?: never }
  | { kind: 'inline'; prId: number; head: string | null; location: InlineLocation }
  | { kind: 'review'; prId: number; head: string | null; location?: never; subject?: FactoryItem }
);
export type FeedbackRow = Pick<
  FactoryFeedback,
  'kind' | 'objectId' | 'action' | 'state' | 'author' | 'authorId' | 'sender' | 'head'
> & {
  excerpt: string;
  ambiguous: number;
  path: string | null;
  line: number | null;
  side: string | null;
  parent: number | null;
};

export function installFactoryFeedback(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS board_factory_feedback(
    mapping TEXT NOT NULL, delivery TEXT NOT NULL, number INTEGER NOT NULL, prId INTEGER, opened INTEGER NOT NULL,
    kind TEXT NOT NULL, objectId INTEGER NOT NULL, changed INTEGER NOT NULL, action TEXT NOT NULL, state TEXT NOT NULL,
    authorId INTEGER, author TEXT, sender INTEGER NOT NULL, head TEXT, bodyHash TEXT NOT NULL, previousHash TEXT, excerpt TEXT NOT NULL,
    PRIMARY KEY(mapping,delivery));
    CREATE INDEX IF NOT EXISTS board_factory_feedback_item ON board_factory_feedback(mapping,number,kind,objectId);
    CREATE TABLE IF NOT EXISTS board_factory_feedback_locations(
    mapping TEXT NOT NULL,delivery TEXT NOT NULL,path TEXT NOT NULL,line INTEGER,side TEXT,parent INTEGER,
    PRIMARY KEY(mapping,delivery));
    CREATE VIEW IF NOT EXISTS board_factory_visible_feedback AS
    SELECT f.* FROM board_factory_feedback f JOIN board_factory_items i ON i.mapping=f.mapping AND i.number=f.number
    AND i.kind='pull' AND (f.prId IS NULL OR f.prId=i.externalId) AND f.changed>=i.created;
    CREATE VIEW IF NOT EXISTS board_factory_activity_deliveries AS
    SELECT mapping,number,id,at FROM board_factory_subject_deliveries UNION ALL
    SELECT f.mapping,f.number,f.delivery,d.at FROM board_factory_visible_feedback f
    JOIN board_factory_changes c ON c.id=f.mapping
    JOIN board_factory_deliveries d ON d.forum=c.forum AND d.repo=c.repo AND d.id=f.delivery AND d.mapping=f.mapping;`);
}


function preview(event: FactoryFeedback) {
  if (event.action === 'deleted' || event.state === 'dismissed') return '';
  if (
    event.kind === 'comment' &&
    event.authorId === 35613825 &&
    event.sender === event.authorId &&
    /^\[vc\]: #\S+\r?\n/.test(event.body)
  ) {
    const projects = [];
    let skipped = false;
    for (const line of event.body.split(/\r?\n/)) {
      if (/<details><summary>\d+ Skipped Deployments?<\/summary>/.test(line)) skipped = true;
      if (line.includes('</details>')) skipped = false;
      if (!line.startsWith('|')) continue;
      const [, project, deployment] = line.split('|', 3);
      const name = project?.match(/\[([^\]]+)\]\(https?:\/\/[^)]+\)\s*$/)?.[1];
      const status = deployment?.match(/!\[([^\]]+)\]\(https:\/\/vercel\.com\/static\/status\//)?.[1];
      if (name && status) projects.push(name + ' · ' + status + (skipped ? ' (skipped)' : ''));
    }
    if (projects.length) return projects.join(' / ').slice(0, 320);
    return event.body
      .slice(event.body.indexOf('\n') + 1)
      .trim()
      .slice(0, 320);
  }
  return event.body.trim().slice(0, 320);
}

export function recordFeedback(db: Database, mapping: string, delivery: string, event: FactoryFeedback) {
  const { number, kind, objectId, prId } = event;
  // A deletion may arrive before a retry of the original comment. Keep the receipt, erase both excerpts.
  const key = [mapping, number, kind, objectId, prId] as const;
  const subject = 'mapping=? AND number=? AND kind=? AND objectId=? AND prId IS ?';
  if (event.action === 'deleted') {
    db.query("UPDATE board_factory_feedback SET excerpt='' WHERE " + subject).run(...key);
    db.query(
      'DELETE FROM board_factory_feedback_locations WHERE mapping=? AND delivery IN (SELECT delivery FROM board_factory_feedback WHERE ' +
        subject +
        ')'
    ).run(mapping, ...key);
  }
  const deleted = db
    .query('SELECT 1 FROM board_factory_feedback WHERE ' + subject + " AND action='deleted' LIMIT 1")
    .get(...key);
  db.query('INSERT INTO board_factory_feedback VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
    mapping,
    delivery,
    number,
    prId,
    event.opened,
    kind,
    objectId,
    event.changed,
    event.action,
    event.state,
    event.authorId,
    event.author,
    event.sender,
    event.head,
    sha256Hex(event.body),
    event.previous === null ? null : sha256Hex(event.previous),
    deleted ? '' : preview(event)
  );
  if (event.location && !deleted && event.action !== 'deleted') {
    const { path, line, side, parent } = event.location;
    db.query('INSERT INTO board_factory_feedback_locations VALUES(?,?,?,?,?,?)').run(
      mapping,
      delivery,
      path,
      line,
      side,
      parent
    );
  }
}

export function feedbackPage(db: Database, mapping: string, number: number, page: number) {
  // GitHub timestamps have second precision. An edit's previous body can order edits within that second.
  // If the signed events leave two possible latest texts, link to the source until the next revision.
  return db
    .query<FeedbackRow, [string, number, number]>(
      `WITH revisions AS (
    SELECT f.*,loc.path,loc.line,loc.side,loc.parent,dense_rank() OVER (PARTITION BY kind,objectId ORDER BY
      (action='deleted' OR state='dismissed') DESC,(action='dismissed') DESC,changed DESC,(action='edited') DESC) priority
    FROM board_factory_visible_feedback f LEFT JOIN board_factory_feedback_locations loc ON loc.mapping=f.mapping AND loc.delivery=f.delivery
    WHERE f.mapping=? AND f.number=?),
    latest AS (SELECT * FROM revisions WHERE priority=1),
    candidates AS (SELECT l.*,EXISTS(SELECT 1 FROM latest e WHERE e.kind=l.kind AND e.objectId=l.objectId
      AND e.previousHash=l.bodyHash AND e.bodyHash<>l.bodyHash) superseded FROM latest l),
    ordered AS (SELECT c.*,rank() OVER (PARTITION BY kind,objectId ORDER BY superseded) preferred FROM candidates c)
    SELECT kind,objectId,max(action) action,max(state) state,max(author) author,max(authorId) authorId,max(sender) sender,max(head) head,
      max(path) path,max(line) line,max(side) side,max(parent) parent,max(excerpt) excerpt,
      (max(superseded) OR count(DISTINCT json_array(bodyHash,state,head,sender,path,line,side,parent))>1) ambiguous
    FROM ordered WHERE preferred=1 AND action<>'deleted' GROUP BY kind,objectId
    ORDER BY max(changed) DESC,kind,objectId DESC LIMIT 3 OFFSET ?`
    )
    .all(mapping, number, (page - 1) * 2);
}
