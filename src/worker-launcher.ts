import type { Bridge } from './bridge.js';
import { RpcError } from './codex.js';
import { availableModels, type WorkerModel } from './models.js';
import { codexMeter, type WorkerMeter } from './run-budgets.js';
import { findWorker, openWorkerSession, workerProfile, type WorkerSpec } from './swarm-provider.js';
import type { SteerStatus } from './store.js';
import type { Binding, Packet, Thread, Turn } from './types.js';

/** A worker turn request in provider-neutral form. */
export interface WorkerTurnRequest {
  clientId: string; spec: WorkerSpec; selection?: WorkerModel; outputSchema: object; text: string;
  /** What is left of the run's USD budget, in micro-dollars. A provider without a live cost meter stops the turn itself at this spend. */
  usdLeftMicros?: number;
}

/**
 * Starts and observes swarm worker sessions for one agent provider. The swarm keeps its
 * own job state machine and calls this instead of a provider's protocol.
 *
 * - `epoch` changes whenever earlier connection state can no longer be trusted, such as a reconnect.
 * - Events use the swarm's packet shapes: `turn/started`, `turn/completed`, `thread/status/changed`
 *   and `item/completed` with `params.threadId`, plus `ready` after a reconnect.
 * - `open` must confirm the worker's identity and permissions, or throw `WorkerSettingsMismatch`.
 * - `rejected(error)` is true when the provider definitively refused a request, as opposed to an
 *   error that leaves the outcome uncertain.
 */
export interface WorkerLauncher {
  /** Provider name for worker notes, such as "Codex". */
  readonly name: string;
  readonly kind: 'codex' | 'claude';
  readonly connected: boolean;
  readonly epoch: string;
  on(event: 'ready', listener: () => void): unknown;
  on(event: 'notification', listener: (packet: Packet) => void): unknown;
  off(event: 'ready', listener: () => void): unknown;
  off(event: 'notification', listener: (packet: Packet) => void): unknown;
  open(spec: WorkerSpec, threadId?: string, selection?: WorkerModel): Promise<Thread>;
  find(spec: WorkerSpec): Promise<Thread | undefined>;
  read(spec: WorkerSpec, threadId: string): Promise<Thread>;
  /** Newest turns first, with full items. */
  turns(threadId: string, cursor: string | null): Promise<{ data: Turn[]; nextCursor?: string | null }>;
  start(thread: Thread, request: WorkerTurnRequest): Promise<Turn>;
  interrupt(threadId: string, turnId: string): Promise<void>;
  bindSession(thread: Thread, epoch: string): Promise<Binding>;
  rejected(error: unknown): boolean;
  /** True when this provider runs the worker session with this thread ID. */
  owns(threadId: string): boolean;
  /** Deny and expire the open approvals of a worker turn the swarm stopped. */
  expireStopped(threadId: string): void;
  /** Add an instruction to a running worker turn. `id` identifies the steer across retries. */
  steer(binding: Binding, turnId: string, text: string, actor: string, name: string, id: string): Promise<SteerStatus>;
  /** The models a run may choose for this provider's workers. */
  models(): Promise<WorkerModelOption[]>;
  /** Usage readings for run budgets. */
  readonly meter: WorkerMeter;
  /** What this provider's workers can do beyond running a turn. The swarm checks these, never the provider's name. */
  readonly supports: Readonly<Record<WorkerFeature, boolean>>;
}

export interface WorkerModelOption { model: string; name: string; efforts: string[] }
export type WorkerFeature = 'liveCost';
/**
 * Worker features a provider lacks, with the reason. `test/harness-parity.test.ts` fails when a
 * launcher's `supports` differs from this table, so it is the complete list of worker differences.
 */
export const workerParityGaps: Record<WorkerLauncher['kind'], Partial<Record<WorkerFeature, string>>> = {
  codex: {},
  claude: {
    liveCost: 'A Claude turn reports its cost when it ends, so the run panel shows it then. The USD budget still holds during the turn: Claude gets what is left of it as its own spending cap. Token budgets are read while a turn runs.',
  },
};

/** Codex app-server workers. These are the swarm's original requests, unchanged. */
export function codexWorkers(bridge: Pick<Bridge, 'codex' | 'codexSessions'>): WorkerLauncher {
  const codex = bridge.codex;
  return {
    name: 'Codex',
    kind: 'codex',
    get connected() { return codex.connected; },
    get epoch() { return codex.epoch; },
    on: (event: string, listener: (...args: any[]) => void) => codex.on(event, listener),
    off: (event: string, listener: (...args: any[]) => void) => codex.off(event, listener),
    open: (spec, threadId, selection) => openWorkerSession(codex, spec, threadId, selection),
    find: spec => findWorker(codex, spec),
    read: async (_spec, threadId) => (await codex.request<{ thread: Thread }>('thread/read', { threadId })).thread,
    turns: (threadId, cursor) => codex.request('thread/turns/list', { threadId, cursor, limit: 50, itemsView: 'full', sortDirection: 'desc' }),
    start: async (thread, r) => (await codex.request<{ turn: Turn }>('turn/start', {
      threadId: thread.id,
      clientUserMessageId: r.clientId,
      ...(r.selection ?? {}),
      cwd: r.spec.cwd,
      runtimeWorkspaceRoots: [r.spec.cwd],
      permissions: workerProfile(r.spec),
      approvalPolicy: r.spec.readOnly ? 'never' : 'on-request',
      approvalsReviewer: 'user',
      outputSchema: r.outputSchema,
      input: [{ type: 'text', text: r.text, text_elements: [] }]
    })).turn,
    interrupt: async (threadId, turnId) => { await codex.request('turn/interrupt', { threadId, turnId }); },
    bindSession: (thread, epoch) => bridge.codexSessions.bindWorkerSession(thread, epoch),
    rejected: error => error instanceof RpcError,
    owns: threadId => !threadId.includes('/'),
    expireStopped: threadId => bridge.codexSessions.expireStoppedWorkerApprovals(threadId),
    steer: (binding, turnId, text, actor, name, id) => bridge.codexSessions.sendRecordedSteer(binding, turnId, text, actor, name, id),
    models: async () => (await availableModels(codex)).map(m => ({ model: m.model, name: m.displayName || m.model,
      efforts: m.supportedReasoningEfforts.map(e => e.reasoningEffort) })),
    meter: codexMeter(codex),
    supports: { liveCost: true },
  } as WorkerLauncher;
}
