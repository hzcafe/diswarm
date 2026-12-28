import { chmod, rm } from 'node:fs/promises';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import type { CanUseTool, OnElicitation, Options, PermissionResult, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { SessionQuery } from './claude-sdk-port.js';
import { RpcError } from './codex.js';
import { Wire, type Params } from './claude-host-wire.js';
import { Hosted } from './claude-host-session.js';

export type StartQuery = (prompt: AsyncIterable<SDKUserMessage>, options: Options) => Promise<SessionQuery>;
type Arg = Params[string];

/** The `Query` controls a bridge may call through the host. Anything else is refused. */
const controls = {
  interrupt: q => q.interrupt(),
  setModel: (q, model: Arg) => q.setModel(model),
  setPermissionMode: (q, mode: Arg) => q.setPermissionMode(mode),
  applyFlagSettings: (q, settings: Arg) => q.applyFlagSettings(settings),
  supportedModels: q => q.supportedModels(),
  supportedCommands: q => q.supportedCommands(),
  getContextUsage: q => q.getContextUsage(),
  usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: (q, options: Arg) => {
    const usage = q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
    if (!usage) throw new RpcError(-32601, 'This Claude Code has no live usage query.');
    return usage.call(q, options);
  },
  close: q => q.close(),
} satisfies Record<string, (query: SessionQuery, arg: Arg) => unknown>;
const isControl = (method: unknown): method is keyof typeof controls => typeof method === 'string' && Object.hasOwn(controls, method);

function answers(path: string): Promise<boolean> {
  return new Promise(resolve => {
    const probe = createConnection(path);
    probe.once('connect', () => { probe.destroy(); resolve(true); });
    probe.once('error', () => resolve(false));
  });
}

/**
 * Runs Agent SDK queries for a bridge in a process of their own, so a turn outlives a bridge restart.
 * It holds no Diswarm logic: the bridge decides everything, and the host keeps each query and its recent events.
 */
export class QueryHost {
  private readonly sessions = new Map<string, Hosted>();
  private readonly wires = new Set<Wire>();
  private server?: Server;

  constructor(private readonly start: StartQuery, private readonly log: (text: string) => void = console.error) {}

  async listen(path: string): Promise<void> {
    // Only a socket nobody answers on is left over from a host that stopped.
    if (await answers(path)) throw new Error('Another Claude host is listening on ' + path + '.');
    await rm(path, { force: true });
    const server = createServer(socket => this.accept(socket));
    this.server = server;
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(path, resolve); });
    await chmod(path, 0o600);
  }
  async close(): Promise<void> {
    for (const session of this.sessions.values()) { try { session.query?.close(); } catch { /* Already closed. */ } }
    for (const wire of this.wires) wire.close();
    const server = this.server;
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
  }
  keys(): string[] { return [...this.sessions.keys()]; }
  retained(key: string): number { return this.sessions.get(key)?.events.length ?? 0; }

  private accept(socket: Socket): void {
    const wire: Wire = new Wire(socket, {
      request: (method, params) => this.handle(wire, method, params),
      closed: () => {
        this.wires.delete(wire);
        for (const session of this.sessions.values()) if (session.subscriber === wire) session.subscriber = undefined;
      },
    });
    this.wires.add(wire);
  }
  private session(key: Arg): Hosted {
    const session = typeof key === 'string' ? this.sessions.get(key) : undefined;
    if (!session) throw new RpcError(-32602, 'The Claude host runs no query for this session.');
    return session;
  }
  private async handle(wire: Wire, method: string, params: Params): Promise<unknown> {
    if (method === 'list') return { keys: this.keys() };
    if (method === 'open') return this.open(params.key, params.options);
    const session = this.session(params.key);
    if (method === 'send') session.send(params.message);
    else if (method === 'call') return this.call(session, params.method, params.args);
    else if (method === 'answer') session.answer(String(params.id), params.result);
    else if (method === 'attach') return session.attach(wire, Number(params.after) || 0);
    else if (method === 'ack') session.ack(Number(params.seq));
    else throw new RpcError(-32601, 'Unknown method ' + method);
    return {};
  }
  private call(session: Hosted, method: Arg, args: Arg): unknown {
    if (!isControl(method)) throw new RpcError(-32601, 'The Claude host does not relay ' + String(method) + '.');
    if (!session.query) throw new RpcError(-32602, 'The Claude session is still starting.');
    const arg: Arg = Array.isArray(args) ? args[0] : undefined;
    if (method === 'close') {
      // The bridge has let this query go, so a new one for the key starts afresh while this one winds down.
      this.sessions.delete(session.key);
      session.subscriber = undefined;
    }
    return controls[method](session.query, arg);
  }

  private async open(key: Arg, options: Arg): Promise<{ attached: boolean }> {
    if (typeof key !== 'string' || !key) throw new RpcError(-32602, 'A session key is required.');
    if (this.sessions.has(key)) return { attached: true };
    const session = new Hosted(key);
    this.sessions.set(key, session);
    const canUseTool: CanUseTool = (tool, input, { signal, ...rest }) =>
      session.ask<PermissionResult>('canUseTool', { tool, input, options: rest }, { signal, refused: { behavior: 'deny', message: 'The request was cancelled.' } });
    const onElicitation: OnElicitation = (request, { signal, ...rest }) =>
      session.ask('onElicitation', { request, options: rest }, { signal, refused: { action: 'cancel' } });
    try { session.query = await this.start(session.inbox, { ...options, canUseTool, onElicitation }); }
    catch (error) { this.sessions.delete(key); throw error; }
    void this.pump(session, session.query);
    return { attached: false };
  }
  private async pump(session: Hosted, query: SessionQuery): Promise<void> {
    let error: string | undefined;
    try { for await (const message of query) session.record(message); }
    catch (failure) { error = failure instanceof Error ? failure.message : String(failure); this.log('Claude host query ' + session.key + ': ' + error); }
    if (this.sessions.get(session.key) === session) this.sessions.delete(session.key);
    session.inbox.close();
    session.notify('ended', error === undefined ? {} : { error });
  }
}

/** `diswarm claude-host`: serve the configured Claude Code on `<stateDir>/claude-host.sock` until stopped. */
export async function runClaudeHost(): Promise<void> {
  const { readConfig } = await import('./config.js');
  const { claudeSdkModule } = await import('./claude-query.js');
  const { claudeHostSocket } = await import('./claude-host-wire.js');
  const config = await readConfig();
  const settings = config.harnesses?.claudeSdk;
  if (!settings) throw new Error('Configure harnesses.claudeSdk to run the Claude host.');
  const sdk = claudeSdkModule(settings.executable);
  const host = new QueryHost((prompt, options) => sdk.query(prompt, options));
  const path = claudeHostSocket(config.stateDir);
  await host.listen(path);
  console.log('Diswarm Claude host listening on ' + path);
  const { promise, resolve } = Promise.withResolvers<void>();
  process.once('SIGINT', resolve);
  process.once('SIGTERM', resolve);
  await promise;
  await host.close();
}
