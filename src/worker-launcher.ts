import type { Bridge } from './bridge.js';
import { RpcError } from './codex.js';
import type { WorkerModel } from './models.js';
import { findWorker, openWorkerSession, workerProfile, type WorkerSpec } from './swarm-provider.js';
import type { Binding, Packet, Thread, Turn } from './types.js';

/** A worker turn request in provider-neutral form. */
export interface WorkerTurnRequest {
  clientId: string; spec: WorkerSpec; selection?: WorkerModel; outputSchema: object; text: string;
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
}

/** Codex app-server workers. These are the swarm's original requests, unchanged. */
export function codexWorkers(bridge: Pick<Bridge, 'codex' | 'bindWorkerSession'>): WorkerLauncher {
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
    bindSession: (thread, epoch) => bridge.bindWorkerSession(thread, epoch),
    rejected: error => error instanceof RpcError,
  } as WorkerLauncher;
}
