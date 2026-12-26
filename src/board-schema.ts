import type { Database } from 'bun:sqlite';

export function createBoardSchema(db: Database) {
  db.exec(`
      CREATE TABLE IF NOT EXISTS board_events (seq INTEGER PRIMARY KEY, forum TEXT NOT NULL, root TEXT NOT NULL,
        actor TEXT NOT NULL, at INTEGER NOT NULL, fact TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS board_history ON board_events(forum,root,seq);
      CREATE INDEX IF NOT EXISTS board_discussion_adoptions ON board_events(forum,root,seq)
        WHERE json_extract(fact,'$.type') IN ('thread.linked','thread.unlinked','task.created');
      CREATE INDEX IF NOT EXISTS board_reply_edits ON board_events(forum,root,json_extract(fact,'$.revises'),seq)
        WHERE json_extract(fact,'$.revises') IS NOT NULL;
      CREATE INDEX IF NOT EXISTS board_tail ON board_events(forum,seq);
      CREATE INDEX IF NOT EXISTS board_source ON board_events(forum,json_extract(fact,'$.source.channel'),json_extract(fact,'$.source.message'),seq);
      CREATE TABLE IF NOT EXISTS board_tasks (forum TEXT NOT NULL, id TEXT NOT NULL, view TEXT NOT NULL, PRIMARY KEY(forum,id));
      CREATE UNIQUE INDEX IF NOT EXISTS board_thread ON board_tasks(forum,json_extract(view,'$.channel'));
      CREATE INDEX IF NOT EXISTS board_deadline ON board_tasks(forum,json_extract(view,'$.until'));
      CREATE INDEX IF NOT EXISTS board_order ON board_tasks(forum,json_extract(view,'$.cursor'));
      CREATE INDEX IF NOT EXISTS board_ready_owner ON board_tasks(forum,json_extract(view,'$.owner'),json_extract(view,'$.cursor'))
        WHERE json_extract(view,'$.state')='ready';
      CREATE INDEX IF NOT EXISTS board_ready_assignee ON board_tasks(forum,json_extract(view,'$.assignee'),json_extract(view,'$.cursor'))
        WHERE json_extract(view,'$.state')='ready';
      CREATE TABLE IF NOT EXISTS board_needs (forum TEXT NOT NULL, prerequisite TEXT NOT NULL, dependent TEXT NOT NULL,
        PRIMARY KEY(forum,prerequisite,dependent));
      CREATE INDEX IF NOT EXISTS board_prerequisites ON board_needs(forum,dependent,prerequisite);
      CREATE TABLE IF NOT EXISTS board_labels(forum TEXT NOT NULL,root TEXT NOT NULL,entry INTEGER NOT NULL,key TEXT NOT NULL,value TEXT NOT NULL,
        PRIMARY KEY(forum,root,entry,key));
      CREATE INDEX IF NOT EXISTS board_label_value ON board_labels(forum,key,value,root,entry);
      CREATE TABLE IF NOT EXISTS board_requests (forum TEXT NOT NULL, actor TEXT NOT NULL, request TEXT NOT NULL, digest TEXT NOT NULL,
        response TEXT NOT NULL, PRIMARY KEY(forum,actor,request));`);
}
