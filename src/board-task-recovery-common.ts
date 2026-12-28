import type { NativeRow } from './board-journal.js';
import { z } from 'zod';
import { wireValue } from './validation.js';
import { hasTable } from './sqlite-columns.js';
import { historyPartition, indexedThrough } from './board-managed-history.js';
import { writerHandoff } from './board-writer-park.js';
import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import type { MessageView } from '@vercel/board';
import type { BoardAuthority } from './board-authority.js';
import type { RecoveredDiscussion } from './board-recovered-files.js';
import type { Discussion } from './board-task-discussion.js';
import type { PublishedCopy } from './board-publication.js';
import type { publicationEditSteps } from './board-publication-recovery.js';
import type { Mapping, Source } from './board-task-stage.js';
import { reviewCandidate, type BoardFact, type Task, type TaskBoard } from './board.js';
import type { Store } from './store.js';

export async function fileDigest(path: string) {
  const sum = createHash('sha256');
  for await (const chunk of createReadStream(path)) sum.update(chunk);
  return sum.digest('hex');
}
export const incompatible = (detail: string) =>
  new Error('Cannot reverse this task Board: ' + detail + '. Keep the native writer and its data.');

export async function readNative<T>(authority: BoardAuthority, actor: string, path: string): Promise<T> {
  const r = await authority.request(actor, path);
  if (!r.ok) throw incompatible('could not read ' + path.split('?')[0] + ' (' + r.status + ')');
  return r.json();
}

export interface ReplyReplay {
  store: Store;
  board: TaskBoard;
  copies: RecoveredDiscussion;
  actor: string;
  task: Task;
  row: NativeRow;
  message: MessageView;
  add: (fact: BoardFact) => number;
}

export type AssignmentReceipt = { actor: string; command: string; digest: string; response: string };
type ScopeReceipt = AssignmentReceipt & { event: string; boundary: number };

export const scopeMismatch = 'the changed Discord assignment scope differs from its original post or owner request';
export const assignmentRecord = z.tuple([
  z.object({ action: z.literal('assign'), id: z.string(), assignee: z.string().nullable(), expectedRevision: z.number().optional() }),
  z.object({ id: z.string(), assignee: z.string().nullish(), assignmentRevision: z.number(), assignmentScope: z.unknown().optional() })
]);
export const workerRequest = z.object({
  review: wireValue(reviewCandidate).nullish()
});

export function managedHistory(db: Database, forum: string) {
  const handoff = writerHandoff(db, forum);
  if (!handoff) return undefined;
  const { ticket } = handoff;
  const partition = historyPartition(forum, ticket);
  const grants = hasTable(db, 'board_managed_requests')
    ? db.query<ScopeReceipt, [string, string]>(
        `SELECT actor,command,digest,response,event,boundary FROM board_managed_requests
         WHERE forum=? AND ticket=? AND event GLOB 'discord-scope:*' ORDER BY boundary DESC,CAST(substr(event,15) AS INTEGER) DESC`
      ).all(forum, ticket)
    : [];
  return { partition, ticket, grants, through: indexedThrough(db, partition) ?? 0, replies: hasTable(db, 'board_managed_replies') };
}
export type ManagedHistory = NonNullable<ReturnType<typeof managedHistory>>;

export type MessageEntry = { task: string; entry: number; post?: never };
export type PublishedEntry = Pick<Discussion['copies'][number], 'task' | 'post' | 'message' | 'boundary' | 'adoption' | 'entry' | 'textSha256'>;
export type NewCard = {
  id: string; channel: string; boundary: string; message: string; owner: string; event: string; payload: string;
};
export type RestoreStep = { partition: string | undefined; root: string; actor: string; fact: BoardFact; ordinal?: number };
export type Projected = { root: string | null; first: number | null; last: number | null };
export type AssignmentCheck = { prior: Task; fact: ReturnType<TaskBoard['assignment']>; seq: number };

/** What the per-event replay reads and changes in a reverse projection. */
export interface ProjectionState {
  readonly store: Store;
  readonly source: Source;
  readonly nativeOrigin: string;
  readonly journal: Database;
  readonly board: TaskBoard;
  readonly mappings: Map<string, Mapping>;
  readonly messages: Map<string, MessageEntry | PublishedEntry>;
  readonly newCards: Map<string, NewCard>;
  readonly changedRoots: Set<string>;
  readonly changedCards: Set<string>;
  readonly copies: RecoveredDiscussion;
  readonly edits: ReturnType<typeof publicationEditSteps>;
  readonly publications: Map<string, PublishedCopy>;
  readonly history: ManagedHistory | undefined;
  readonly actor: (native: string) => string;
  ref(id: string): Mapping;
  published(id: string): PublishedEntry | undefined;
  assignmentReceipt(receipt: AssignmentReceipt, taskId?: string): AssignmentCheck;
  restore(row: NativeRow, step: RestoreStep): number;
}
