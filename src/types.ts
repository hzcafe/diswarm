import { wireValue } from './validation.js';
import type { EventEmitter } from 'node:events';
import { z } from 'zod';

// The subset of the Codex 0.169.0 app-server protocol used by Diswarm.
// Keep wire names aligned with `codex app-server generate-ts --experimental`.
const rpcId = z.union([z.string(), z.number()]);
export type RequestId = z.output<typeof rpcId>;
// Images are snapshotted as data URLs before a Discord message enters the queue.
export interface InputImage { type: 'image'; url: string }
export type JsonObject = Record<string, unknown>;
const question = z.object({
  id: z.string(), question: z.string(), header: z.string().nullish(), isSecret: z.boolean().nullish(), multiSelect: z.boolean().nullish(),
  options: z.array(z.object({ label: z.string(), description: z.string().nullish() })).nullish(),
});
export type ApprovalQuestion = z.output<typeof question>;
const params = z.object({ questions: z.array(question).nullish() }).catchall(z.any());
const absent = z.never().optional();
const method = z.object({ method: z.string().min(1), params: params.nullish(), result: absent, error: absent });
const request = method.extend({ id: rpcId });
const notification = method.extend({ id: absent, params: z.record(z.string(), z.any()).nullish() });
const approval = request.extend({ params });
const failure = z.object({ code: z.number(), message: z.string(), data: z.unknown().optional() });
const reply = z.object({ id: rpcId, method: absent });
const envelope = z.union([notification, request, reply.extend({ result: z.unknown(), error: absent }), reply.extend({ error: failure, result: absent })]);
export type RpcFailure = z.output<typeof failure>;
export type RpcNotification = z.output<typeof notification>;
export type ServerRequest = z.output<typeof request>;
export type Packet = z.output<typeof envelope>;
export type ApprovalRequest = z.output<typeof approval>;
const storedRequest = wireValue(approval);
export const storedApproval = ({ packet }: { packet: string }) => storedRequest.parse(JSON.parse(packet));
export const rpcPacket = wireValue(envelope);
export type CodexEvents = { ready: []; disconnected: []; diagnostic: [string]; notification: [RpcNotification]; serverRequest: [ServerRequest] };
export interface Thread {
  threadSource?: string | null;
  ephemeral?: boolean;
  id: string;
  sessionId?: string;
  name?: string | null;
  cwd: string;
  parentThreadId?: string | null;
  agentNickname?: string | null;
  canAcceptDirectInput?: boolean | null;
  model?: string | null;
  modelProvider?: string;
  reasoningEffort?: string | null;
  status: { type: string; activeFlags?: string[] };
  turns?: Turn[];
}
export interface Item extends JsonObject {
  id: string;
  type: string;
  clientId?: string | null;
  command?: string | null;
  changes?: Array<JsonObject & { path: string; diff?: string | null }> | null;
  moderation?: (JsonObject & { moderated?: boolean; display?: unknown }) | null;
}
export interface Turn {
  id: string;
  status: 'inProgress' | 'completed' | 'interrupted' | 'failed';
  startedAt?: number | null;
  completedAt?: number | null;
  items?: Item[];
  itemsView?: 'notLoaded' | 'summary' | 'full';
  /** `codexErrorInfo` names the failure class when Codex reports one, such as `usageLimitExceeded`. */
  error?: { message: string; codexErrorInfo?: unknown } | null;
}
/** An instruction for a running worker turn. `id` identifies the steer across retries. */
export interface WorkerSteer { turnId: string; text: string; actor: string; name: string; id: string }
export interface Page<T> {
  data: T[];
  nextCursor?: string | null;
}
export interface TurnState {
  turn: Turn;
  questionsClosed?: boolean;
  completedItemIds: string[];
  lastItemId: string | null;
  // A selected model is a snapshot of session settings, not execution telemetry.
  model?: { name: string; effort: string | null; source: 'selected' | 'rerouted' } | null;
}
export const responseStates = {
  working:      { label: 'Working',                   tone: 'info',    phase: 'running' },
  waiting:      { label: 'Waiting for your response', tone: 'warning', phase: 'running' },
  usageLimited: { label: 'Usage limited',             tone: 'warning', phase: 'paused' },
  paused:       { label: 'Paused',                    tone: 'warning', phase: 'paused' },
  complete:     { label: 'Complete',                  tone: 'success', phase: 'ended' },
  interrupted:  { label: 'Interrupted',               tone: 'warning', phase: 'ended' },
  failed:       { label: 'Failed',                    tone: 'danger',  phase: 'ended' },
} as const;
type ResponseStatus = keyof typeof responseStates;
type PausedStatus = { [K in ResponseStatus]: typeof responseStates[K]['phase'] extends 'paused' ? K : never }[ResponseStatus];
export type SessionResponse = (
  | { status: PausedStatus; cancelContinuation?: string }
  | { status: Exclude<ResponseStatus, PausedStatus>; cancelContinuation?: never }
) & {
  questionKey?: string;
  agent?: string;
  text: string;
  error?: string;
  model?: { name: string; effort?: string | null } | null;
};
export interface RateLimitWindow {
  usedPercent: number;
  windowDurationMins: number | null;
  resetsAt: number | null;
}
export interface RateLimitSnapshot {
  limitId?: string | null;
  limitName?: string | null;
  primary?: RateLimitWindow | null;
  secondary?: RateLimitWindow | null;
  rateLimitReachedType?: string | null;
  spendControlReached?: boolean | null;
}
export interface AccountRateLimits {
  ordinaryUsageAllowed?: boolean | null;
  rateLimits?: RateLimitSnapshot | null;
  rateLimitsByLimitId?: Record<string, RateLimitSnapshot | undefined> | null;
}
export interface TokenUsageSnapshot {
  total: { totalTokens: number; inputTokens: number; outputTokens: number };
  /** The share of the model's context window that the latest response filled, when the harness reports both. */
  context?: { usedPercent: number; windowTokens: number };
  reportedAt: number;
}
export type GoalStatus = 'active' | 'paused' | 'blocked' | 'usageLimited' | 'budgetLimited' | 'complete';
export interface ThreadGoal {
  threadId: string;
  objective: string;
  status: GoalStatus;
  tokenBudget: number | null;
  tokensUsed: number;
  timeUsedSeconds: number;
  createdAt: number;
  updatedAt: number;
}
export interface GoalCardState {
  goal: ThreadGoal | null;
  deliveryKey: string | null;
  offerNewGoal?: true;
  interactionId?: string;
  version: string;
  epoch: string;
  unavailable?: string;
  /** The agent checks the goal itself after each turn and reports when it lets the session stop (Claude). */
  selfChecked?: true;
}
export interface Binding {
  /** Older Codex bindings use threadId as the native ID and omit this field. */
  harness?: { id: string; nativeId: string; name: string; owner?: string };
  threadId: string;
  parentThreadId: string | null;
  channelId: string;
  label: string;
  cwd: string;
  model?: string | null;
  reasoningEffort?: string | null;
  // Initial history boundary: a binding exports the active turn and future turns.
  /** Present in bindings saved before attachment boundaries used only turn IDs. */
  since?: number;
  initialTurnId: string | null;
  checkpoint: string | null;
}
export interface Button {
  id: string;
  label: string;
  danger?: boolean;
  style?: 'primary' | 'secondary' | 'success' | 'danger';
}
export type BoardAuditSource = {member:string;recordAfter:string};
export interface Delivery {
  content: string;
  swarmRun?: {id:string;forum:string};
  boardTask?: {
    forum: string;
    id: string;
    state: string;
    entry?: number;
    scopedNonce?: true;
    replyTo?: string;
    audit?: BoardAuditSource & {marker:string};
    contributor?: { member: string; recordAfter: string; marker: string;
      correction?: { ticket?: string; message: string; previous: number; previousFooter: string; previousFiles: UploadedFile[] } };
    managedReply?: {origin:string;native:string;recordAfter:string;marker:string};
    publication?: { origin: string; native: string; recordAfter: string; adoption: number; marker?: string; revision?: number; previousFooter?: string };
    decision?: { id: number; owner: string; marker?: string };
    plan?: { owner: string; recordAfter: string; marker?: string };
    assigned?: { actor: string; scope: {task:string;channel:string;recordAfter:string}; recordAfter: string; marker?: string };
  };
  interactionReceipt?: true;
  /** The Discord message this is about. It is shown as a reply to it, and is still sent when that message is gone. */
  replyTo?: string;
  approvalReview?: { token: string; state: 'ready' | 'unavailable' };
  file?: { name: string; content: string; requiredForActions?: boolean };
  artifactRequest?: { cwd: string; references: string[] };
  artifacts?: Artifact[];
  artifactNotes?: string[];
  preserveReferences?: boolean;
  buttons?: Button[];
  card?: {
    title: string;
    subtitle?: string;
    tone?: 'neutral' | 'info' | 'success' | 'warning' | 'danger';
    compact?: boolean;
    hideHeader?: boolean;
    footer?: string;
  };
}
export const artifactMetadata = z.object({
  /** Original Discord attachment on a recorded Board contributor message. */
  discordId: z.string().optional(), hash: z.string(), name: z.string(),
  kind: z.enum(['file', 'image', 'video']), size: z.number(), references: z.array(z.string()).optional()
});
export type Artifact = z.output<typeof artifactMetadata>;
export interface UploadFile extends Artifact { data: Buffer }
type NamedFile = Pick<Artifact, 'hash' | 'name'>;
export function sameNamedFile(a: NamedFile, b: NamedFile) {
  return a.hash === b.hash && a.name === b.name;
}
export function sameArtifactFile(a: Artifact, b: Artifact) {
  return sameNamedFile(a, b) && a.size === b.size && a.kind === b.kind;
}
export interface UploadedFile { hash: string; name: string; id: string }
export interface DeliveryReceipt {
  approvalReview?: Delivery['approvalReview'];
  retryAttachments?: boolean;
}
export type SentMessage = { id: string } & (
  | { needsEdit: true; retryAttachments?: never; approvalReview?: never }
  | (DeliveryReceipt & { needsEdit?: never })
);
export function sentMessage(receipt: string | SentMessage): SentMessage {
  return typeof receipt === 'string' ? { id: receipt } : receipt;
}
export type ThreadDescriptor = Pick<Thread, 'id' | 'name' | 'cwd'>;
/** `unconfirmedSend` asks for a check for an earlier copy before sending. */
export type SendOptions = { revisedWithoutReceipt?: boolean; unconfirmedSend?: boolean };
export interface ChatPort {
  hasUserInputAfter?(channel: string, cursor: string, owner: string): Promise<boolean>;
  boardMessageDelivered?(channel:string,message:string):void;
  createThread(thread: ThreadDescriptor, replacingChannelId?: string): Promise<string>;
  checkThread(channelId: string): Promise<void>;
  send(channelId: string, delivery: Delivery, nonce: string, options?: SendOptions): Promise<string | SentMessage>;
  edit(channelId: string, messageId: string, delivery: Delivery): Promise<void | DeliveryReceipt>;
}
export interface Connection {
  readonly connected: boolean;
  readonly epoch: string;
}

export function connectedAt(connection: Connection, epoch: string): boolean {
  return connection.connected && connection.epoch === epoch;
}

export interface CodexPort extends Connection, Pick<EventEmitter<CodexEvents>, 'on' | 'off'> {
  request<T>(method: string, params?: JsonObject): Promise<T>;
  respond(id: RequestId, result: unknown, error?: RpcFailure): Promise<void>;
}
