import type { Options, Query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { RpcError } from './codex.js';
import type { Attached, ClaudeSdkPort, SessionQuery } from './claude-sdk-port.js';
import { HostClient, type HostSubscriber } from './claude-host-client.js';
import type { Params } from './claude-host-wire.js';
import { HostCallbacks, memoryAnswers, type Callbacks, type SavedAnswers } from './claude-host-callbacks.js';

type Result<K extends keyof Query> = Query[K] extends (...args: never[]) => Promise<infer R> ? R : never;
type UsageOptions = Parameters<NonNullable<SessionQuery['usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET']>>[0];
/** How long a bridge waits for a host that went away before it treats its sessions as stopped. */
export const hostGraceMs = 60_000;
export interface HostOptions { answers?: SavedAnswers; graceMs?: number; timeoutMs?: number }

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
  private readonly callbacks: HostCallbacks;
  private lost?: ReturnType<typeof setTimeout>;
  private readonly graceMs: number;
  opened?: Attached;

  constructor(private readonly client: HostClient, readonly key: string, options: { callbacks: Callbacks; answers: SavedAnswers; graceMs: number }) {
    this.callbacks = new HostCallbacks(options.callbacks, options.answers, (id, result) => this.client.request('answer', { key, id, result }));
    this.graceMs = options.graceMs;
  }

  async start(prompt: AsyncIterable<SDKUserMessage>, options: Options): Promise<void> {
    this.client.subscribe(this.key, this);
    try {
      const { attached } = await this.client.request<{ attached: boolean }>('open', { key: this.key, options: wireOptions(options) });
      this.opened = { attached, received: new Set(await this.attach()) };
    } catch (error) { this.client.unsubscribe(this.key, this); throw error; }
    this.started = true;
    void this.forward(prompt);
  }
  private async attach(): Promise<string[]> {
    return (await this.client.request<{ received: string[] }>('attach', { key: this.key, after: this.lastSeq })).received;
  }
  reconnected(): void {
    clearTimeout(this.lost);
    if (!this.started || this.ended) return;
    void this.attach().catch((error: unknown) => {
      this.finish(error instanceof RpcError ? 'The Claude host no longer runs this session' : String(error));
    });
  }
  /** A host that stays away is treated as a stopped Claude process, so the cards end instead of working forever. */
  disconnected(): void {
    clearTimeout(this.lost);
    this.lost = setTimeout(() => this.finish('Lost contact with the Claude host'), this.graceMs);
  }
  /** Stop following the query and leave it running in the host. */
  detach(): void { this.finish(); }

  notify(method: string, params: Params): void {
    if (method === 'event') this.receive(Number(params.seq), params.message);
    else if (method === 'callback') this.enqueue({ callback: () => void this.callbacks.ask(String(params.id), params.kind, params.args) });
    else if (method === 'callbackAborted') {
      const withdraw = this.callbacks.withdraw(String(params.id), params.kind, params.args ?? {});
      if (withdraw) this.enqueue({ callback: withdraw });
    }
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
    clearTimeout(this.lost);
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
  /**
   * A message whose send was cut off goes again once the host is back. The host drops a repeat by its uuid.
   * One that still does not arrive ends the session, which leaves its inputs uncertain rather than queued.
   */
  private async deliver(message: SDKUserMessage): Promise<void> {
    let failure = 'The Claude host did not take a message';
    for (let attempt = 0; attempt < 5 && !this.ended; attempt++) {
      try { await this.client.request('send', { key: this.key, message }); return; }
      catch (error) {
        failure = error instanceof Error ? error.message.replace(/\.$/, '') : String(error);
        if (error instanceof RpcError) break;
        await this.client.connected().catch(() => {});
      }
    }
    this.finish(failure);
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
export function hostedPort(local: ClaudeSdkPort, socketPath: string, settings: HostOptions = {}): ClaudeSdkPort {
  const client = new HostClient(socketPath, settings.timeoutMs);
  const answers = settings.answers ?? memoryAnswers();
  const graceMs = settings.graceMs ?? hostGraceMs;
  return { ...local,
    async query(prompt, options, key) {
      const query = new RemoteQuery(client, key, { callbacks: { canUseTool: options.canUseTool, onElicitation: options.onElicitation }, answers, graceMs });
      await query.start(prompt, options);
      return query;
    },
    host: {
      start: () => client.start(),
      stop: () => client.stop(),
      running: () => runningKeys(client, graceMs),
      detach: query => { if (query instanceof RemoteQuery) query.detach(); },
      opened: query => query instanceof RemoteQuery ? query.opened : undefined,
    },
  };
}

/** The keys the host runs. A host that is restarting gets the grace period to answer, since a wrong answer would cut its turns off. */
async function runningKeys(client: HostClient, graceMs: number): Promise<Set<string>> {
  const deadline = Date.now() + graceMs;
  for (;;) {
    try { return new Set((await client.request<{ keys: string[] }>('list')).keys); }
    catch (error) {
      if (Date.now() >= deadline) throw error;
      await Bun.sleep(Math.min(1000, Math.max(0, deadline - Date.now())));
    }
  }
}
