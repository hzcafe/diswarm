import { createConnection } from 'node:net';
import { withDeadline } from './deadline.js';
import { Wire, type Params } from './claude-host-wire.js';

/** One query the bridge follows: it gets that query's notifications and hears when the connection is back. */
export interface HostSubscriber {
  notify(method: string, params: Params): void;
  reconnected(): void;
  disconnected(): void;
}

/** The bridge's connection to `diswarm claude-host`. It reconnects with backoff, as the Codex client does. */
export class HostClient {
  private wire?: Wire;
  private ready = Promise.withResolvers<Wire>();
  /** Whether `ready` holds the open connection. */
  private open = false;
  private stopped = true;
  private reconnect?: ReturnType<typeof setTimeout>;
  private retryMs = 250;
  private readonly subscribers = new Map<string, HostSubscriber>();

  constructor(readonly socketPath: string, private readonly timeoutMs = 15_000) {}

  start(): void { if (!this.stopped) return; this.stopped = false; this.connect(); }
  stop(): void {
    this.stopped = true;
    clearTimeout(this.reconnect);
    this.wire?.close();
    this.subscribers.clear();
  }
  subscribe(key: string, subscriber: HostSubscriber): void { this.subscribers.set(key, subscriber); }
  unsubscribe(key: string, subscriber: HostSubscriber): void { if (this.subscribers.get(key) === subscriber) this.subscribers.delete(key); }

  private connect(): void {
    if (this.stopped || this.wire) return;
    const socket = createConnection(this.socketPath);
    const wire = new Wire(socket, {
      notification: (method, params) => { if (typeof params.key === 'string') this.subscribers.get(params.key)?.notify(method, params); },
      closed: () => this.lost(wire),
    }, this.timeoutMs);
    this.wire = wire;
    socket.once('connect', () => {
      if (this.wire !== wire) return;
      this.retryMs = 250;
      this.open = true;
      this.ready.resolve(wire);
      for (const subscriber of this.subscribers.values()) subscriber.reconnected();
    });
  }
  private lost(wire: Wire): void {
    if (this.wire !== wire) return;
    this.wire = undefined;
    // A request made while the host is away waits for the next connection.
    if (this.open) { this.open = false; this.ready = Promise.withResolvers<Wire>(); }
    if (this.stopped) return;
    for (const subscriber of this.subscribers.values()) subscriber.disconnected();
    this.reconnect = setTimeout(() => this.connect(), this.retryMs + Math.random() * 100);
    this.retryMs = Math.min(this.retryMs * 2, 10_000);
  }

  /** Resolves once a connection to the host is open. */
  async connected(): Promise<void> { await withDeadline(this.ready.promise, this.timeoutMs, 'The Claude host is not reachable.'); }

  request<T>(method: string, params?: Record<string, unknown>): Promise<T>;
  async request(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    if (this.stopped) throw new Error('The Claude host client is stopped.');
    const wire = await withDeadline(this.ready.promise, this.timeoutMs, 'The Claude host is not reachable.');
    return wire.request(method, params);
  }
}
