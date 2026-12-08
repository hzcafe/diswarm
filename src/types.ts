// The subset of the Codex 0.169.0 app-server protocol used by Diswarm.
// Keep wire names aligned with `codex app-server generate-ts --experimental`.
export type RequestId = string | number;
// Images are snapshotted as data URLs before a Discord message enters the queue.
export interface InputImage { type: 'image'; url: string }
export type JsonObject = Record<string, any>;
export interface Packet {
  id?: RequestId;
  method?: string;
  params?: JsonObject;
  result?: any;
  error?: { code: number; message: string; data?: unknown };
}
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
  reasoningEffort?: string | null;
  status: { type: string; activeFlags?: string[] };
  turns?: Turn[];
}
export interface Item extends JsonObject {
  id: string;
  type: string;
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
export interface TurnState {
  turn: Turn;
  completedItemIds: string[];
  lastItemId: string | null;
  // A selected model is a snapshot of session settings, not execution telemetry.
  model?: { name: string; effort: string | null; source: 'selected' | 'rerouted' } | null;
}
export interface SessionResponse {
  /** `usageLimited` and `paused` are open states: the turn is expected to carry on, after a usage reset or a bridge restart. */
  status: 'working' | 'waiting' | 'usageLimited' | 'paused' | 'complete' | 'interrupted' | 'failed';
  cancelContinuation?: string;
  /** The sub-agent this card belongs to, shown in place of the harness name. */
  agent?: string;
  text: string;
  error?: string;
  model?: { name: string; effort?: string | null } | null;
}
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
export type PRCheckDelivery = {number:number; generation:number; scope:string};
export type BoardAuditSource = {member:string;recordAfter:string;checkIn?:PRCheckDelivery};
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
export interface Artifact {
  /** Original Discord attachment on a recorded Board contributor message. */
  discordId?: string;
  hash: string;
  name: string;
  kind: 'file' | 'image' | 'video';
  size: number;
  references?: string[];
}
export interface UploadFile extends Artifact { data: Buffer }
export interface UploadedFile { hash: string; name: string; id: string }
export interface DeliveryReceipt {
  approvalReview?: Delivery['approvalReview'];
  retryAttachments?: boolean;
}
export type ThreadDescriptor = Pick<Thread, 'id' | 'name' | 'cwd'>;
export interface ChatPort {
  hasUserInputAfter?(channel: string, cursor: string, owner: string): Promise<boolean>;
  boardMessageDelivered?(channel:string,message:string):void;
  createThread(thread: ThreadDescriptor, replacingChannelId?: string): Promise<string>;
  checkThread(channelId: string): Promise<void>;
  send(channelId: string, delivery: Delivery, nonce: string, revisedWithoutReceipt?: boolean, unconfirmedSend?: boolean): Promise<string | (DeliveryReceipt & { id: string; needsEdit?: true })>;
  edit(channelId: string, messageId: string, delivery: Delivery): Promise<void | DeliveryReceipt>;
}
export interface CodexPort {
  readonly connected: boolean;
  readonly epoch: string;
  request<T = any>(method: string, params?: JsonObject): Promise<T>;
  respond(id: RequestId, result: unknown, error?: Packet['error']): Promise<void>;
  on(event: string, listener: (...args: any[]) => void): this;
  off(event: string, listener: (...args: any[]) => void): this;
}
