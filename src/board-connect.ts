import { randomBytes, randomUUID } from 'node:crypto';
import { constants } from 'node:os';
import { parseArgs } from 'node:util';
import { agentCredential, boardSocketRequest, socketPath } from './board-service.js';

export const connectUsage =
  'diswarm board connect BOARD CHANNEL --credential-file PATH [--integration KEY] -- PROGRAM [ARG ...]';
const forwardHeaders = [
  'accept',
  'content-type',
  'last-event-id',
  'x-board-profile',
  'x-board-filename',
  'x-board-can',
  'x-board-scope'
];
export async function openBoardConnection(
  dir: string,
  board: string,
  channel: string,
  keyFile: string,
  integration?: string
) {
  const credential = await agentCredential(keyFile, false);
  const location = await boardSocketRequest(dir, credential, {
    args: integration
      ? ['space', 'integration-access', board, channel, integration]
      : ['space', 'access', board, channel],
    profile: 'worker',
    request: randomUUID()
  });
  const { boardId: id, grant } = await location.json();
  if (integration && typeof grant !== 'string') throw new Error('Missing integration grant.');
  if (typeof id !== 'string') throw new Error('The Board service does not support worker connections.');
  const token = randomBytes(32).toString('base64url');
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    idleTimeout: 0,
    maxRequestBodySize: 4 * 1024 * 1024,
    async fetch(req): Promise<Response> {
      const target = new URL(req.url);
      if (
        target.host !== server.url.host ||
        (req.headers.has('origin') && req.headers.get('origin') !== server.url.origin)
      )
        return new Response(null, { status: 403 });
      if (target.pathname !== '/api/board' && !target.pathname.startsWith('/api/board/'))
        return new Response(null, { status: 404 });
      const path = target.pathname.slice('/api/board'.length) || '/';
      const discovery = req.method === 'GET' && path === '/';
      if (!discovery && req.headers.get('authorization') !== 'Bearer ' + token)
        return Response.json(
          { error: { code: 'unauthorized', message: 'Supply the connection bearer token.' } },
          { status: 401 }
        );
      const headers = new Headers({ authorization: 'Bearer ' + credential, 'x-discordex-channel': channel });
      if (integration) {
        headers.set('x-discordex-integration', integration);
        headers.set('x-discordex-grant', grant);
      }
      for (const name of forwardHeaders) if (req.headers.has(name)) headers.set(name, req.headers.get(name)!);
      try {
        const response = await fetch('http://localhost/sdk/' + id + path + target.search, {
          unix: socketPath(dir),
          method: req.method,
          headers,
          body: req.body,
          signal: req.signal,
          timeout: false,
          redirect: 'error'
        });
        if (discovery && response.ok) {
          const base = String(new URL('/api/board', server.url));
          const info = await response.json();
          return Response.json(
            {
              ...info,
              url: base,
              audience: base,
              sync: req.headers.get('authorization') === 'Bearer ' + token ? info.sync : []
            },
            { headers: { 'cache-control': 'no-store' } }
          );
        }
        return response;
      } catch {
        return Response.json(
          { error: { code: 'unavailable', message: 'The local Board service is unavailable.' } },
          { status: 503 }
        );
      }
    }
  });
  return { url: String(new URL('/api/board', server.url)), token, close: () => server.stop(true) };
}

export async function runBoardConnection(dir: string, args: string[]) {
  const split = args.indexOf('--');
  if (split < 0 || split + 1 >= args.length) throw new Error(connectUsage);
  const { positionals, values } = parseArgs({
    args: args.slice(0, split),
    allowPositionals: true,
    options: { 'credential-file': { type: 'string' }, integration: { type: 'string' } }
  });
  if (positionals.length !== 2 || !values['credential-file']) throw new Error(connectUsage);
  const connection = await openBoardConnection(
    dir,
    positionals[0]!,
    positionals[1]!,
    values['credential-file'],
    values.integration
  );
  try {
    const env: NodeJS.ProcessEnv = { BOARD_URL: connection.url, BOARD_TOKEN: connection.token };
    for (const name of ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TERM', 'TMPDIR'])
      if (process.env[name] !== undefined) env[name] = process.env[name];
    const child = Bun.spawn(args.slice(split + 1), { env, stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' });
    const stop = (signal: NodeJS.Signals) => child.kill(signal);
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    try {
      const code = await child.exited;
      const signal = child.signalCode;
      return signal ? 128 + (typeof signal === 'number' ? signal : constants.signals[signal]) : code;
    } finally {
      process.removeListener('SIGINT', stop);
      process.removeListener('SIGTERM', stop);
    }
  } finally {
    await connection.close();
  }
}
