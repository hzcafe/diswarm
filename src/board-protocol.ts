import { boardBearer } from './board-agent-access.js';
import { compileAccess, parseCan } from '@vercel/board/access';
import type { EventsPage } from '@vercel/board';
import type { IntegrationBinding } from './board-installations.js';
import type { BoardService } from './board-service.js';
import { SpaceUnavailable, type BoardSpaces } from './board-spaces.js';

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
const error = (status: number, code: string, message: string) =>
  Response.json({ error: { code, message } }, { status, headers: { 'cache-control': 'no-store' } });
const unavailable = () => error(404, 'not_found', 'This Board or channel is unavailable.');

export type WorkerCall =
  | { query: URLSearchParams; files?: string[]; body?: never; data?: never }
  | { body: string; data?: Record<string, unknown>; files?: string[]; query?: never }
  | { body: ArrayBuffer; data?: never; files?: never; query?: never };
type Run = (call: WorkerCall) => Promise<Response>;
type Observe = <T>(
  wait: number,
  signal: AbortSignal,
  read: () => Promise<T>,
  ready: (result: T) => boolean
) => Promise<T>;
function observer(board: BoardService, keys: string[], deadline?: () => number | null | undefined): Observe {
  return async (wait, signal, read, ready) => {
    const until = Date.now() + wait * 1000;
    // Discord membership and native lease expiry can change without a local commit notification.
    // The deadline is also an authorization check, including for an otherwise idle feed.
    while (Date.now() < until) {
      const wakeAt = Math.min(until, Date.now() + 15_000, deadline?.() ?? Infinity);
      const tick = AbortSignal.timeout(Math.max(1, wakeAt - Date.now()));
      try {
        const outcome = await board.watch(keys, AbortSignal.any([signal, tick]), async () => {
          const result = await read();
          if (ready(result)) return { ready: true as const, result };
          // An ACK from another request can introduce a retry earlier than this timer.
          if ((deadline?.() ?? Infinity) < wakeAt) return { ready: false as const };
        });
        if (outcome.ready) return outcome.result;
      } catch (cause) {
        if (!tick.aborted || signal.aborted) throw cause;
      }
    }
    signal.throwIfAborted();
    return read();
  };
}

function waitSeconds(query: URLSearchParams, maximum: number) {
  const values = query.getAll('wait'); const seconds = Number(values[0] ?? 0);
  return values.length <= 1 && seconds >= 0 && seconds <= maximum ? seconds : undefined;
}

async function events(req: Request, url: URL, run: Run, observe: Observe) {
  const query = new URLSearchParams(url.search);
  const last = req.headers.get('last-event-id');
  if (!query.has('after') && last && last.length <= 128) {
    query.set('after', last);
    query.delete('last');
  }
  const wait = waitSeconds(query, 300);
  if (wait === undefined || (query.has('wait') && query.has('last')))
    {return error(400, 'invalid_request', 'Use a wait of 0–300 seconds. Read the newest events with last alone.');}
  query.delete('wait');
  const next = async (seconds: number, signal: AbortSignal) => {
    const startingAfter = query.get('after');
    return observe(
      seconds,
      signal,
      async () => {
        const result = await run({ query });
        if (!result.ok) return { response: result };
        const page = (await result.json()) as EventsPage;
        query.delete('last');
        query.set('after', page.cursor);
        return { page };
      },
      (r) => !!r.response || !!r.page?.events.length || (startingAfter !== null && r.page?.cursor !== startingAfter)
    );
  };
  const stream = (req.headers.get('accept') ?? '').includes('text/event-stream');
  const first = await next(stream ? 0 : wait, req.signal);
  if (first.response) return first.response;
  if (!stream) return Response.json(first.page, { headers: { 'cache-control': 'no-store' } });
  const stop = new AbortController();
  const signal = AbortSignal.any([req.signal, stop.signal]);
  let page: EventsPage | undefined = first.page;
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (!page) page = (await next(15, signal)).page;
        if (!page || signal.aborted) {
          controller.close();
          return;
        }
        const frames = page.events.map(
          (e) => 'id: ' + e.cursor + '\nevent: board\ndata: ' + JSON.stringify(e) + '\n\n'
        );
        if (page.cursor !== page.events.at(-1)?.cursor) frames.push('id: ' + page.cursor + '\n\n');
        controller.enqueue(encoder.encode(frames.join('')));
        page = undefined;
      } catch {
        if (!stop.signal.aborted) controller.close();
      }
    },
    cancel() {
      stop.abort();
    }
  });
  return new Response(body, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store' } });
}

export async function boardProtocol(board: BoardService, spaces: BoardSpaces, req: Request): Promise<Response> {
  const url = new URL(req.url);
  const match = /^\/sdk\/([a-f0-9-]{36})(\/.*)$/.exec(url.pathname);
  if (!match) return unavailable();
  const id = match[1]!;
    const path = match[2]!;
  const token = boardBearer(req.headers.get('authorization'));
  if (!token) return error(401, 'unauthorized', 'Supply an enrolled agent credential.');
  let agent: string;
  try {
    const enrollment = board.agentAccess.enrollment(token);
    if (!enrollment) return unavailable();
    agent = enrollment.agent;
    if (enrollment.role === 'worker') board.presence.seen(agent);
    else if (req.method !== 'GET' || req.headers.has('x-discordex-integration')) return unavailable();
  } catch {
    return unavailable();
  }
  // Board policy mutation belongs to the Board-wide manager session. A worker has only lane rights.
  if (req.method === 'POST' && /^\/grants(?:\/batch|\/[^/]+\/(?:revoke|update))?$/.test(path))
    {return error(403, 'forbidden', 'Changing grants requires Board management rights.');}
  const key = req.headers.get('x-discordex-integration');
  const grant = req.headers.get('x-discordex-grant');
  if ((key === null) !== (grant === null) || (grant !== null && !/^g[1-9][0-9]*$/.test(grant))) return unavailable();
  const channel = req.headers.get('x-discordex-channel') ?? '';
  const binding = key && grant ? { key, grant, channel } : undefined;
  const operation = operationFor(req.method, path, !!binding);
  if (!operation)
    {return error(501, 'not_supported', 'This operation is unavailable on a worker connection.');}
  const headers = new Headers();
  for (const name of ['content-type', 'x-board-profile', 'x-board-filename'])
    {if (req.headers.has(name)) headers.set(name, req.headers.get(name)!);}
  const rights = ['read', 'post', 'react', 'label'] as const;
  try {
    if (req.headers.has('x-board-scope'))
      {return error(400, 'invalid_scope', 'Use x-board-can to narrow this connection.');}
    const cap = compileAccess(parseCan(req.headers.get('x-board-can') ?? '*=all'));
    if (binding) {
      if (req.headers.has('x-board-can')) headers.set('x-board-can', req.headers.get('x-board-can')!);
      if (path.startsWith('/inbox/') && path.split('/')[2] !== key) return unavailable();
    } else headers.set('x-board-can', channel + '=' + rights.filter((r) => cap.can(r, channel)).join(','));
  } catch {
    return error(400, 'invalid_scope', 'The x-board-can header is invalid.');
  }
  try {
    const connection = { credential: token, id, channel, route: path, operation, binding };
    const init = { method: req.method, headers, signal: req.signal };
    const run: Run = call => spaces.protocol(connection, init, call);
    const observe = observer(
      board,
      ['space:' + id, 'credential:agent:' + agent],
      binding && path === '/watchers/matches' ? () => spaces.integrationDeadline(id, binding.grant) : undefined
    );
    if (path === '/events') return await events(req, url, run, observe);
    async function poll(wait: number, read: () => Promise<Response>, ready: (copy: Response) => Promise<boolean>) {
      const result = await observe(wait, req.signal, async () => {
        const response = await read();
        return { response, ready: !response.ok || await ready(response.clone()) };
      }, sample => sample.ready);
      return result.response;
    }
    if (path === '/watchers/matches') {
      const wait = waitSeconds(url.searchParams, 25);
      if (wait === undefined) return error(400, 'invalid_request', 'Use a watcher wait of 0–25 seconds.');
      url.searchParams.set('wait', '0');
      return await poll(wait, () => run({ query: url.searchParams }), async copy => {
        const { matches }: { matches: unknown[] } = await copy.json();
        return !!matches.length;
      });
    }
    if (req.method === 'GET') {
      const download = path.startsWith('/attachments/') ? [decodeURIComponent(path.slice('/attachments/'.length))] : [];
      const res = await run({ query: url.searchParams, files: download });
      if (path === '/' && res.ok) {
        const discovery = await res.json();
        // The native public directory lists every registered sync. Each listener serves one audience.
        return Response.json({
          ...discovery,
          sync: binding ? discovery.sync.filter((s: { key: string }) => s.key === key) : []
        });
      }
      if (path !== '/openapi.json' || !res.ok) return res;
      const api = await res.json();
      for (const [p, methods] of Object.entries(api.paths) as Array<[string, Record<string, unknown>]>) {
        for (const m of Object.keys(methods))
          {if (!operationFor(m.toUpperCase(), p, !!binding) || (p === '/schemas' && m === 'post')) delete methods[m];}
        if (!Object.keys(methods).length) delete api.paths[p];
      }
      return Response.json(api, { headers: { 'cache-control': 'no-store' } });
    }
    if (path === '/attachments') return await board.health.during('uploads',async()=>run({ body: await req.arrayBuffer() }));
    const raw = await req.text();
    let data;
    try {
      data = raw.trim() ? JSON.parse(raw) : {};
    } catch {
      return error(400, 'bad_request', 'Expected JSON.');
    }
    const files = [data, ...(Array.isArray(data?.tasks) ? data.tasks : [])].flatMap((item) =>
      Array.isArray(item?.attachments) ? item.attachments : []
    );
    if (files.some((file) => typeof file !== 'string')) return error(400, 'bad_request', 'Supply attachment IDs.');
    if (path === '/tasks/claim' && typeof data?.wait === 'number' && data.wait > 0 && data.wait <= 300) {
      const body = JSON.stringify({ ...data, wait: 0 });
      return await poll(data.wait, () => run({ body }), async copy => {
        const { task }: { task?: unknown } = await copy.json();
        return !!task;
      });
    }
    return await run({ body: raw, files, data });
  } catch (cause) {
    if (cause instanceof SpaceUnavailable) return unavailable();
    if (req.signal.aborted) return new Response(null, { status: 499 });
    return error(503, 'unavailable', 'The Board service could not finish this request.');
  }
}
