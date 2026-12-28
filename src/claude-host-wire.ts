import { join } from 'node:path';
import type { Socket } from 'node:net';
import { withDeadline } from './deadline.js';
import { RpcError } from './codex.js';
import { rpcPacket, type Packet, type RequestId, type RpcNotification } from './types.js';

/** The fields of a request or notification, as they come off the wire. */
export type Params = NonNullable<RpcNotification['params']>;

const stalledBytes = 64 * 1024 * 1024;

export function claudeHostSocket(stateDir: string): string { return join(stateDir, 'claude-host.sock'); }

export interface WireHandlers {
  request?(method: string, params: Params): Promise<unknown>;
  notification?(method: string, params: Params): void;
  closed?(): void;
}

function failure(error: unknown) {
  return { code: error instanceof RpcError ? error.code : -32000, message: error instanceof Error ? error.message : String(error) };
}

/** Newline-delimited JSON-RPC over one unix socket connection, in the shape the Codex daemon speaks. */
export class Wire {
  private buffer = '';
  private sequence = 0;
  private readonly pending = new Map<RequestId, Pick<PromiseWithResolvers<unknown>, 'resolve' | 'reject'>>();
  private open = true;

  constructor(private readonly socket: Socket, private readonly handlers: WireHandlers, private readonly timeoutMs = 15_000) {
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => this.read(chunk));
    socket.on('close', () => this.closed());
    // A failed socket closes next, which settles everything.
    socket.on('error', () => {});
  }

  get connected(): boolean { return this.open && !this.socket.destroyed; }

  private read(chunk: string): void {
    this.buffer += chunk;
    for (let end = this.buffer.indexOf('\n'); end >= 0; end = this.buffer.indexOf('\n')) {
      const line = this.buffer.slice(0, end);
      this.buffer = this.buffer.slice(end + 1);
      if (line.trim()) this.receive(line);
    }
  }
  private receive(line: string): void {
    let packet: Packet;
    try { packet = rpcPacket.parse(JSON.parse(line)); } catch { this.socket.destroy(); return; }
    if (packet.method === undefined) {
      const waiting = this.pending.get(packet.id);
      this.pending.delete(packet.id);
      if (packet.error) waiting?.reject(new RpcError(packet.error.code, packet.error.message));
      else waiting?.resolve(packet.result);
    } else if (packet.id === undefined) this.handlers.notification?.(packet.method, packet.params ?? {});
    else void this.answer(packet.id, packet.method, packet.params ?? {});
  }
  private async answer(id: RequestId, method: string, params: Params): Promise<void> {
    try {
      if (!this.handlers.request) throw new RpcError(-32601, 'This end takes no requests.');
      this.write({ id, result: (await this.handlers.request(method, params)) ?? null });
    } catch (error) { this.write({ id, error: failure(error) }); }
  }
  private write(packet: object): boolean {
    if (!this.connected) return false;
    // A peer that stopped reading would otherwise make this process hold everything sent to it. It reconnects and replays instead.
    if (this.socket.writableLength > stalledBytes) { this.socket.destroy(); return false; }
    this.socket.write(JSON.stringify(packet) + '\n');
    return true;
  }

  notify(method: string, params: Record<string, unknown>): void { this.write({ method, params }); }
  request<T>(method: string, params: Record<string, unknown>): Promise<T>;
  request(method: string, params: Record<string, unknown>): Promise<unknown> {
    const id = ++this.sequence;
    const waiting = Promise.withResolvers<unknown>();
    this.pending.set(id, waiting);
    if (!this.write({ id, method, params })) waiting.reject(new Error('The Claude host connection is closed.'));
    return withDeadline(waiting.promise, this.timeoutMs, `Claude host ${method} timed out; outcome may be unknown`).finally(() => this.pending.delete(id));
  }
  close(): void { this.socket.destroy(); }

  private closed(): void {
    if (!this.open) return;
    this.open = false;
    for (const waiting of this.pending.values()) waiting.reject(new Error('The Claude host connection closed; outcome may be unknown.'));
    this.pending.clear();
    this.handlers.closed?.();
  }
}
