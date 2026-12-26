import { matchesFields } from './validation.js';
import { sha256Hex } from './digest.js';
import type { Database } from 'bun:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type { MessageView } from '@vercel/board';
import { boardAuthor } from './board-authority.js';
import { claimReceipt, historyPartition, isLocalPost, journalPayload, nativeFactWriter, retiredClaimProof, type JournalChange } from './board-managed-history.js';
import { assignmentFact, foldBoardTask, type BoardCommand, type BoardFact, type Task } from './board.js';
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
  const by = boardAuthor(actor, command.profile);
  const expected = ['message.posted', 'task.created'];
  if (command.needs.length && command.ready) expected.push('task.ready');
  if (command.claim) expected.push('task.claimed');
  const state = command.claim ? 'claimed' : command.ready ? 'ready' : 'waiting';
  const root = rows[0];
  const task = message.task;
  const post = { thread: command.key, channel: 'tasks/' + forum, text: command.text, re: null };
  if (
    !root || root.event_id !== command.key ||
    !isDeepStrictEqual(rows.map((row) => row.event_type), expected) ||
    message.deleted || !message.noSync ||
    !matchesFields(message, { ...post, id: String(root.idx), by, labels: { ...command.labels, 'board.task': state } }) ||
    !task || !matchesFields(task, {
      owner: by.principal, for: command.nativeAssignee, state, needs: command.nativeNeeds, epoch: command.claim ? 1 : 0
    }) ||
    (command.claim ? task.claim?.actor !== by.actor : task.claim !== null)
  )
    {throw new Error('Native task creation differs from the pending request.');}
  let view: ReturnType<typeof foldBoardTask> | undefined;
  const append = nativeFactWriter(db, partition);
  for (const row of rows) {
    const p = journalPayload(row);
    if (
      !matchesFields(p, { thread: post.thread, by: row.event_type === 'task.ready' ? undefined : by }) ||
      (row !== root && String(p.id) !== String(root.idx))
    )
      {throw new Error('The native creation event has a different task or author.');}
    let ordinal = 0;
    const add = (fact: BoardFact, author = actor) => {
      const seq = append(command.id, author, row, fact, ordinal++);
      view = foldBoardTask(view, { seq, root: command.id, actor: author }, fact);
      return seq;
    };
    switch (row.event_type) {
      case 'message.posted': {
        if (
          !matchesFields(p, { ...post, replyTo: null, along: expected.length - 1, labels: command.labels }) ||
          !isLocalPost(p) || !isDeepStrictEqual(p.attachments ?? [], []) || !isDeepStrictEqual(p.links ?? [], [])
        )
          {throw new Error('Unexpected native task post.');}
        const entry = add({ type: 'message.posted', text: post.text });
        if (Object.keys(command.labels).length) add({ type: 'message.labeled', entry, changes: command.labels });
        break;
      }
      case 'task.created':
        if (p.for !== command.nativeAssignee || !Array.isArray(p.needs) || !isDeepStrictEqual(p.needs.map(String), command.nativeNeeds))
          {throw new Error('Native creation dependencies or assignment changed.');}
        add({
          type: 'task.created',
          channel: command.channel ?? null,
          recordAfter: command.recordAfter,
          needs: command.needs
        });
        if (command.assignee) add(assignmentFact(command.assignee, command));
        if (!command.needs.length) add({ type: 'task.ready' });
        break;
      case 'task.ready':
        add({ type: 'task.ready' }, 'board');
        break;
      case 'task.claimed': {
        const claim = claimReceipt.safeParse(p);
        if (!claim.success || claim.data.token !== sha256Hex(token) || claim.data.epoch !== 1 ||
            claim.data.until !== task.claim?.until || !Number.isSafeInteger(Date.parse(claim.data.until)))
          {throw new Error('Native creation did not grant the expected claim.');}
        add({ type: 'task.claimed', epoch: 1, until: Date.parse(claim.data.until), proof: retiredClaimProof });
        break;
      }
    }
  }
  if (!view || view.state !== state) throw new Error('Incomplete native task creation.');
  for (const need of command.needs)
    {db.query('INSERT INTO board_needs(forum,prerequisite,dependent) VALUES(?,?,?)').run(partition, need, command.id);}
  const { proof, ...visible } = view;
  return visible;
}
