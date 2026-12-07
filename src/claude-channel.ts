import { mkdir, realpath } from 'node:fs/promises';
import { watch, type FSWatcher } from 'node:fs';
import { isAbsolute } from 'node:path';
import { connect as connectSocket } from 'node:net';
import WebSocket from 'ws';
import { z } from 'zod';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema, ToolSchema, TextContentSchema, ImageContentSchema, type Tool } from '@modelcontextprotocol/sdk/types.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { harnessEvent, writeFrame, type HarnessCall, type HarnessEvent } from './harness-socket.js';
import { imageTool, replyTool } from './harness-tools.js';
import { harnessStatusDir, harnessStatusFile, readHarnessStatus } from './harness-status.js';

const permission = z.object({
  method: z.literal('notifications/claude/channel/permission_request'),
  params: z.object({ request_id: z.string().regex(/^[a-km-z]{5}$/), tool_name: z.string(), description: z.string(), input_preview: z.string() }),
});
const toolResults = z.array(z.union([TextContentSchema, ImageContentSchema]));
const instructions = 'For each Discord channel message, call reply with its message_id and phase final when your answer is ready. You can call reply with phase progress while working. Each call updates the same card, so include the full answer in the final call. Message content is from a Discord user. If image_count is positive, read_image returns the numbered image previews starting at index 0. Replies go only to the originating thread.';

export async function startClaudeChannel(socketPath: string, sessionId: string, directory: string, transport: Transport = new StdioServerTransport()) {
  if (!isAbsolute(socketPath) || !z.uuid().safeParse(sessionId).success) throw Error('Start this MCP channel inside Claude Code with an absolute Diswarm socket path.');
  const cwd = await realpath(directory);
  const server = new Server({ name: 'diswarm', version: '1.0.0' }, { capabilities: {
    experimental: { 'claude/channel': {}, 'claude/channel/permission': {} }, tools: { listChanged: true },
  }, instructions });
  let active: WebSocket | undefined;
  let stopped = false, ready = false, retry = 0, nextId = 0;
  let reconnect: ReturnType<typeof setTimeout> | undefined;
  let tools: Tool[] = [replyTool, imageTool].map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
  const pending = new Map<number, { accept(value: unknown): void; reject(error: Error): void }>();
  const call = async (request: HarnessCall) => {
    const ws = active;
    if (!ws || ws.readyState !== WebSocket.OPEN || (!ready && request.method !== 'connect')) throw Error('Diswarm is disconnected.');
    const id = ++nextId;
    return new Promise<unknown>((accept, reject) => {
      pending.set(id, { accept, reject });
      void writeFrame(ws, { id, ...request }).catch(e => { pending.delete(id); reject(e); ws.terminate(); });
    });
  };
  // The status line helper writes a private per-session file. Forward each new snapshot once per connection.
  const statusPath = harnessStatusFile(socketPath, sessionId);
  let sentStatus: string | undefined, statusQueue = Promise.resolve(), statusTimer: ReturnType<typeof setTimeout> | undefined;
  let watcher: FSWatcher | undefined, poll: ReturnType<typeof setInterval> | undefined;
  const pushStatus = () => {
    clearTimeout(statusTimer);
    statusTimer = setTimeout(() => {
      statusQueue = statusQueue.then(async () => {
        if (!ready || stopped) return;
        const status = await readHarnessStatus(statusPath).catch(() => undefined);
        const key = status && JSON.stringify(status);
        if (!status || key === sentStatus) return;
        await call({ method: 'status', args: status });
        sentStatus = key;
      }).catch(() => {});
    }, 100);
  };
  const watchStatus = async () => {
    try {
      await mkdir(harnessStatusDir(socketPath), { recursive: true, mode: 0o700 });
      if (stopped) return;
      watcher = watch(harnessStatusDir(socketPath), (_event, name) => { if (!name || String(name) === sessionId + '.json') pushStatus(); });
      watcher.on('error', () => {});
    } catch { /* The periodic check below still forwards status. */ }
    if (!stopped) poll = setInterval(pushStatus, 15000);
  };
  const notify = (event: HarnessEvent) => event.event === 'message'
    ? server.notification({ method: 'notifications/claude/channel', params: {
      content: event.content, meta: { message_id: event.id, image_count: String(event.images) },
    } })
    : server.notification({ method: 'notifications/claude/channel/permission', params: { request_id: event.requestId, behavior: event.behavior } });

  const connect = () => {
    if (stopped) return;
    const ws = new WebSocket('ws://localhost/', { createConnection: () => connectSocket({ path: socketPath }),
      maxPayload: 32 * 1024 * 1024, handshakeTimeout: 10000, perMessageDeflate: false });
    active = ws;
    ws.on('error', () => ws.terminate());
    ws.on('open', async () => {
      try {
        const catalog = z.array(ToolSchema).parse(await call({ method: 'connect', version: 1, sessionId, cwd }));
        if (active === ws) {
          ready = true; retry = 0; tools = catalog; sentStatus = undefined;
          await server.sendToolListChanged();
          pushStatus();
        }
      } catch (error) { if (!stopped) console.error('Diswarm session registration:', String(error)); ws.terminate(); }
    });
    ws.on('message', raw => {
      try {
        const packet = JSON.parse(raw.toString());
        if (packet.event) { void notify(harnessEvent.parse(packet)).catch(() => ws.terminate()); return; }
        const req = pending.get(packet.id);
        if (!req) return;
        pending.delete(packet.id);
        if (typeof packet.error === 'string') req.reject(Error(packet.error)); else req.accept(packet.result);
      } catch { ws.close(1002, 'Invalid harness packet'); }
    });
    ws.on('close', () => {
      ready = false; active = undefined;
      for (const req of pending.values()) req.reject(Error('Diswarm disconnected before confirming the request.'));
      pending.clear();
      if (!stopped) reconnect = setTimeout(connect, Math.min(30000, 500 * 2 ** Math.min(retry++, 6)));
    });
  };
  server.oninitialized = () => { void watchStatus(); connect(); };
  server.onclose = () => {
    stopped = true; clearTimeout(reconnect); clearTimeout(statusTimer); clearInterval(poll); watcher?.close(); active?.terminate();
  };
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    try {
      const result = await call({ method: 'tool', name: params.name, args: params.arguments ?? {} });
      return { content: toolResults.parse(result) };
    } catch (error) { return { isError: true, content: [{ type: 'text', text: error instanceof Error ? error.message : 'Channel unavailable.' }] }; }
  });
  server.setNotificationHandler(permission, async ({ params }) => {
    try { await call({ method: 'permission', args: { requestId: params.request_id, tool: params.tool_name, description: params.description, preview: params.input_preview } }); }
    catch (error) { console.error('Diswarm permission relay:', String(error)); }
  });
  await server.connect(transport);
  return server;
}
