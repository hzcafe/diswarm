import { randomBytes, randomUUID } from 'node:crypto';
import { constants } from 'node:os';
import { parseArgs } from 'node:util';
import { agentCredential, boardSocketRequest, socketPath } from './board-service.js';
import { connectUsage } from './board-usage.js';

export { connectUsage };

const forwardHeaders = [
  'accept',
  'content-type',
  'last-event-id',
  'x-board-profile',
  'x-board-filename',
  'x-board-can',
  'x-board-scope'
];

export interface BoardConnectionTarget { board: string; channel: string; keyFile: string; integration?: string }
interface Proxy {
  dir: string;
  id: string;
  channel: string;
  credential: string;
  integration?: { name: string; grant: string };
  token: string;
}
type Server = ReturnType<typeof Bun.serve>;

const unauthorized = () => Response.json(
  { error: { code: 'unauthorized', message: 'Supply the connection bearer token.' } },
  { status: 401 }
);
const unavailable = () => Response.json(
  { error: { code: 'unavailable', message: 'The local Board service is unavailable.' } },
  { status: 503 }
);

/** A request from another origin or outside the Board API gets no further than this. */
function refusal(req: Request, target: URL, server: Server) {
  if (target.host !== server.url.host || (req.headers.has('origin') && req.headers.get('origin') !== server.url.origin))
    {return new Response(null, { status: 403 });}
  if (target.pathname !== '/api/board' && !target.pathname.startsWith('/api/board/'))
    {return new Response(null, { status: 404 });}
  return undefined;
}

function upstreamHeaders({ credential, channel, integration }: Proxy, req: Request) {
  const headers = new Headers({ authorization: 'Bearer ' + credential, 'x-discordex-channel': channel });
  if (integration) {
    headers.set('x-discordex-integration', integration.name);
    headers.set('x-discordex-grant', integration.grant);
  }
  for (const name of forwardHeaders) {
    const value = req.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  return headers;
}

async function discovery(proxy: Proxy, req: Request, response: Response, server: Server) {
  const base = String(new URL('/api/board', server.url));
  const info = await response.json();
  return Response.json(
    {
      ...info,
      url: base,
      audience: base,
      sync: req.headers.get('authorization') === 'Bearer ' + proxy.token ? info.sync : []
    },
    { headers: { 'cache-control': 'no-store' } }
  );
}

async function forward(proxy: Proxy, req: Request, server: Server): Promise<Response> {
  const target = new URL(req.url);
  const refused = refusal(req, target, server);
  if (refused) return refused;
  const path = target.pathname.slice('/api/board'.length) || '/';
  const discovering = req.method === 'GET' && path === '/';
  if (!discovering && req.headers.get('authorization') !== 'Bearer ' + proxy.token) return unauthorized();
  const headers = upstreamHeaders(proxy, req);
  try {
    const response = await fetch('http://localhost/sdk/' + proxy.id + path + target.search, {
      unix: socketPath(proxy.dir),
      method: req.method,
      headers,
      body: req.body,
      signal: req.signal,
      timeout: false,
      redirect: 'error'
    });
    return discovering && response.ok ? await discovery(proxy, req, response, server) : response;
  } catch {
    return unavailable();
  }
}

async function locate(dir: string, credential: string, { board, channel, integration }: BoardConnectionTarget) {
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
  return { id, integration: integration ? { name: integration, grant } : undefined };
}

export async function connectBoard(dir: string, target: BoardConnectionTarget) {
  const credential = await agentCredential(target.keyFile, false);
  const { id, integration } = await locate(dir, credential, target);
  const token = randomBytes(32).toString('base64url');
  const proxy: Proxy = { dir, id, channel: target.channel, credential, integration, token };
  const server: Server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    idleTimeout: 0,
    maxRequestBodySize: 4 * 1024 * 1024,
    fetch: (req) => forward(proxy, req, server)
  });
  return { url: String(new URL('/api/board', server.url)), token, close: () => server.stop(true) };
}

export function openBoardConnection(dir: string, board: string, channel: string, keyFile: string) {
  return connectBoard(dir, { board, channel, keyFile });
}

function connectionTarget(args: string[]): BoardConnectionTarget {
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: { 'credential-file': { type: 'string' }, integration: { type: 'string' } }
  });
  const [board, channel] = positionals;
  const keyFile = values['credential-file'];
  if (positionals.length !== 2 || board === undefined || channel === undefined || !keyFile) throw new Error(connectUsage);
  return { board, channel, keyFile, integration: values.integration };
}

export async function runBoardConnection(dir: string, args: string[]) {
  const split = args.indexOf('--');
  if (split < 0 || split + 1 >= args.length) throw new Error(connectUsage);
  const connection = await connectBoard(dir, connectionTarget(args.slice(0, split)));
  try {
    const env: NodeJS.ProcessEnv = { BOARD_URL: connection.url, BOARD_TOKEN: connection.token };
    for (const name of ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TERM', 'TMPDIR'])
      {if (process.env[name] !== undefined) env[name] = process.env[name];}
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
