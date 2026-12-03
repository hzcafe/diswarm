import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { MessageView } from '@vercel/board';
import { boardPrincipal } from './board-authority.js';
import { historyPartition } from './board-managed-history.js';
import { foldBoardTask, type BoardCommand, type BoardFact, type Task } from './board.js';
import type { Labels } from './board-labels.js';

export type TaskCreation = Extract<BoardCommand, { action: 'create' }>;
export interface ManagedCreation {
  action: 'create';
  id: string;
  key: string;
  text: string;
  needs: string[];
  nativeNeeds: string[];
  labels: Labels;
  assignee?: string;
  nativeAssignee: string | null;
  profile?: string;
  channel?: string;
  recordAfter?: string;
  claim: boolean;
  ready: boolean;
}
export interface JournalChange {
  idx: number;
  created_at: number;
  event_type: string;
  event_id: string;
  payload: string;
}

// A native post may carry root labels. Creation may also set an assignment, make the task
// ready and acquire its first lease. Keep each public entry at a separate, stable cursor.
export function recordNativeCreation(
  db: Database,
  forum: string,
  ticket: string,
  actor: string,
  command: ManagedCreation,
  rows: JournalChange[],
  message: MessageView,
  token: string
): Task {
  const partition = historyPartition(forum, ticket);
  const principal = boardPrincipal(actor);
  const by = {
    actor: principal + (command.profile ? '+' + command.profile : ''),
    principal,
    profile: command.profile ?? null
  };
  const expected = ['message.posted', 'task.created'];
  if (command.needs.length && command.ready) expected.push('task.ready');
  if (command.claim) expected.push('task.claimed');
  const state = command.claim ? 'claimed' : command.ready ? 'ready' : 'waiting';
  const root = rows[0]!,
    native = String(root.idx),
    task = message.task;
  if (
    !isDeepStrictEqual(
      rows.map((row) => row.event_type),
      expected
    ) ||
    root.event_id !== command.key ||
    message.id !== native ||
    message.thread !== command.key ||
    message.channel !== 'tasks/' + forum ||
    message.re !== null ||
    message.deleted ||
    !message.noSync ||
    message.text !== command.text ||
    !isDeepStrictEqual(message.by, by) ||
    !isDeepStrictEqual(message.labels, { ...command.labels, 'board.task': state }) ||
    !task ||
    task.owner !== principal ||
    task.for !== command.nativeAssignee ||
    task.state !== state ||
    !isDeepStrictEqual(task.needs, command.nativeNeeds) ||
    task.epoch !== (command.claim ? 1 : 0) ||
    (command.claim ? task.claim?.actor !== by.actor : task.claim !== null)
  )
    throw new Error('Native task creation differs from the pending request.');
  let view: ReturnType<typeof foldBoardTask> | undefined;
  const insert = db.query('INSERT INTO board_events(forum,root,actor,at,fact) VALUES(?,?,?,?,?)');
  for (const row of rows) {
    const p = JSON.parse(row.payload);
    if (
      p.thread !== command.key ||
      (row !== root && String(p.id) !== native) ||
      (row.event_type === 'task.ready' ? p.by !== undefined : !isDeepStrictEqual(p.by, by))
    )
      throw new Error('The native creation event has a different task or author.');
    let ordinal = 0;
    const add = (fact: BoardFact, author = actor) => {
      const position = ordinal ? { nativePartOf: row.idx, ordinal } : { nativePosition: row.idx };
      const seq = Number(
        insert.run(
          partition,
          command.id,
          author,
          row.created_at,
          JSON.stringify({ ...fact, ...position, nativeEvent: row.event_id })
        ).lastInsertRowid
      );
      view = foldBoardTask(view, { seq, root: command.id, actor: author, fact: JSON.stringify(fact) }, fact);
      ordinal++;
      return seq;
    };
    switch (row.event_type) {
      case 'message.posted': {
        if (
          p.text !== command.text ||
          p.channel !== message.channel ||
          p.re !== null ||
          p.replyTo !== null ||
          p.along !== expected.length - 1 ||
          !p.noSync ||
          p.origin ||
          p.from ||
          p.attachments?.length ||
          p.links?.length ||
          p.schedule ||
          !isDeepStrictEqual(p.labels, command.labels)
        )
          throw new Error('Unexpected native task post.');
        const entry = add({ type: 'message.posted', text: p.text });
        if (Object.keys(command.labels).length) add({ type: 'message.labeled', entry, changes: command.labels });
        break;
      }
      case 'task.created':
        if (p.for !== command.nativeAssignee || !isDeepStrictEqual(p.needs.map(String), command.nativeNeeds))
          throw new Error('Native creation dependencies or assignment changed.');
        add({
          type: 'task.created',
          channel: command.channel ?? null,
          recordAfter: command.recordAfter,
          needs: command.needs
        });
        if (command.assignee)
          add({
            type: 'task.assigned',
            assignee: command.assignee,
            scope: command.assignee.startsWith('agent:')
              ? { task: command.id, channel: command.channel!, recordAfter: command.recordAfter! }
              : undefined
          });
        if (!command.needs.length) add({ type: 'task.ready' });
        break;
      case 'task.ready':
        add({ type: 'task.ready' }, 'board');
        break;
      case 'task.claimed':
        if (
          p.token !== createHash('sha256').update(token).digest('hex') ||
          p.epoch !== 1 ||
          !Number.isSafeInteger(Date.parse(p.until)) ||
          p.until !== task.claim?.until
        )
          throw new Error('Native creation did not grant the expected claim.');
        add({ type: 'task.claimed', epoch: 1, until: Date.parse(p.until), proof: 'retired-native-claim' });
        break;
    }
  }
  if (!view || view.state !== state) throw new Error('Incomplete native task creation.');
  for (const need of command.needs)
    db.query('INSERT INTO board_needs(forum,prerequisite,dependent) VALUES(?,?,?)').run(partition, need, command.id);
  const { proof, ...visible } = view;
  return visible;
}
