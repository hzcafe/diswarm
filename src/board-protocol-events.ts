import type { EventsPage } from '@vercel/board';
import type { BoardService } from './board-service.js';

export type WorkerCall =
  | { query: URLSearchParams; files?: string[]; body?: never; data?: never }
  | { body: string; data?: Record<string, unknown>; files?: string[]; query?: never }
  | { body: ArrayBuffer; data?: never; files?: never; query?: never };
export type Run = (call: WorkerCall) => Promise<Response>;
export type Observe = <T>(
  wait: number,
  signal: AbortSignal,
  read: () => Promise<T>,
  ready: (result: T) => boolean
) => Promise<T>;
type Sample = { response: Response; page?: undefined } | { page: EventsPage; response?: undefined };
type Next = (seconds: number, signal: AbortSignal) => Promise<Sample>;

export const protocolError = (status: number, code: string, message: string) =>
  Response.json({ error: { code, message } }, { status, headers: { 'cache-control': 'no-store' } });

export function observer(board: BoardService, keys: string[], deadline?: () => number | null | undefined): Observe {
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
          return undefined;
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

export function waitSeconds(query: URLSearchParams, maximum: number) {
  const values = query.getAll('wait'); const seconds = Number(values[0] ?? 0);
  return values.length <= 1 && seconds >= 0 && seconds <= maximum ? seconds : undefined;
}

function eventQuery(req: Request, url: URL) {
  const query = new URLSearchParams(url.search);
  const last = req.headers.get('last-event-id');
  if (!query.has('after') && last && last.length <= 128) {
    query.set('after', last);
    query.delete('last');
  }
  return query;
}

function pager(query: URLSearchParams, run: Run, observe: Observe): Next {
  return async (seconds, signal) => {
    const startingAfter = query.get('after');
    return observe<Sample>(
      seconds,
      signal,
      async () => {
        const result = await run({ query });
        if (!result.ok) return { response: result };
        const page: EventsPage = await result.json();
        query.delete('last');
        query.set('after', page.cursor);
        return { page };
      },
      (r) => !!r.response || !!r.page.events.length || (startingAfter !== null && r.page.cursor !== startingAfter)
    );
  };
}

function frames(page: EventsPage) {
  const lines = page.events.map(
    (e) => 'id: ' + e.cursor + '\nevent: board\ndata: ' + JSON.stringify(e) + '\n\n'
  );
  if (page.cursor !== page.events.at(-1)?.cursor) lines.push('id: ' + page.cursor + '\n\n');
  return lines.join('');
}

function eventStream(req: Request, next: Next, first: EventsPage) {
  const stop = new AbortController();
  const signal = AbortSignal.any([req.signal, stop.signal]);
  let page: EventsPage | undefined = first;
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        page ??= (await next(15, signal)).page;
        if (!page || signal.aborted) {
          controller.close();
          return;
        }
        controller.enqueue(encoder.encode(frames(page)));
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

export async function events(req: Request, url: URL, run: Run, observe: Observe) {
  const query = eventQuery(req, url);
  const wait = waitSeconds(query, 300);
  if (wait === undefined || (query.has('wait') && query.has('last')))
    {return protocolError(400, 'invalid_request', 'Use a wait of 0–300 seconds. Read the newest events with last alone.');}
  query.delete('wait');
  const next = pager(query, run, observe);
  const stream = (req.headers.get('accept') ?? '').includes('text/event-stream');
  const first = await next(stream ? 0 : wait, req.signal);
  if (first.response) return first.response;
  if (!stream) return Response.json(first.page, { headers: { 'cache-control': 'no-store' } });
  return eventStream(req, next, first.page);
}
