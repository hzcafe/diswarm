import type { SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { Inbox } from './claude-query.js';
import type { SessionQuery } from './claude-sdk-port.js';
import type { Params, Wire } from './claude-host-wire.js';

type Arg = Params[string];
/** Events kept per query for a bridge that reattaches. A turn longer than this replays its start and its tail. */
const retainedEvents = 5000;
const retainedBytes = 64 * 1024 * 1024;
const rememberedSends = 1000;
const rememberedAborts = 100;

interface Callback { kind: 'canUseTool' | 'onElicitation'; args: Record<string, unknown> }
interface Event { seq: number; message: SDKMessage; bytes: number }

/** The turn's init and results are what a reattaching bridge rebuilds from, so the cap drops other events first. */
const pinned = (e: Event) => e.message.type === 'result' || (e.message.type === 'system' && e.message.subtype === 'init');

/** One query the host runs, with what a bridge that reattaches needs: recent events, open callbacks and what it was sent. */
export class Hosted {
  readonly inbox = new Inbox();
  readonly events: Event[] = [];
  readonly callbacks = new Map<string, Callback & { resolve(result: Arg): void }>();
  /** Callbacks Claude Code withdrew, told again on every attach since the bridge that would expire their cards can be away. */
  readonly aborted = new Map<string, Callback>();
  readonly sent = new Set<string>();
  private bytes = 0;
  seq = 0;
  subscriber?: Wire;
  query?: SessionQuery;
  constructor(readonly key: string) {}

  notify(method: string, params: Record<string, unknown>): void { this.subscriber?.notify(method, { key: this.key, ...params }); }
  record(message: SDKMessage): void {
    const seq = ++this.seq;
    // Partial messages only animate a reply that is still being written. A reattaching bridge needs the whole ones.
    if (message.type !== 'stream_event') {
      const bytes = JSON.stringify(message).length;
      this.events.push({ seq, message, bytes });
      this.bytes += bytes;
      this.trim();
    }
    this.notify('event', { seq, message });
  }
  private trim(): void {
    while (this.events.length > retainedEvents || this.bytes > retainedBytes) {
      const index = this.events.findIndex(e => !pinned(e));
      const [dropped] = this.events.splice(index < 0 ? 0 : index, 1);
      if (!dropped) return;
      this.bytes -= dropped.bytes;
    }
  }
  /** Everything up to a result the bridge has handled is history it no longer replays. */
  ack(seq: number): void {
    const last = this.events.findLastIndex(e => e.seq <= seq && e.message.type === 'result');
    for (const e of this.events.splice(0, last + 1)) this.bytes -= e.bytes;
  }
  send(message: SDKUserMessage): void {
    // A bridge resends a message whose answer it lost with the connection.
    if (message.uuid && this.sent.has(message.uuid)) return;
    if (message.uuid) this.sent.add(message.uuid);
    const oldest = this.sent.values().next().value;
    if (this.sent.size > rememberedSends && oldest !== undefined) this.sent.delete(oldest);
    this.inbox.push(message);
  }
  attach(wire: Wire, after: number): { received: string[] } {
    this.subscriber = wire;
    for (const e of this.events) if (e.seq > after) this.notify('event', { seq: e.seq, message: e.message });
    for (const [id, c] of this.callbacks) this.notify('callback', { id, kind: c.kind, args: c.args });
    for (const [id, c] of this.aborted) this.notify('callbackAborted', { id, kind: c.kind, args: c.args });
    return { received: [...this.sent] };
  }
  answer(id: string, result: Arg): void { this.callbacks.get(id)?.resolve(result); }

  /** A callback waits for the bridge's answer however long the bridge is away. */
  ask<T>(kind: Callback['kind'], args: Record<string, unknown>, outcome: { signal: AbortSignal; refused: T }): Promise<T> {
    const id = crypto.randomUUID();
    const { signal, refused } = outcome;
    if (signal.aborted) return Promise.resolve(refused);
    return new Promise<T>(resolve => {
      const abort = () => {
        if (!this.callbacks.delete(id)) return;
        resolve(refused);
        this.aborted.set(id, { kind, args });
        const oldest = this.aborted.keys().next().value;
        if (this.aborted.size > rememberedAborts && oldest !== undefined) this.aborted.delete(oldest);
        this.notify('callbackAborted', { id, kind, args });
      };
      const settle = (result: T) => { this.callbacks.delete(id); signal.removeEventListener('abort', abort); resolve(result); };
      this.callbacks.set(id, { kind, args, resolve: settle });
      signal.addEventListener('abort', abort, { once: true });
      this.notify('callback', { id, kind, args });
    });
  }
}
