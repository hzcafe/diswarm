import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { forum } from './forum.js';

export function slowDaemon(dir: string) {
  const started = Promise.withResolvers<void>();
  const interrupts: unknown[] = [];
  const socket = join(dir, 'app-server-control');
  mkdirSync(socket);
  const server = Bun.serve({
    unix: join(socket, 'app-server-control.sock'),
    fetch(req, service) {
      return service.upgrade(req) ? undefined : new Response('WebSocket required', { status: 400 });
    },
    websocket: { message(ws, raw) {
      const { id, method, params } = JSON.parse(String(raw));
      if (method === 'initialized') return;
      const result = method === 'thread/start' ? {
        ...params, thread: { id: 'ephemeral', cwd: params.cwd, ephemeral: true },
        activePermissionProfile: { id: params.permissions }, sandbox: { type: 'readOnly', networkAccess: false }
      } : method === 'turn/start' ? { turn: { id: 'running' } } : {};
      if (method === 'turn/interrupt') interrupts.push(params);
      ws.send(JSON.stringify({ id, result }));
      if (method === 'turn/start') started.resolve();
    } }
  });
  return { started: started.promise, interrupts, async [Symbol.asyncDispose]() { await server.stop(true); } };
}

export function offlineWorker(dir: string, state: object, args: string[]) {
  const token = join(dir, 'bot-token'); const remote = join(dir, 'discord.json');
  writeFileSync(token, 'fixture-worker', { mode: 0o600 });
  writeFileSync(remote, JSON.stringify(state));
  const offline = join(import.meta.dir, '../no-network.ts');
  const preload = join(import.meta.dir, 'forum-restart.ts');
  const cli = join(import.meta.dir, '../../src/cli.ts');
  const child = Bun.spawn([process.execPath, '--preload', offline, '--preload', preload, cli, 'agent', ...args], {
    cwd: dir, env: { PATH: process.env.PATH, HOME: dir, CODEX_HOME: dir, TMPDIR: dir,
      DISWARM_AGENT_FORUM_ID: forum, DISWARM_AGENT_TOKEN_FILE: token }, timeout: 16000, stdout: 'pipe', stderr: 'pipe'
  });
  return { child, remote };
}
