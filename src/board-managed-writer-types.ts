import { createHmac } from 'node:crypto';
import type { BoardAdmission, BoardCommand, BoardFact, LeaseControl, Task, TaskBoard } from './board.js';
import type { Expiry } from './board-lease-clock.js';
import type { ManagedCreation } from './board-managed-create.js';
import type { ManagedReply } from './board-managed-replies.js';
import type { DiscordRemoval, observerReceipt } from './board-managed-discord-removal.js';
import type { AuthorCorrection, DiscordEdit } from './board-reply-revision.js';
import type { JournalChange, ReplyReceipt } from './board-managed-history.js';
import type { Park } from './board-writer-park.js';
import type { Store } from './store.js';
import type { ArtifactConfig } from './config.js';

export type OwnerControl = Extract<BoardCommand, { action: 'cancel' | 'reopen' | 'assign' | 'unblock' }>;
export type Assign = Extract<OwnerControl, { action: 'assign' }>;
export type Control = OwnerControl | LeaseControl;
export type HeldControl = Extract<LeaseControl, { epoch: number }>;
type RecordedControl<C = Control> = C extends LeaseControl ? Omit<C, 'token'> : C;
export type ManagedCommand = RecordedControl | Expiry | ManagedCreation | ManagedReply | DiscordEdit | DiscordRemoval | AuthorCorrection;
export type LifecycleCommand = Exclude<ManagedCommand, { action: 'create' | 'correct-reply' | 'discord-edit' | 'post' | 'assign' | 'discord-remove' }>;
export type Events = [JournalChange, ...JournalChange[]];
export type LifecycleAction = Exclude<Control['action'], 'assign'> | 'expire';
type LifecycleEffect<A extends LifecycleAction> = {
  event: Extract<BoardFact['type'], `task.${string}`>;
  states: Array<Task['state']>;
  author: A extends HeldControl['action'] ? 'holder' : A extends 'expire' ? 'clock' : 'actor';
  epoch: boolean;
};
export const effects: { [A in LifecycleAction]: LifecycleEffect<A> } = {
  claim:   { event: 'task.claimed',   states: ['claimed'], author: 'actor', epoch: true },
  renew:   { event: 'task.renewed',   states: ['claimed'], author: 'holder', epoch: true },
  release: { event: 'task.released',  states: ['ready'], author: 'holder', epoch: true },
  complete: { event: 'task.completed', states: ['completed'], author: 'holder', epoch: true },
  fail:    { event: 'task.failed',    states: ['failed'], author: 'holder', epoch: true },
  ask:     { event: 'task.blocked',   states: ['blocked'], author: 'holder', epoch: false },
  cancel:  { event: 'task.canceled',  states: ['canceled'], author: 'actor', epoch: false },
  reopen:  { event: 'task.reopened',  states: ['waiting', 'ready'], author: 'actor', epoch: false },
  unblock: { event: 'task.unblocked', states: ['waiting', 'ready'], author: 'actor', epoch: false },
  expire:  { event: 'task.expired',   states: ['ready'], author: 'clock', epoch: true }
};
export const holderEvents = new Set<string>(Object.values(effects).filter(e => e.author === 'holder').map(e => e.event));
export function usesHeldLease(command: Control): command is HeldControl {
  return command.action !== 'assign' && effects[command.action].author === 'holder';
}
export const claimCredential = (secret: string, actor: string, id: string) =>
  createHmac('sha256', secret)
    .update(JSON.stringify([actor, id]))
    .digest('base64url');
export type Pending = { actor: string; request: string; digest: string; command: string; boundary: number };
export type ManagedResponse = Task | (ReplyReceipt & { observer?: ReturnType<typeof observerReceipt> });
export const isTaskReceipt = (receipt: ManagedResponse) => 'id' in receipt;
export const isReplyReceipt = (receipt: ManagedResponse) => 'seq' in receipt;
export type NativeWriter = Extract<Park, { state: 'native' }>;
export type Receipts = { task: Task; reply: ReplyReceipt; admission: BoardAdmission };
export type RequestKey = { actor: string; request: string; command: unknown };
export type WriterOptions = {
  store: Store;
  tasks: TaskBoard;
  secret: string;
  committed: (tasks: readonly Task[]) => void;
  limits: ArtifactConfig;
};
