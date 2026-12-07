import { createServer } from 'node:http';
import { chmod, lstat, mkdir, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import WebSocket, { WebSocketServer } from 'ws';
import { z } from 'zod';
import type { Bridge } from './bridge.js';
import { configuredHarnesses } from './harness-config.js';
import { harnessPermission, type HarnessDefinition, type HarnessSession } from './harness.js';
import { harnessStatus } from './harness-status.js';

export const harnessSocketPath = (stateDir: string, id: string) => join(stateDir, 'harnesses', id + '.sock');
const identifier = z.string().min(1).max(128);
const method = z.discriminatedUnion('method', [
  z.object({ method: z.literal('connect'), version: z.literal(1), sessionId: identifier, cwd: z.string().max(4096) }),
  z.object({ method: z.literal('tool'), name: identifier, args: z.record(z.string(), z.unknown()) }),
  z.object({ method: z.literal('permission'), args: harnessPermission }),
  z.object({ method: z.literal('status'), args: harnessStatus }),
]);
export type HarnessCall = z.infer<typeof method>;
export const harnessEvent = z.discriminatedUnion('event', [
  z.object({ event: z.literal('message'), id: identifier, content: z.string(), images: z.number().int().nonnegative() }),
  z.object({ event: z.literal('decision'), requestId: identifier, behavior: z.enum(['allow', 'deny']) }),
]);
export type HarnessEvent = z.infer<typeof harnessEvent>;
export function writeFrame(ws: WebSocket, frame: unknown): Promise<void> {
  return new Promise((resolve, reject) => ws.send(JSON.stringify(frame), error => error ? reject(error) : resolve()));
}

export async function listenConfiguredHarnesses(bridge: Bridge) {
  const started = await Promise.allSettled(configuredHarnesses(bridge.config.harnesses).map(h => listenHarness(bridge, h, h.ownerUserId)));
  const stop = async () => {
    const closed = await Promise.allSettled(started.flatMap(s => s.status === 'fulfilled' ? [s.value()] : []));
    const failures = closed.filter(s => s.status === 'rejected');
    if (failures.length) throw new AggregateError(failures.map(f => f.reason), 'Harness shutdown failed');
  };
  const failed = started.find(s => s.status === 'rejected');
  if (failed) { await stop(); throw failed.reason; }
  return stop;
}

export async function listenHarness(bridge: Bridge, definition: HarnessDefinition, owner: string) {
  const unregister = bridge.harnesses.register(definition, owner);
  try {
    const close = await openListener(bridge, definition.id);
    return async () => { try { await close(); } finally { unregister(); } };
  } catch (error) { unregister(); throw error; }
}

async function openListener(bridge: Bridge, provider: string) {
  const sessions = bridge.harnesses;
  const path = harnessSocketPath(bridge.config.stateDir, provider);
  const dir = dirname(path);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const info = await lstat(dir);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077))
    throw Error('The harness socket directory must be private and owned by the bridge user.');
  // The live service owns the state-directory lock. Only its abandoned Unix socket may be removed.
  const previous = await lstat(path).catch((e: NodeJS.ErrnoException) => { if (e.code !== 'ENOENT') throw e; });
  if (previous) {
    if (!previous.isSocket() || previous.uid !== info.uid) throw Error('Unexpected file at the harness socket path.');
    await unlink(path);
  }
  const http = createServer((_req, res) => { res.writeHead(404); res.end(); });
  const peers = new WebSocketServer({ server: http, maxPayload: 1024 * 1024, perMessageDeflate: false });
  peers.on('connection', ws => {
    let session: HarnessSession | undefined;
    ws.on('error', () => ws.terminate());
    ws.on('message', (raw, binary) => {
      let rpc: number;
      let call: HarnessCall;
      try {
        const packet = JSON.parse(raw.toString());
        rpc = z.number().int().positive().parse(packet.id);
        call = method.parse(packet);
        if (binary) throw Error('binary frame');
      } catch { ws.close(1002, 'Invalid harness request'); return; }
      void bridge.serial(async () => {
        if (ws.readyState !== WebSocket.OPEN) return;
        let result: unknown = true;
        try {
          if (call.method === 'connect') {
            if (session) throw Error('Already connected.');
            session = await sessions.connect(provider, call.sessionId, call.cwd, {
              send: input => writeFrame(ws, { event: 'message', ...input } satisfies HarnessEvent),
              decide: (requestId, behavior) => writeFrame(ws, { event: 'decision', requestId, behavior } satisfies HarnessEvent),
            });
            result = sessions.catalog(session);
          } else {
            if (!session) throw Error('Initialize the harness connection first.');
            switch (call.method) {
              case 'tool': result = await sessions.invoke(session, call.name, call.args); break;
              case 'permission': sessions.permission(session, call.args); break;
              case 'status': sessions.status(session, call.args); break;
            }
          }
          await writeFrame(ws, { id: rpc, result });
          if (call.method === 'connect' && session) {
            const binding = bridge.store.binding(session.key);
            if (binding) await sessions.drain(binding);
          }
        } catch (error) {
          if (ws.readyState === WebSocket.OPEN) await writeFrame(ws, { id: rpc, error: error instanceof Error ? error.message : 'Harness request failed.' });
        }
      }).catch(() => ws.terminate());
    });
    ws.on('close', () => { void bridge.serial(async () => { if (session) sessions.disconnect(session); }).catch(() => {}); });
  });
  await new Promise<void>((resolve, reject) => {
    http.once('error', reject);
    http.listen(path, () => { http.off('error', reject); resolve(); });
  });
  try { await chmod(path, 0o600); } catch (e) { http.close(); throw e; }
  return async () => {
    for (const ws of peers.clients) ws.terminate();
    await Promise.all([
      new Promise<void>((resolve, reject) => peers.close(e => e ? reject(e) : resolve())),
      new Promise<void>((resolve, reject) => http.close(e => e ? reject(e) : resolve())),
    ]);
    await bridge.serial(async () => {});
  };
}
