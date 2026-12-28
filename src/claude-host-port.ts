import type { CanUseTool, OnElicitation, Options, Query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { RpcError } from './codex.js';
import type { ClaudeSdkPort, SessionQuery } from './claude-sdk-port.js';
import { HostClient, type HostSubscriber } from './claude-host-client.js';
import type { Params } from './claude-host-wire.js';

type Result<K extends keyof Query> = Query[K] extends (...args: never[]) => Promise<infer R> ? R : never;
type UsageOptions = Parameters<NonNullable<SessionQuery['usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET']>>[0];
interface Callbacks { canUseTool?: CanUseTool; onElicitation?: OnElicitation }
/** Answers kept for a host that asks again because the first answer was lost with the connection. */
const rememberedAnswers = 100;

/** Options as JSON: the callbacks stay in the bridge, and the host calls back for them. */
function wireOptions(options: Options): Record<string, unknown> {
  const json: unknown = JSON.parse(JSON.stringify(options));
  return typeof json === 'object' && json !== null ? { ...json } : {};
}

/** A query that runs in `diswarm claude-host`, followed through its socket. It satisfies the parts of `Query` Diswarm uses. */
export class RemoteQuery implements SessionQuery, HostSubscriber {
  /** Events in order, with each callback where it arrived, so a replayed turn is handled before the request it led to. */
  private readonly queue: Array<{ seq: number; message: SDKMessage } | { callback: () => void }> = [];
  private wake?: () => void;
  private ended?: { error?: string };
  private started = false;
  private lastSeq = 0;
  private readonly inflight = new Map<string, AbortController>();
  private readonly answered = new Map<string, unknown>();

  constructor(private readonly client: HostClient, readonly key: string, private readonly callbacks: Callbacks) {}

  async start(prompt: AsyncIterable<SDKUserMessage>, options: Options): Promise<void> {
    this.client.subscribe(this.key, this);
    try {
      await this.client.request('open', { key: this.key, options: wireOptions(options) });
      await this.attach();
    } catch (error) { this.client.unsubscribe(this.key, this); throw error; }
    this.started = true;
    void this.forward(prompt);
  }
  private attach(): Promise<void> { return this.client.request('attach', { key: this.key, after: this.lastSeq }); }
  reconnected(): void {
    if (!this.started || this.ended) return;
    void this.attach().catch((error: unknown) => {
      this.finish(error instanceof RpcError ? 'The Claude host no longer runs this session' : String(error));
    });
  }
  /** Stop following the query and leave it running in the host. */
  detach(): void { this.finish(); }

  notify(method: string, params: Params): void {
    if (method === 'event') this.receive(Number(params.seq), params.message);
    else if (method === 'callback') this.enqueue({ callback: () => void this.answer(String(params.id), params.kind, params.args) });
    else if (method === 'callbackAborted') this.inflight.get(String(params.id))?.abort();
    else if (method === 'ended') this.finish(typeof params.error === 'string' ? params.error : undefined);
  }
  private receive(seq: number, message: SDKMessage): void {
    if (seq <= this.lastSeq) return;
    this.lastSeq = seq;
    this.enqueue({ seq, message });
  }
  private enqueue(item: RemoteQuery['queue'][number]): void {
    if (this.ended) return;
    this.queue.push(item);
    this.wake?.();
  }
  private finish(error?: string): void {
    if (this.ended) return;
    this.ended = error === undefined ? {} : { error };
    this.client.unsubscribe(this.key, this);
    this.wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<SDKMessage, void> {
    for (;;) {
      const next = this.queue.shift();
      if (next && 'callback' in next) { next.callback(); continue; }
      if (next) {
        yield next.message;
        // The bridge asks for the next message once it has handled this one, so the host can forget the finished turn.
        if (next.message.type === 'result') void this.client.request('ack', { key: this.key, seq: next.seq }).catch(() => {});
        continue;
      }
      if (this.ended?.error !== undefined) throw new Error(this.ended.error);
      if (this.ended) return;
      await new Promise<void>(resolve => { this.wake = resolve; });
    }
  }

  private async forward(prompt: AsyncIterable<SDKUserMessage>): Promise<void> {
    for await (const message of prompt) {
      if (this.ended) return;
      await this.deliver(message);
    }
  }
  /** A message whose send was cut off goes again once the host is back. The host drops a repeat by its uuid. */
  private async deliver(message: SDKUserMessage): Promise<void> {
    for (let attempt = 0; attempt < 5 && !this.ended; attempt++) {
      try { await this.client.request('send', { key: this.key, message }); return; }
      catch (error) {
        if (error instanceof RpcError) return;
        await this.client.connected().catch(() => {});
      }
    }
  }

  private async decide(kind: unknown, args: Params, signal: AbortSignal): Promise<unknown> {
    if (kind === 'canUseTool') return this.callbacks.canUseTool?.(args.tool, args.input, { ...args.options, signal });
    if (kind === 'onElicitation') return this.callbacks.onElicitation?.(args.request, { ...args.options, signal });
    return undefined;
  }
  private async answer(id: string, kind: unknown, args: Params): Promise<void> {
    if (this.inflight.has(id) || this.ended) return;
    const abort = new AbortController();
    this.inflight.set(id, abort);
    try {
      const result = this.answered.has(id) ? this.answered.get(id) : await this.decide(kind, args, abort.signal);
      if (abort.signal.aborted) return;
      this.answered.set(id, result ?? null);
      const oldest = this.answered.keys().next().value;
      if (this.answered.size > rememberedAnswers && oldest !== undefined) this.answered.delete(oldest);
      await this.client.request('answer', { key: this.key, id, result: result ?? null });
    } catch { /* The host asks again when the bridge reattaches. */ }
    finally { this.inflight.delete(id); }
  }

  private call<K extends keyof Query>(method: K, arg?: unknown): Promise<Result<K>> {
    return this.client.request<Result<K>>('call', { key: this.key, method, args: arg === undefined ? [] : [arg] });
  }
  interrupt() { return this.call('interrupt'); }
  setModel(model?: string): Promise<void> { return this.call('setModel', model); }
  setPermissionMode(mode: Parameters<Query['setPermissionMode']>[0]): Promise<void> { return this.call('setPermissionMode', mode); }
  applyFlagSettings(settings: Parameters<Query['applyFlagSettings']>[0]): Promise<void> { return this.call('applyFlagSettings', settings); }
  supportedModels() { return this.call('supportedModels'); }
  supportedCommands() { return this.call('supportedCommands'); }
  getContextUsage() { return this.call('getContextUsage'); }
  usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET(options?: UsageOptions) {
    return this.call('usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET', options);
  }
  close(): void {
    void this.call('close').catch(() => {});
    this.finish();
  }
}

/**
 * The port for `harnesses.claudeSdk.host`: queries run in `diswarm claude-host`. Reading saved
 * sessions needs no live process, so it stays with the local port.
 */
export function hostedPort(local: ClaudeSdkPort, socketPath: string): ClaudeSdkPort {
  const client = new HostClient(socketPath);
  return { ...local,
    async query(prompt, options, key) {
      const query = new RemoteQuery(client, key, { canUseTool: options.canUseTool, onElicitation: options.onElicitation });
      await query.start(prompt, options);
      return query;
    },
    host: {
      start: () => client.start(),
      stop: () => client.stop(),
      running: async () => new Set((await client.request<{ keys: string[] }>('list')).keys),
      detach: query => { if (query instanceof RemoteQuery) query.detach(); },
    },
  };
}
