import { hasTable } from './sqlite-columns.js';
import type { OutboxRow } from './store.js';
import { sha256Hex } from './digest.js';
import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { transferred, writerHandoff } from './board-writer-park.js';
import { foldBoardTask, type BoardEventRow, type Task } from './board.js';

type Recorder = (row: unknown) => void;
const drainFirst = 'Drain active claims and workers on the source before taking a new backup.';

function requireStageable(db: Database, forum: string) {
  if (db.query<{ quick_check: string }, []>('PRAGMA quick_check').get()?.quick_check !== 'ok')
    {throw new Error('Source database integrity check failed.');}
  if (!hasTable(db, 'board_tasks') || !hasTable(db, 'board_events')) throw new Error('No task board in this backup.');
  const active =
    hasTable(db, 'board_workers') &&
    db.query("SELECT 1 FROM board_workers WHERE forum=? AND stage!='ended' LIMIT 1").get(forum);
  if (active) throw new Error(drainFirst);
}

function readTasks(db: Database, forum: string, record: Recorder) {
  const tasks = new Map<string, Task>();
  for (const { id, view } of db
    .query<{ id: string; view: string }, [string]>('SELECT id,view FROM board_tasks WHERE forum=? ORDER BY id')
    .iterate(forum)) {
    const task: Task = JSON.parse(view);
    if (task.id !== id) throw new Error('Invalid task projection.');
    if (task.state === 'claimed') throw new Error(drainFirst);
    tasks.set(id, task);
    record(task);
  }
  if (!tasks.size) throw new Error('This forum has no tasks in the backup.');
  return tasks;
}

// The parked source fingerprint covers the original identity registry. Replayed native events can also name
// enrollments created by the active writer. Those are matched against board_native_enrollments instead.
function nativeEnrollments(db: Database, forum: string) {
  const ticket = hasTable(db, 'board_native_enrollments') ? writerHandoff(db, forum) : undefined;
  if (!transferred(ticket)) return new Map<string, string>();
  return new Map(db.query<{agent:string;owner:string},string[]>('SELECT agent,owner FROM board_native_enrollments WHERE forum=? AND ticket=?')
    .all(forum, ticket.ticket).map(row => [row.agent, row.owner] as const));
}

function readAgents(db: Database, forum: string, record: Recorder) {
  const agents = new Map<string, string>();
  const additions = nativeEnrollments(db, forum);
  const rows = hasTable(db, 'board_agents')
    ? db.query<{ agent: string; owner: string }, [string]>('SELECT agent,owner FROM board_agents WHERE forum=? ORDER BY agent').all(forum)
    : [];
  for (const row of rows) {
    agents.set('agent:' + row.agent, 'discord:' + row.owner);
    const owner = additions.get(row.agent);
    if (owner === undefined) record(row);
    else if (owner === row.owner) additions.delete(row.agent);
    else throw new Error('A native enrollment has a different owner.');
  }
  if (additions.size) throw new Error('A recorded native enrollment is absent.');
  return agents;
}

const endings = ['task.failed', 'task.completed', 'task.blocked'];

function replayHistory(db: Database, forum: string, tasks: Map<string, Task>, record: Recorder) {
  let events = 0;
  let cursor = 0;
  const lastActor = new Map<string, string>();
  const projected = new Map<string, ReturnType<typeof foldBoardTask>>();
  for (const row of db
    .query<BoardEventRow, [string]>('SELECT seq,root,actor,at,fact FROM board_events WHERE forum=? ORDER BY seq')
    .iterate(forum)) {
    if (!tasks.has(row.root)) throw new Error('History references a missing task.');
    record(row);
    cursor = row.seq;
    events++;
    const fact = JSON.parse(row.fact);
    if (fact.type === 'message.posted' && projected.has(row.root))
      {throw new Error('Duplicate task root in the source history.');}
    projected.set(row.root, foldBoardTask(projected.get(row.root), row, fact));
    if (endings.includes(fact.type)) lastActor.set(row.root, row.actor);
  }
  for (const [id, task] of tasks) {
    const rebuilt = projected.get(id);
    if (!rebuilt || !isDeepStrictEqual(JSON.parse(JSON.stringify(rebuilt)), task))
      {throw new Error('The task projection differs from its history for ' + id + '.');}
  }
  return { events, cursor, lastActor };
}

function countReceipts(db: Database, forum: string, record: Recorder) {
  let receipts = 0;
  for (const row of db
    .query('SELECT actor,request,digest,response FROM board_requests WHERE forum=? ORDER BY actor,request')
    .iterate(forum)) {
    record(row);
    receipts++;
  }
  return receipts;
}

function readDeliveries(db: Database, forum: string, record: Recorder) {
  const deliveries = [];
  for (const row of db
    .query<OutboxRow, [string]>("SELECT * FROM outbox WHERE json_extract(payload,'$.boardTask.forum')=? ORDER BY key")
    .iterate(forum)) {
    const { payload, failure, ...receipt } = row;
    const checkpoint = {
      ...receipt,
      payloadDigest: sha256Hex(payload),
      failureDigest: failure === null ? null : sha256Hex(failure)
    };
    deliveries.push(checkpoint);
    record(checkpoint);
  }
  return deliveries;
}

function readIngress(db: Database, forum: string, record: Recorder) {
  const prefix = 'board-inbox:' + forum + ':';
  const ingress = db
    .query<{ key: string; value: string }, [string, string]>('SELECT key,value FROM meta WHERE substr(key,1,length(?))=? ORDER BY key')
    .all(prefix, prefix);
  for (const row of ingress) record(row);
  return ingress;
}

export function sourceState(db: Database, forum: string) {
  requireStageable(db, forum);
  const sum = createHash('sha256');
  const record: Recorder = row => { sum.update(JSON.stringify(row) + '\n'); };
  record('discordex-task-stage-v1');
  record(forum);
  record('views');
  const tasks = readTasks(db, forum, record);
  record('agents');
  const agents = readAgents(db, forum, record);
  record('history');
  const { events, cursor, lastActor } = replayHistory(db, forum, tasks, record);
  record('requests');
  const receipts = countReceipts(db, forum, record);
  record('deliveries');
  const deliveries = readDeliveries(db, forum, record);
  record('bridge-cursors');
  const ingress = readIngress(db, forum, record);
  return {
    forum,
    tasks,
    agents,
    lastActor,
    sourceDigest: sum.digest('hex'),
    cursor,
    receipts,
    events,
    deliveries,
    ingress
  };
}
export type Source = ReturnType<typeof sourceState>;
