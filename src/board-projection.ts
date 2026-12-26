import type { Database } from 'bun:sqlite';
import type { BoardFact, Row, View } from './board-model.js';

type Projected = { row: Row; fact: BoardFact; view: View };

function projectLabels(db: Database, forum: string, root: string, fact: Extract<BoardFact, { type: 'message.labeled' }>) {
  for (const [key, value] of Object.entries(fact.changes)) {
    if (value === null)
      {db.query('DELETE FROM board_labels WHERE forum=? AND root=? AND entry=? AND key=?').run(forum, root, fact.entry, key);}
    else
      {db.query('INSERT INTO board_labels VALUES (?,?,?,?,?) ON CONFLICT(forum,root,entry,key) DO UPDATE SET value=excluded.value')
        .run(forum, root, fact.entry, key, value);}
  }
}

function projectNeeds(db: Database, forum: string, root: string, fact: Extract<BoardFact, { type: 'task.created' | 'task.needs_changed' }>) {
  if (fact.type === 'task.needs_changed') db.query('DELETE FROM board_needs WHERE forum=? AND dependent=?').run(forum, root);
  const insert = db.query('INSERT INTO board_needs VALUES (?,?,?)');
  for (const prerequisite of fact.needs) insert.run(forum, prerequisite, root);
}

/** Saves the label, prerequisite and task view tables that one folded event changes. */
export function storeProjection(db: Database, forum: string, { row, fact, view }: Projected) {
  if (fact.type === 'message.labeled') projectLabels(db, forum, row.root, fact);
  if (fact.type === 'task.created' || fact.type === 'task.needs_changed') projectNeeds(db, forum, row.root, fact);
  db.query('INSERT INTO board_tasks VALUES (?,?,?) ON CONFLICT(forum,id) DO UPDATE SET view=excluded.view')
    .run(forum, view.id, JSON.stringify(view));
}
