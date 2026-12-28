import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodexClient, RpcError } from '../src/codex.js';

type Packet = { id?: unknown; method?: string; result?: unknown; error?: unknown; params?: { capabilities?: { extensions?: unknown }; questions?: unknown } | null };

async function waitUntil(done: () => boolean, deadline = Infinity) {
  while (!done() && Date.now() < deadline) await Bun.sleep(1);
}

test('Bun client speaks WebSocket RPC over a Unix socket, including server requests and errors', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'discordex-rpc-')); const path = join(dir, 'codex.sock');
  const received: Packet[] = [];
  const server = Bun.serve({ unix: path,
    fetch(req, srv) { return srv.upgrade(req) ? undefined : new Response('WebSocket required', { status: 400 }); },
    websocket: { message(ws, raw) {
      const packet = JSON.parse(String(raw)); received.push(packet);
      if (packet.method === 'initialize') ws.send(JSON.stringify({ id: packet.id, result: { userAgent: 'test' } }));
      else if (packet.method === 'thread/loaded/list') {
        ws.send(JSON.stringify({ method: 'turn/started', params: { threadId: 't1' } }));
        ws.send(JSON.stringify({ method: 'extension/status', params: { questions: ['provider-specific payload'] } }));
        ws.send(JSON.stringify({ id: 'approval', method: 'item/commandExecution/requestApproval', params: { threadId: 't1' } }));
        ws.send(JSON.stringify({ id: packet.id, result: { data: ['t1'] } }));
      } else if (packet.method === 'bad') ws.send(JSON.stringify({ id: packet.id, error: { code: -32601, message: 'Unknown method' } }));
    } },
  });
  const client = new CodexClient(path, 1000);
  const notifications: Packet[] = []; const requests: Packet[] = [];
  client.on('notification', p => notifications.push(p)); client.on('serverRequest', p => requests.push(p));
  try {
    const ready = new Promise<void>(resolve => client.once('ready', resolve)); client.start(); await ready;
    expect(await client.request('thread/loaded/list')).toEqual({ data: ['t1'] });
    expect(received.slice(0, 3).map(p => p.method)).toEqual(['initialize', 'initialized', 'thread/loaded/list']);
    expect(received[0]?.params?.capabilities?.extensions).toEqual({ 'openai/form': {}, 'openai/elicitation': { form: {} } });
    expect(notifications.map(p => p.method)).toEqual(['turn/started', 'extension/status']);
    expect(notifications[1]?.params?.questions).toEqual(['provider-specific payload']);
    expect(requests[0]?.id).toBe('approval');
    await client.respond('approval', { decision: 'decline' });
    await client.respond('unsupported', undefined, { code: -32601, message: 'Unsupported request' });
    await expect(client.request('bad')).rejects.toBeInstanceOf(RpcError);
    await expect(client.request('never-replied')).rejects.toThrow('outcome may be unknown');
    expect(received.find(p => p.id === 'approval')?.result).toEqual({ decision: 'decline' });
    expect(received.find(p => p.id === 'unsupported')).toEqual({ id: 'unsupported', error: { code: -32601, message: 'Unsupported request' } });
  } finally { client.stop(); await server.stop(true); rmSync(dir, { recursive: true, force: true }); }
});

test.each(['null', 'missing result', 'mixed reply', 'mixed request', 'invalid ID'] as const)('malformed RPC envelope closes the socket: %s', async shape => {
  const dir = mkdtempSync(join(tmpdir(), 'diswarm-rpc-envelope-'));
  const path = join(dir, 'codex.sock');
  const closed = Promise.withResolvers<number>();
  const server = Bun.serve({ unix: path,
    fetch(req, srv) { return srv.upgrade(req) ? undefined : new Response(null, { status: 400 }); },
    websocket: {
      close(_ws, code) { closed.resolve(code); },
      message(ws, raw) {
        const { id, method } = JSON.parse(String(raw));
        if (method === 'initialize') ws.send(JSON.stringify({ id, result: null }));
        if (method === 'bad') {ws.send(JSON.stringify({
          'null': null, 'missing result': { id }, 'mixed reply': { id, result: true, error: { code: 1, message: 'bad' } },
          'mixed request': { id, method: 'approval', result: true }, 'invalid ID': { id: false, method: 'approval' },
        }[shape]));}
      },
    },
  });
  const client = new CodexClient(path, 1000);
  const callbacks: unknown[] = [];
  client.on('serverRequest', p => callbacks.push(p)).on('notification', p => callbacks.push(p));
  try {
    const ready = new Promise<void>(resolve => client.once('ready', resolve));
    client.start();
    await ready;
    await expect(client.request('bad')).rejects.toThrow('disconnected');
    expect(await closed.promise).toBe(1002);
    expect(callbacks).toHaveLength(0);
  } finally { client.stop(); await server.stop(true); rmSync(dir, { recursive: true, force: true }); }
});

test('disconnect rejects in-flight RPCs and reconnects with a new approval epoch', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'discordex-reconnect-')); const path = join(dir, 'codex.sock');
  let initializations = 0;
  const server = Bun.serve({ unix: path,
    fetch(req, srv) { return srv.upgrade(req) ? undefined : new Response('Upgrade required', { status: 400 }); },
    websocket: { message(ws, raw) {
      const packet = JSON.parse(String(raw));
      if (packet.method === 'initialize') { initializations++; ws.send(JSON.stringify({ id: packet.id, result: {} })); }
      if (packet.method === 'drop') ws.close();
    } },
  });
  const client = new CodexClient(path, 1000);
  try {
    const first = new Promise<void>(resolve => client.once('ready', resolve)); client.start(); await first;
    const oldEpoch = client.epoch;
    const again = new Promise<void>(resolve => client.once('ready', resolve));
    await expect(client.request('drop')).rejects.toThrow('outcome may be unknown');
    await again;
    expect(initializations).toBe(2);
    expect(client.epoch).not.toBe(oldEpoch);
    expect(client.connected).toBe(true);
  } finally { client.stop(); await server.stop(true); rmSync(dir, { recursive: true, force: true }); }
});

test('immediate stop/start retires the old socket and rejects its pending RPCs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'discordex-restart-')); const path = join(dir, 'codex.sock');
  let initializations = 0; let activeSockets = 0; let requests = 0; let disconnections = 0;
  const server = Bun.serve({ unix: path,
    fetch(req, srv) { return srv.upgrade(req) ? undefined : new Response('Upgrade required', { status: 400 }); },
    websocket: {
      open() { activeSockets++; }, close() { activeSockets--; },
      message(ws, raw) {
        const packet = JSON.parse(String(raw));
        if (packet.method === 'initialize') { initializations++; ws.send(JSON.stringify({ id: packet.id, result: {} })); }
        else if (packet.method === 'pending') requests++;
        else if (packet.method === 'echo') ws.send(JSON.stringify({ id: packet.id, result: 'replacement' }));
      },
    },
  });
  const client = new CodexClient(path, 3000);
  client.on('disconnected', () => disconnections++);
  try {
    const first = new Promise<void>(resolve => client.once('ready', resolve)); client.start(); await first;
    const oldEpoch = client.epoch;
    const pending = client.request('pending').catch(error => error);
    await waitUntil(() => requests > 0);
    const again = new Promise<void>(resolve => client.once('ready', resolve));
    client.stop(); client.start();
    expect(await pending).toEqual(new Error('Codex disconnected; request outcome may be unknown'));
    await again;
    expect(client.epoch).not.toBe(oldEpoch);
    // The former socket's close would otherwise schedule a third connection in 500–750 ms.
    await Bun.sleep(1000);
    expect(initializations).toBe(2);
    expect(activeSockets).toBe(1);
    expect(disconnections).toBe(1);
    expect(client.connected).toBe(true);
    expect(await client.request('echo')).toBe('replacement');
    const finalPending = client.request('pending').catch(error => error);
    client.stop();
    expect(await finalPending).toEqual(new Error('Codex disconnected; request outcome may be unknown'));
    expect(client.connected).toBe(false);
    expect(disconnections).toBe(2);
    const deadline = Date.now() + 1000;
    await waitUntil(() => !activeSockets, deadline);
    expect(activeSockets).toBe(0);
  } finally { client.stop(); await server.stop(true); rmSync(dir, { recursive: true, force: true }); }
});

test.each(['error', 'timeout'])('approval write %s retires the socket and obtains a fresh epoch without replaying the decision', async failure => {
  const dir = mkdtempSync(join(tmpdir(), 'discordex-approval-write-')); const path = join(dir, 'codex.sock');
  let decisions = 0;
  const server = Bun.serve({ unix: path,
    fetch(req, srv) { return srv.upgrade(req) ? undefined : new Response('Upgrade required', { status: 400 }); },
    websocket: { message(ws, raw) {
      const packet = JSON.parse(String(raw));
      if (packet.method === 'initialize') ws.send(JSON.stringify({ id: packet.id, result: {} }));
      if (packet.id === 'approval') decisions++;
    } },
  });
  const client = new CodexClient(path, 200);
  try {
    const first = new Promise<void>(resolve => client.once('ready', resolve)); client.start(); await first;
    const epoch = client.epoch;
    const socket: { send: unknown } | undefined = client['socket'];
    if (!socket) throw new Error('The client has no socket');
    socket.send = (_data: string, callback: (error?: Error) => void) => { if (failure === 'error') callback(new Error('write failed')); };
    const ready = new Promise<void>(resolve => client.once('ready', resolve));
    await expect(client.respond('approval', { decision: 'accept' })).rejects.toThrow(failure === 'error' ? 'write failed' : 'outcome may be unknown');
    await ready;
    expect(client.epoch).not.toBe(epoch);
    expect(client.connected).toBe(true);
    expect(decisions).toBe(0);
  } finally { client.stop(); await server.stop(true); rmSync(dir, { recursive: true, force: true }); }
});
