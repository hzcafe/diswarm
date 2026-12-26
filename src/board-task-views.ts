import { scanRows } from './pagination.js';
import type { Store } from './store.js';
import type { TaskFilter } from './board-labels.js';
import { taskStates, visible, type Task } from './board-model.js';

export type ReadyQueue = { actor: string; owners: string[]; rank: number };
export type PageRange = { after: number; limit: number; queue?: ReadyQueue; id?: string };
type TaskRow = { view: string };
const publicTask = (row: TaskRow) => visible(JSON.parse(row.view));

// A transferred writer stores only the tasks it changes or creates. The ticket identifies that overlay.
const sourceRecording = "json_extract(view,'$.recordAfter') IS NOT NULL";
const managedTasks = `(SELECT forum,id,view,
    json_extract(view,'$.channel')!='' AND json_extract(view,'$.recordAfter')!='' AS recording
    FROM board_managed_views WHERE ticket=?
  UNION ALL SELECT b.forum,b.id,b.view,${sourceRecording} FROM board_tasks b WHERE NOT EXISTS
  (SELECT 1 FROM board_managed_views m WHERE m.forum=b.forum AND m.id=b.id AND m.ticket=?))`;

class Conditions {
  readonly clauses: string[] = [];
  readonly args: Array<string | number> = [];
  add(clause: string, ...values: Array<string | number>) {
    this.clauses.push(clause);
    this.args.push(...values);
  }
}

function addFields(where: Conditions, filter: TaskFilter) {
  for (const [field, value] of [
    ['state', filter.state],
    ['owner', filter.by],
    ['assignee', filter.assignee],
    ['channel', filter.post]
  ] as const) {
    if (value === undefined) continue;
    if (field === 'state' && !taskStates.some(state => state === value)) throw new Error('Unknown task state');
    if (field === 'assignee' && value === 'pool') where.clauses.push("json_extract(view,'$.assignee') IS NULL");
    else where.add(`json_extract(view,'$.${field}')=?`, value);
  }
}

function addLabels(where: Conditions, filter: TaskFilter, labels: string) {
  for (const [key, values] of Object.entries(filter.labels ?? {})) {
    const matches = ' IN (SELECT value FROM json_each(?))';
    if (key === 'board.task') where.add("json_extract(view,'$.state')" + matches, JSON.stringify(values));
    else where.add('EXISTS (SELECT 1 FROM ' + labels + ' AND l.value' + matches + ')', key, JSON.stringify(values));
  }
}

function addOrder(where: Conditions, after: number, queue?: ReadyQueue) {
  const cursor = "json_extract(view,'$.cursor')";
  if (!queue) {
    where.add(cursor + '>?', after);
    return cursor;
  }
  where.add(`(json_extract(view,'$.assignee')=? OR (json_extract(view,'$.assignee') IS NULL AND json_extract(view,'$.owner') IN (SELECT value FROM json_each(?))))`,
    queue.actor, JSON.stringify(queue.owners));
  const rank = "(json_extract(view,'$.assignee') IS NULL)";
  where.add(`(${rank},${cursor})>(?,?)`, queue.rank, after);
  return rank + ',' + cursor;
}

export class TaskViews {
  private readonly projection;
  constructor(private readonly db: Store['db'], readonly forum: string, ticket?: string) {
    this.projection = ticket === undefined ? {
      from: 'board_tasks', keys: [forum], recording: sourceRecording,
      labels: "board_labels l WHERE l.forum=t.forum AND l.root=t.id AND l.entry=json_extract(t.view,'$.cursor') AND l.key=?"
    } : {
      from: managedTasks, keys: [ticket, ticket, forum], recording: 't.recording',
      labels: "json_each(json_extract(t.view,'$.labels')) l WHERE l.key=?"
    };
  }
  private query(condition: string) {
    return this.db.query<TaskRow, Array<number | string>>(`SELECT t.view FROM ${this.projection.from} t WHERE t.forum=? AND ${condition}`);
  }
  protected stored(id: string) {
    const row = this.query('t.id=?').get(...this.projection.keys, id);
    if (!row) throw new Error('Unknown board task');
    return row.view;
  }
  get(id: string): Task {
    return visible(JSON.parse(this.stored(id)));
  }
  inThread(channel: string): Task | undefined {
    const row = this.query("json_extract(view,'$.channel')=?").get(...this.projection.keys, channel);
    return row ? publicTask(row) : undefined;
  }
  recording() {
    return this.query(this.projection.recording).all(...this.projection.keys).map(publicTask);
  }
  list(after = 0, limit = 100, filter: TaskFilter = {}): Task[] {
    return this.page(filter, { after, limit });
  }
  scan(filter: TaskFilter, after: number, queue?: ReadyQueue) {
    const selection = queue ? { ...filter, state: 'ready' } : filter;
    return scanRows({ after, queue }, 100,
      (pos, limit) => this.page(selection, { after: pos.after, limit, queue: pos.queue }),
      task => ({ after: task.cursor, queue: queue && { ...queue, rank: task.assignee ? 0 : 1 } }));
  }
  protected page(filter: TaskFilter, { after, limit, queue, id }: PageRange): Task[] {
    if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1)
      {throw new Error('Invalid task list cursor');}
    const where = new Conditions();
    if (id !== undefined) where.add('t.id=?', id);
    addFields(where, filter);
    addLabels(where, filter, this.projection.labels);
    const order = addOrder(where, after, queue);
    return this.query(where.clauses.join(' AND ') + ' ORDER BY ' + order + ' LIMIT ?').all(...this.projection.keys, ...where.args, limit).map(publicTask);
  }
}
