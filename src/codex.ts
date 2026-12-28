import type { SessionUsage, WorkerMeter } from './run-budgets.js';
import { withDeadline } from './deadline.js';
import { EventEmitter } from 'node:events';
import { WebSocket, type RawData } from 'ws';
import { rpcPacket, type Binding, type CodexEvents, type CodexPort, type InputImage, type JsonObject, type Packet, type Page, type RequestId, type RpcFailure, type Thread, type Turn } from './types.js';

export class RpcError extends Error {
  constructor(public code: number, message: string) { super(message); }
}

type Reader = Pick<CodexPort, 'request'>;

export async function readThread(codex: Reader, threadId: string) {
  return (await codex.request<{ thread: Thread }>('thread/read', { threadId })).thread;
}

export async function readTurns(codex: Reader, threadId: string, query: {
  limit: number; itemsView: NonNullable<Turn['itemsView']>; sortDirection: 'asc' | 'desc'; cursor?: string | null;
}, beforeFirstInput = false): Promise<Page<Turn>> {
  try {
    return await codex.request<Page<Turn>>('thread/turns/list', { threadId, ...query });
  } catch (error) {
    if (beforeFirstInput && !query.cursor && unmaterializedThread(error, threadId)) return { data: [] };
    throw error;
  }
}

export function unmaterializedThread(error: unknown, id: string) {
  return error instanceof RpcError && error.code === -32600 &&
    error.message === `thread ${id} is not materialized yet; thread/turns/list is unavailable before first user message`;
}

export async function readSessionUsage(codex: Reader, threadId: string) {
  const result = await codex.request<{ threadUsage?: SessionUsage | null }>('account/usage/read', { threadId });
  return result.threadUsage ?? undefined;
}

export function codexMeter(codex: Pick<CodexPort, 'connected' | 'epoch' | 'request'>): WorkerMeter {
  return {
    get connected() { return codex.connected; },
    get epoch() { return codex.epoch; },
    turns: thread => readTurns(codex, thread, { limit: 2, itemsView: 'full', sortDirection: 'asc' }, true),
    usage: thread => readSessionUsage(codex, thread)
  };
}

export async function* pagedItems<T>(read: (cursor: string | null) => Promise<Page<T>>, repeated = 'The session listing repeated a page.') {
  const seen = new Set<string>();
  let cursor: string | null = null;
  for (;;) {
    const page = await read(cursor);
    yield* page.data;
    if (!page.nextCursor) return;
    cursor = page.nextCursor;
    if (seen.has(cursor)) throw new Error(repeated);
    seen.add(cursor);
  }
}

export function codexInput(text: string, images: InputImage[] = []) {
  return [{ type: 'text' as const, text, text_elements: [] }, ...images];
}

export function threadQueue(codex: Reader, threadId: string) {
  const page = (cursor: string | null) => codex.request<Page<{ id: string; clientUserMessageId?: string | null }>>(
    'thread/queue/list', { threadId, cursor, limit: 100 });
  const entries = () => Array.fromAsync(pagedItems(page));
  const add = async (clientUserMessageId: string, text: string, images?: InputImage[]) =>
    (await codex.request<{ queuedSubmission: { id: string } }>('thread/queue/add', { threadId, clientUserMessageId, input: codexInput(text, images) })).queuedSubmission.id;
  const start = (queuedSubmissionId: string) => codex.request<{ turn: { id: string } }>('thread/queue/start', { threadId, queuedSubmissionId });
  return { entries, add, start,
    async submit(clientId: string, text: string, pages: 'first' | 'all') {
      const id = await add(clientId, text);
      const queued = pages === 'all' ? await entries() : (await page(null)).data;
      if (!queued.some(entry => entry.id === id)) return;
      // Another client can start the submission after the listing.
      try { await start(id); } catch (error) { if (!(error instanceof RpcError)) throw error; }
    },
  };
}

export function loadedThreadIds(codex: Reader) {
  return pagedItems(cursor => codex.request<Page<string>>('thread/loaded/list', { cursor, limit: 100 }));
}

export function reconciliationTurns(codex: Reader, binding: Pick<Binding, 'threadId' | 'checkpoint' | 'initialTurnId'>) {
  // The current turn and its predecessor usually cover the last checkpoint in one round trip.
  const firstPage = binding.checkpoint || binding.initialTurnId ? 2 : 50;
  return pagedItems(cursor => readTurns(codex, binding.threadId, {
    cursor, limit: cursor === null ? firstPage : 50, itemsView: 'full', sortDirection: 'desc'
  }));
}

function rawText(data: RawData) {
  if (Array.isArray(data)) return Buffer.concat(data).toString();
  if (Buffer.isBuffer(data)) return data.toString();
  return Buffer.from(data).toString();
}

export class CodexClient extends EventEmitter<CodexEvents> {
  private socket?: WebSocket;
  private sequence = 0;
  private stopped = true;
  private reconnect?: NodeJS.Timeout;
  private heartbeat?: NodeJS.Timeout;
  private retryMs = 500;
  private readonly pending = new Map<RequestId, Pick<PromiseWithResolvers<unknown>, 'resolve' | 'reject'>>();
  connected = false;
  epoch = '';

  constructor(readonly socketPath: string, private readonly timeoutMs = 15_000) { super(); }

  start(): void { if (!this.stopped) return; this.stopped = false; this.connect(); }
  private connect(): void {
    if (this.stopped || this.socket) return;
    // Codex's control socket carries WebSocket frames, not raw JSONL.
    const ws = new WebSocket(`ws+unix://${this.socketPath}:/`, { handshakeTimeout: this.timeoutMs, maxPayload: 64 * 1024 * 1024 });
    this.socket = ws;
    this.epoch = crypto.randomUUID();
    const open = () => this.socket === ws && ws.readyState === WebSocket.OPEN;
    ws.on('message', data => {
      if (this.socket !== ws) return;
      let packet: Packet;
      try { packet = rpcPacket.parse(JSON.parse(rawText(data))); }
      catch (error) { ws.close(1002, error instanceof SyntaxError ? 'Invalid JSON' : 'Invalid RPC packet'); return; }
      if (packet.method !== undefined) {
        if (packet.id === undefined) this.emit('notification', packet);
        else this.emit('serverRequest', packet);
      } else {
        const pending = this.pending.get(packet.id);
        if (!pending) return;
        if (packet.error) pending.reject(new RpcError(packet.error.code, packet.error.message));
        else pending.resolve(packet.result);
      }
    });
    ws.on('error', error => { if (this.socket === ws) this.emit('diagnostic', error.message); });
    ws.on('open', () => {
      if (!open()) return;
      void (async () => {
        await this.request('initialize', { clientInfo: { name: 'diswarm', title: 'Diswarm', version: '0.1.0' },
          capabilities: { experimentalApi: true, requestAttestation: false, requiredHumanApproval: true,
            extensions: { 'openai/form': {}, 'openai/elicitation': { form: {} } },
            optOutNotificationMethods: ['item/reasoning/textDelta', 'item/reasoning/summaryTextDelta', 'item/reasoning/summaryPartAdded',
              'rawResponse/completed', 'rawResponseItem/completed', 'item/agentMessage/delta', 'item/commandExecution/outputDelta',
              'item/fileChange/outputDelta', 'item/plan/delta'] } });
        if (!open()) return;
        await this.write({ method: 'initialized' });
        if (!open()) return;
        this.connected = true; this.retryMs = 500;
        let alive = true;
        ws.on('pong', () => { alive = true; });
        this.heartbeat = setInterval(() => {
          if (!open()) return;
          if (!alive) ws.terminate(); else { alive = false; ws.ping(); }
        }, 30_000);
        this.emit('ready');
      })().catch(error => { if (this.socket === ws) this.emit('diagnostic', String(error)); ws.terminate(); });
    });
    ws.on('close', () => this.disconnect(ws));
  }
  private disconnect(ws: WebSocket): void {
    if (this.socket !== ws) return;
    this.socket = undefined;
    this.connected = false;
    clearInterval(this.heartbeat);
    for (const pending of this.pending.values()) pending.reject(new Error('Codex disconnected; request outcome may be unknown'));
    this.pending.clear();
    if (this.stopped) ws.terminate();
    else {
      this.reconnect = setTimeout(() => this.connect(), this.retryMs + Math.random() * 250);
      this.retryMs = Math.min(this.retryMs * 2, 30_000);
    }
    this.emit('disconnected');
  }
  private write(packet: Packet): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.socket?.readyState !== WebSocket.OPEN) { reject(new Error('Codex is disconnected')); return; }
      this.socket.send(JSON.stringify(packet), error => error ? reject(error) : resolve());
    });
  }
  request<T>(method: string, params?: JsonObject): Promise<T>;
  request(method: string, params: JsonObject = {}): Promise<unknown> {
    if (method !== 'initialize' && !this.connected) return Promise.reject(new Error('Codex is disconnected'));
    const id = ++this.sequence;
    const pending = Promise.withResolvers<unknown>();
    this.pending.set(id, pending);
    void this.write({ id, method, params }).catch(pending.reject);
    return withDeadline(pending.promise, this.timeoutMs, `Codex ${method} timed out; outcome may be unknown`)
      .finally(() => this.pending.delete(id));
  }
  async respond(id: RequestId, result: unknown, error?: RpcFailure): Promise<void> {
    const socket = this.socket;
    try {
      await withDeadline(this.write(error ? { id, error } : { id, result }), this.timeoutMs, 'Codex approval response timed out; outcome may be unknown');
    } catch (failure) {
      // A fresh epoch lets Codex replay an approval whose original write did not reach it.
      if (socket && this.socket === socket) socket.terminate();
      throw failure;
    }
  }
  stop(): void {
    this.stopped = true;
    clearTimeout(this.reconnect);
    if (this.socket) this.disconnect(this.socket);
  }
}
