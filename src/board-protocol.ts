import { boardBearer } from './board-agent-access.js';
import { compileAccess, parseCan } from '@vercel/board/access';
import type { IntegrationBinding } from './board-installations.js';
import type { BoardService } from './board-service.js';
import { SpaceUnavailable, type BoardSpaces } from './board-spaces.js';
import { events, observer, protocolError as error, waitSeconds, type Observe, type Run } from './board-protocol-events.js';
export type { WorkerCall } from './board-protocol-events.js';

type Rule =
  | readonly [method: 'GET', path: RegExp, operation: 'read' | 'lease']
  | readonly [method: 'POST', path: RegExp, operation: 'write' | 'publish' | 'ack' | 'receipt' | 'cancel'];
export type WorkerOperation = Rule[2];
const workerRoutes = [
  ['GET', /^\/(me|channels|actors|messages|threads|tasks|schemas|schedules|events|openapi\.json)?$/, 'read'],
  ['GET', /^\/(messages|posts|attachments|schemas|avatars|tasks\/batch)\/[^/]+$/, 'read'],
  ['POST', /^\/messages$/, 'publish'],
  ['POST', /^\/schedules\/[^/]+\/cancel$/, 'cancel'],
  ['POST', /^\/(channels|tasks|attachments|schemas|schedules)$/, 'write'],
  ['POST', /^\/messages\/[^/]+\/(edit|delete|reactions|labels|typing)$/, 'write'],
  ['POST', /^\/tasks\/(claim|batch)$/, 'write'],
  ['POST', /^\/tasks\/[^/]+\/(claim|renew|release|complete|fail|block|unblock|reopen|assign|needs|cancel)$/, 'write']
] as const satisfies readonly Rule[];
const integrationRoutes = [
  ['GET', /^\/(watchers\/matches|inbox\/[^/]+\/next)$/, 'lease'],
  ['GET', /^\/(watchers|links|inbox\/[^/]+)$/, 'read'],
  ['GET', /^\/sync\/(threads\/[^/]+|find|copies)$/, 'read'],
  ['GET', /^\/messages\/[^/]+\/sync$/, 'read'],
  ['POST', /^\/(watchers\/matches|inbox\/[^/]+)\/[^/]+\/ack$/, 'ack'],
  ['POST', /^\/sync\/receipts$/, 'receipt'],
  ['POST', /^\/(watchers|sync\/imports|inbox\/[^/]+)$/, 'write'],
  ['POST', /^\/messages\/[^/]+\/sync$/, 'write']
] as const satisfies readonly Rule[];
const allRoutes = [...workerRoutes, ...integrationRoutes];
export type WorkerConnection = {
  credential: string;
  id: string;
  channel: string;
  route: string;
  operation: WorkerOperation;
  binding?: Required<IntegrationBinding>;
};
function operationFor(method: string, path: string, integrated: boolean) {
  return (integrated ? allRoutes : workerRoutes).find(([verb, route]) => verb === method && route.test(path))?.[2];
}
const unavailable = () => error(404, 'not_found', 'This Board or channel is unavailable.');
type Binding = { key: string; grant: string; channel: string };
type Route = {
  board: BoardService;
  req: Request;
  url: URL;
  path: string;
  binding: Binding | undefined;
  run: Run;
  observe: Observe;
};

function authenticate(board: BoardService, req: Request, token: string) {
  try {
    const enrollment = board.agentAccess.enrollment(token);
    if (!enrollment) return undefined;
    if (enrollment.role === 'worker') board.presence.seen(enrollment.agent);
    else if (req.method !== 'GET' || req.headers.has('x-discordex-integration')) return undefined;
    return enrollment.agent;
  } catch {
    return undefined;
  }
}

function integration(req: Request): Binding | undefined | null {
  const key = req.headers.get('x-discordex-integration');
  const grant = req.headers.get('x-discordex-grant');
  if ((key === null) !== (grant === null) || (grant !== null && !/^g[1-9][0-9]*$/.test(grant))) return null;
  const channel = req.headers.get('x-discordex-channel') ?? '';
  return key && grant ? { key, grant, channel } : undefined;
}

function copyHeader(from: Headers, to: Headers, name: string) {
  const value = from.get(name);
  if (value !== null) to.set(name, value);
}

function scopedHeaders(req: Request, path: string, binding: Binding | undefined, channel: string) {
  const headers = new Headers();
  for (const name of ['content-type', 'x-board-profile', 'x-board-filename']) copyHeader(req.headers, headers, name);
  const rights = ['read', 'post', 'react', 'label'] as const;
  try {
    if (req.headers.has('x-board-scope'))
      {return error(400, 'invalid_scope', 'Use x-board-can to narrow this connection.');}
    const cap = compileAccess(parseCan(req.headers.get('x-board-can') ?? '*=all'));
    if (binding) {
      copyHeader(req.headers, headers, 'x-board-can');
      if (path.startsWith('/inbox/') && path.split('/')[2] !== binding.key) return unavailable();
    } else headers.set('x-board-can', channel + '=' + rights.filter((r) => cap.can(r, channel)).join(','));
  } catch {
    return error(400, 'invalid_scope', 'The x-board-can header is invalid.');
  }
  return headers;
}

async function poll(r: Route, wait: number, read: () => Promise<Response>, ready: (copy: Response) => Promise<boolean>) {
  const result = await r.observe(wait, r.req.signal, async () => {
    const response = await read();
    return { response, ready: !response.ok || await ready(response.clone()) };
  }, sample => sample.ready);
  return result.response;
}

async function watcherMatches(r: Route) {
  const { url, run } = r;
  const wait = waitSeconds(url.searchParams, 25);
  if (wait === undefined) return error(400, 'invalid_request', 'Use a watcher wait of 0–25 seconds.');
  url.searchParams.set('wait', '0');
  return poll(r, wait, () => run({ query: url.searchParams }), async copy => {
    const { matches }: { matches: unknown[] } = await copy.json();
    return !!matches.length;
  });
}

function openApi(api: { paths: Record<string, Record<string, unknown>> }, integrated: boolean) {
  for (const [p, methods] of Object.entries<Record<string, unknown>>(api.paths)) {
    for (const m of Object.keys(methods))
      {if (!operationFor(m.toUpperCase(), p, integrated) || (p === '/schemas' && m === 'post')) delete methods[m];}
    if (!Object.keys(methods).length) delete api.paths[p];
  }
  return Response.json(api, { headers: { 'cache-control': 'no-store' } });
}

async function readRoute({ url, path, binding, run }: Route) {
  const download = path.startsWith('/attachments/') ? [decodeURIComponent(path.slice('/attachments/'.length))] : [];
  const res = await run({ query: url.searchParams, files: download });
  if (path === '/' && res.ok) {
    const discovery = await res.json();
    // The native public directory lists every registered sync. Each listener serves one audience.
    return Response.json({
      ...discovery,
      sync: binding ? discovery.sync.filter((s: { key: string }) => s.key === binding.key) : []
    });
  }
  if (path !== '/openapi.json' || !res.ok) return res;
  return openApi(await res.json(), !!binding);
}

const isText = (file: unknown): file is string => typeof file === 'string';
const record = (item: unknown): item is Record<string, unknown> => item !== null && typeof item === 'object';
function attachmentIds(data: unknown): unknown[] {
  const tasks = record(data) && Array.isArray(data.tasks) ? data.tasks : [];
  return [data, ...tasks].flatMap((item: unknown) =>
    record(item) && Array.isArray(item.attachments) ? item.attachments : []
  );
}

async function writeRoute(r: Route) {
  const { req, path, run } = r;
  const raw = await req.text();
  let data;
  try {
    data = raw.trim() ? JSON.parse(raw) : {};
  } catch {
    return error(400, 'bad_request', 'Expected JSON.');
  }
  const files = attachmentIds(data);
  if (!files.every(isText)) return error(400, 'bad_request', 'Supply attachment IDs.');
  if (path === '/tasks/claim' && typeof data?.wait === 'number' && data.wait > 0 && data.wait <= 300) {
    const body = JSON.stringify({ ...data, wait: 0 });
    return poll(r, data.wait, () => run({ body }), async copy => {
      const { task }: { task?: unknown } = await copy.json();
      return !!task;
    });
  }
  return run({ body: raw, files, data });
}

async function dispatch(r: Route) {
  const { board, req, url, path, run, observe } = r;
  if (path === '/events') return events(req, url, run, observe);
  if (path === '/watchers/matches') return watcherMatches(r);
  if (req.method === 'GET') return readRoute(r);
  if (path === '/attachments') return board.health.during('uploads',async()=>run({ body: await req.arrayBuffer() }));
  return writeRoute(r);
}

type Connected = { board: BoardService; spaces: BoardSpaces; req: Request; url: URL; id: string; path: string; token: string; agent: string };

async function connect(c: Connected) {
  const { board, spaces, req, id, path, token, agent } = c;
  const binding = integration(req);
  if (binding === null) return unavailable();
  const channel = req.headers.get('x-discordex-channel') ?? '';
  const operation = operationFor(req.method, path, !!binding);
  if (!operation)
    {return error(501, 'not_supported', 'This operation is unavailable on a worker connection.');}
  const headers = scopedHeaders(req, path, binding, channel);
  if (headers instanceof Response) return headers;
  try {
    const connection = { credential: token, id, channel, route: path, operation, binding };
    const init = { method: req.method, headers, signal: req.signal };
    const run: Run = call => spaces.protocol(connection, init, call);
    const observe = observer(
      board,
      ['space:' + id, 'credential:agent:' + agent],
      binding && path === '/watchers/matches' ? () => spaces.integrationDeadline(id, binding.grant) : undefined
    );
    return await dispatch({ board, req, url: c.url, path, binding, run, observe });
  } catch (cause) {
    if (cause instanceof SpaceUnavailable) return unavailable();
    if (req.signal.aborted) return new Response(null, { status: 499 });
    return error(503, 'unavailable', 'The Board service could not finish this request.');
  }
}

export async function boardProtocol(board: BoardService, spaces: BoardSpaces, req: Request): Promise<Response> {
  const url = new URL(req.url);
  const match = /^\/sdk\/([a-f0-9-]{36})(\/.*)$/.exec(url.pathname);
  const [, id, path] = match ?? [];
  if (!id || !path) return unavailable();
  const token = boardBearer(req.headers.get('authorization'));
  if (!token) return error(401, 'unauthorized', 'Supply an enrolled agent credential.');
  const agent = authenticate(board, req, token);
  if (agent === undefined) return unavailable();
  // Board policy mutation belongs to the Board-wide manager session. A worker has only lane rights.
  if (req.method === 'POST' && /^\/grants(?:\/batch|\/[^/]+\/(?:revoke|update))?$/.test(path))
    {return error(403, 'forbidden', 'Changing grants requires Board management rights.');}
  return connect({ board, spaces, req, url, id, path, token, agent });
}
