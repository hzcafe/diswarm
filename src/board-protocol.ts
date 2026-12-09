import { boardBearer } from './board-agent-access.js';
import { compileAccess, parseCan } from '@vercel/board/access';
import type { EventsPage } from '@vercel/board';
import type { BoardService } from './board-service.js';
import { SpaceUnavailable, type BoardSpaces } from './board-spaces.js';

const routes: Record<string, RegExp[]> = {
  GET: [
    /^\/$/,
    /^\/(me|channels|actors|messages|threads|tasks|schemas|schedules|events|openapi\.json)$/,
    /^\/(messages|posts|attachments|schemas|avatars)\/[^/]+$/,
    /^\/tasks\/batch\/[^/]+$/
  ],
  POST: [
    /^\/(channels|messages|tasks|attachments|schemas|schedules)$/,
    /^\/schedules\/[^/]+\/cancel$/,
    /^\/messages\/[^/]+\/(edit|delete|reactions|labels|typing)$/,
    /^\/tasks\/(claim|batch)$/,
    /^\/tasks\/[^/]+\/(claim|renew|release|complete|fail|block|unblock|reopen|assign|needs|cancel)$/
  ]
};
const integrationRoutes: Record<string, RegExp[]> = {
  GET: [
    /^\/watchers(?:\/matches)?$/,
    /^\/sync\/(?:threads\/[^/]+|find|copies)$/,
    /^\/inbox\/[^/]+(?:\/next)?$/,
    /^\/messages\/[^/]+\/sync$/,
    /^\/links$/
  ],
  POST: [
    /^\/watchers(?:\/matches\/[^/]+\/ack)?$/,
    /^\/sync\/(?:imports|receipts)$/,
    /^\/inbox\/[^/]+(?:\/[^/]+\/ack)?$/,
    /^\/messages\/[^/]+\/sync$/
  ]
};
const supports = (method: string, path: string, integrated: boolean) =>
  routes[method]?.some((r) => r.test(path)) || (integrated && integrationRoutes[method]?.some((r) => r.test(path)));
const error = (status: number, code: string, message: string) =>
  Response.json({ error: { code, message } }, { status, headers: { 'cache-control': 'no-store' } });
const unavailable = () => error(404, 'not_found', 'This Board or channel is unavailable.');

type Run = (path: string, body?: BodyInit, files?: string[], data?: Record<string, unknown>) => Promise<Response>;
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

async function events(req: Request, url: URL, run: Run, observe: Observe) {
  const query = new URLSearchParams(url.search);
  const last = req.headers.get('last-event-id');
  if (!query.has('after') && last && last.length <= 128) {
    query.set('after', last);
    query.delete('last');
  }
  const wait = Number(query.get('wait') ?? 0);
  if (
    !Number.isFinite(wait) ||
    wait < 0 ||
    wait > 300 ||
    query.getAll('wait').length > 1 ||
    (query.has('wait') && query.has('last'))
  )
    return error(400, 'invalid_request', 'Use a wait of 0–300 seconds. Read the newest events with last alone.');
  query.delete('wait');
  const next = async (seconds: number, signal: AbortSignal) => {
    const startingAfter = query.get('after');
    return observe(
      seconds,
      signal,
      async () => {
        const result = await run('/events?' + query);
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
  const id = match[1]!,
    path = match[2]!;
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
    return error(403, 'forbidden', 'Changing grants requires Board management rights.');
  const key = req.headers.get('x-discordex-integration');
  const grant = req.headers.get('x-discordex-grant');
  if ((key === null) !== (grant === null) || (grant !== null && !/^g[1-9][0-9]*$/.test(grant))) return unavailable();
  const channel = req.headers.get('x-discordex-channel') ?? '';
  const binding = key && grant ? { key, grant, channel } : undefined;
  if (!supports(req.method, path, !!binding))
    return error(501, 'not_supported', 'This operation is unavailable on a worker connection.');
  const headers = new Headers();
  for (const name of ['content-type', 'x-board-profile', 'x-board-filename'])
    if (req.headers.has(name)) headers.set(name, req.headers.get(name)!);
  const rights = ['read', 'post', 'react', 'label'] as const;
  try {
    if (req.headers.has('x-board-scope'))
      return error(400, 'invalid_scope', 'Use x-board-can to narrow this connection.');
    const cap = compileAccess(parseCan(req.headers.get('x-board-can') ?? '*=all'));
    if (binding) {
      if (req.headers.has('x-board-can')) headers.set('x-board-can', req.headers.get('x-board-can')!);
      if (path.startsWith('/inbox/') && path.split('/')[2] !== key) return unavailable();
    } else headers.set('x-board-can', channel + '=' + rights.filter((r) => cap.can(r, channel)).join(','));
  } catch {
    return error(400, 'invalid_scope', 'The x-board-can header is invalid.');
  }
  try {
    const run: Run = (path, body, files = [], data) =>
      spaces.protocol(
        { credential: token },
        id,
        channel,
        path,
        { method: req.method, headers, body, signal: req.signal },
        files,
        binding,
        data
      );
    const observe = observer(
      board,
      ['space:' + id, 'credential:agent:' + agent],
      binding && path === '/watchers/matches' ? () => spaces.integrationDeadline(id, binding.grant) : undefined
    );
    if (path === '/events') return await events(req, url, run, observe);
    if (path === '/watchers/matches') {
      const raw = url.searchParams.get('wait'),
        wait = Number(raw ?? 0);
      if (!Number.isFinite(wait) || wait < 0 || wait > 25 || url.searchParams.getAll('wait').length > 1)
        return error(400, 'invalid_request', 'Use a watcher wait of 0–25 seconds.');
      url.searchParams.set('wait', '0');
      return (
        await observe(
          wait,
          req.signal,
          async () => {
            const response = await run(path + url.search);
            return { response, ready: !response.ok || !!(await response.clone().json()).matches.length };
          },
          (v) => v.ready
        )
      ).response;
    }
    if (req.method === 'GET') {
      const download = path.startsWith('/attachments/') ? [decodeURIComponent(path.slice('/attachments/'.length))] : [];
      const res = await run(path + url.search, undefined, download);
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
      for (const [p, methods] of Object.entries(api.paths) as [string, Record<string, unknown>][]) {
        for (const m of Object.keys(methods))
          if (!supports(m.toUpperCase(), p, !!binding) || (p === '/schemas' && m === 'post')) delete methods[m];
        if (!Object.keys(methods).length) delete api.paths[p];
      }
      return Response.json(api, { headers: { 'cache-control': 'no-store' } });
    }
    if (path === '/attachments') return await board.health.during('uploads',async()=>run(path, await req.arrayBuffer()));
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
      const result = await observe(
        data.wait,
        req.signal,
        async () => {
          const response = await run(path, body);
          return { response, found: !response.ok || !!(await response.clone().json()).task };
        },
        (r) => r.found
      );
      return result.response;
    }
    return await run(path, raw, files, data);
  } catch (cause) {
    if (cause instanceof SpaceUnavailable) return unavailable();
    if (req.signal.aborted) return new Response(null, { status: 499 });
    return error(503, 'unavailable', 'The Board service could not finish this request.');
  }
}
