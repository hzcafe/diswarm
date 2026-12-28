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
type Author = MessageView['by'];
type NativeTask = NonNullable<MessageView['task']>;
type CreationState = 'claimed' | 'ready' | 'waiting';
type Add = (fact: BoardFact, author?: string) => number;
interface Creation {
  command: ManagedCreation;
  token: string;
  by: Author;
  task: NativeTask;
  expected: string[];
  post: { thread: string; channel: string; text: string; re: null };
}

function creationState(command: ManagedCreation): CreationState {
  if (command.claim) return 'claimed';
  return command.ready ? 'ready' : 'waiting';
}

function expectedEvents(command: ManagedCreation) {
  const expected = ['message.posted', 'task.created'];
  if (command.needs.length && command.ready) expected.push('task.ready');
  if (command.claim) expected.push('task.claimed');
  return expected;
}

function matchesNativeTask(task: NativeTask, command: ManagedCreation, by: Author, state: CreationState) {
  if (!matchesFields(task, {
    owner: by.principal, for: command.nativeAssignee, state, needs: command.nativeNeeds, epoch: command.claim ? 1 : 0
  })) {return false;}
  return command.claim ? task.claim?.actor === by.actor : task.claim === null;
}

function matchesNativePost(message: MessageView, c: Omit<Creation, 'task' | 'token'>, root: JournalChange, state: CreationState) {
  if (message.deleted || !message.noSync) return false;
  return matchesFields(message, { ...c.post, id: String(root.idx), by: c.by, labels: { ...c.command.labels, 'board.task': state } });
}

function checkPosted(c: Creation, p: Record<string, unknown>, add: Add) {
  if (
    !matchesFields(p, { ...c.post, replyTo: null, along: c.expected.length - 1, labels: c.command.labels }) ||
    !isLocalPost(p) || !isDeepStrictEqual(p.attachments ?? [], []) || !isDeepStrictEqual(p.links ?? [], [])
  )
    {throw new Error('Unexpected native task post.');}
  const entry = add({ type: 'message.posted', text: c.post.text });
  if (Object.keys(c.command.labels).length) add({ type: 'message.labeled', entry, changes: c.command.labels });
}

function checkCreated({ command }: Creation, p: Record<string, unknown>, add: Add) {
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
}

function checkClaimed({ token, task }: Creation, p: Record<string, unknown>, add: Add) {
  const claim = claimReceipt.safeParse(p);
  if (!claim.success || claim.data.token !== sha256Hex(token) || claim.data.epoch !== 1 ||
      claim.data.until !== task.claim?.until || !Number.isSafeInteger(Date.parse(claim.data.until)))
    {throw new Error('Native creation did not grant the expected claim.');}
  add({ type: 'task.claimed', epoch: 1, until: Date.parse(claim.data.until), proof: retiredClaimProof });
}

const creationSteps: Partial<Record<string, (c: Creation, p: Record<string, unknown>, add: Add) => void>> = {
  'message.posted': checkPosted,
  'task.created': checkCreated,
  'task.ready': (_c, _p, add) => add({ type: 'task.ready' }, 'board'),
  'task.claimed': checkClaimed
};

export interface NativeCreationRequest { actor: string; command: ManagedCreation; token: string }
export interface NativeCreationEvidence { rows: JournalChange[]; message: MessageView }

function verifiedCreation(forum: string, request: NativeCreationRequest, { rows, message }: NativeCreationEvidence) {
  const { actor, command, token } = request;
  const by = boardAuthor(actor, command.profile);
  const expected = expectedEvents(command);
  const state = creationState(command);
  const root = rows[0];
  const task = message.task;
  const post = { thread: command.key, channel: 'tasks/' + forum, text: command.text, re: null };
  const partial = { command, by, expected, post };
  if (
    !root || root.event_id !== command.key ||
    !isDeepStrictEqual(rows.map((row) => row.event_type), expected) ||
    !matchesNativePost(message, partial, root, state) ||
    !task || !matchesNativeTask(task, command, by, state)
  )
    {throw new Error('Native task creation differs from the pending request.');}
  return { creation: { ...partial, task, token }, root, state };
}

// A native post may carry root labels. Creation may also set an assignment, make the task
// ready and acquire its first lease. Keep each public entry at a separate, stable cursor.
export function recordNativeCreation(
  db: Database,
  { forum, ticket }: { forum: string; ticket: string },
  request: NativeCreationRequest,
  evidence: NativeCreationEvidence
): Task {
  const { actor, command } = request;
  const partition = historyPartition(forum, ticket);
  const { creation, root, state } = verifiedCreation(forum, request, evidence);
  let view: ReturnType<typeof foldBoardTask> | undefined;
  const append = nativeFactWriter(db, partition);
  for (const row of evidence.rows) {
    const p = journalPayload(row);
    if (
      !matchesFields(p, { thread: creation.post.thread, by: row.event_type === 'task.ready' ? undefined : creation.by }) ||
      (row !== root && String(p.id) !== String(root.idx))
    )
      {throw new Error('The native creation event has a different task or author.');}
    let ordinal = 0;
    const add = (fact: BoardFact, author = actor) => {
      const seq = append({ root: command.id, actor: author, row }, fact, ordinal++);
      view = foldBoardTask(view, { seq, root: command.id, actor: author }, fact);
      return seq;
    };
    creationSteps[row.event_type]?.(creation, p, add);
  }
  if (!view || view.state !== state) throw new Error('Incomplete native task creation.');
  for (const need of command.needs)
    {db.query('INSERT INTO board_needs(forum,prerequisite,dependent) VALUES(?,?,?)').run(partition, need, command.id);}
  const { proof: _proof, ...visible } = view;
  return visible;
}
