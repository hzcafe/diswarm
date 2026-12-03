import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import type { LocalOptions, LocalTimerTask } from '@vercel/board/backend-local';
import type { Middleware } from '@vercel/board';

export const gatewayObserver = 'discord-observer';
export const principalPrefix = 'vercel:user:discordex-';
export const boardPrincipal = (actor: string) => principalPrefix + Buffer.from(actor).toString('base64url');

// The local backend schedules projection work after returning the HTTP response. Board and its
// log publish these promises through the same request context used in the upstream queue tests.
type RequestContext = { waitUntil?: (task: Promise<unknown>) => void };
const lifetimes = new AsyncLocalStorage<Set<Promise<unknown>>>();
let installed = false;
function installRequestContext() {
  if (installed) return;
  const symbol = Symbol.for('@vercel/request-context');
  const previous = Reflect.get(globalThis, symbol) as { get?: () => RequestContext | undefined } | undefined;
  Reflect.set(globalThis, symbol, {
    ...previous,
    get() {
      const parent = previous?.get?.(),
        pending = lifetimes.getStore();
      if (!pending) return parent;
      return {
        ...parent,
        waitUntil(task: Promise<unknown>) {
          pending.add(task);
          const done = () => pending.delete(task);
          void task.then(done, done);
          parent?.waitUntil?.(task);
        }
      };
    }
  });
  installed = true;
}

export async function openBoardAuthority(
  dir: string,
  timers?: Pick<LocalOptions, 'enqueueTask' | 'recoverSchedules'> & {
    canAct: (principal: string) => Promise<boolean>;
    evidenceEdits?: boolean;
  },
  middleware: Middleware[] = []
) {
  const [{ board }, { local }] = await Promise.all([import('@vercel/board'), import('@vercel/board/backend-local')]);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  installRequestContext();
  const pending = new Set<Promise<unknown>>();
  const uploadIds = new AsyncLocalStorage<string>();
  const backend = local({
    dir,
    enqueueTask: timers?.enqueueTask,
    recoverSchedules: timers?.recoverSchedules,
    ...(timers?.evidenceEdits ? { discordEvidence: { reservedUploadId: () => uploadIds.getStore() } } : {})
  });
  const callers = new Map<string, string>();
  const url = 'http://discordex.internal/api/board';
  // Requests go directly to the mounted handler. The bridge resolves identity and the current Discord audience.
  const mounted = board({
    url,
    middleware,
    backend: {
      ...backend,
      bind(binding) {
        backend.bind({
          ...binding,
          async accessNow(principal, grants) {
            // Gateway observations are explicit imports. The observer has no background subscriptions.
            if (principal.id === boardPrincipal(gatewayObserver)) return null;
            const access = await binding.accessNow(principal, grants);
            return access && (!timers || (await timers.canAct(principal.id))) ? access : null;
          }
        });
      }
    },
    basePath: new URL(url).pathname,
    authenticate: ({ credential }) => {
      const actor = credential && callers.get(credential);
      return actor ? { id: boardPrincipal(actor), kind: 'person', handle: actor } : null;
    }
  });
  async function request(actor: string, path: string, init: RequestInit = {}) {
    const token = randomUUID(),
      headers = new Headers(init.headers);
    headers.set('authorization', 'Bearer ' + token);
    callers.set(token, actor);
    try {
      return await lifetimes.run(pending, () => mounted.fetch(new Request(url + path, { ...init, headers })));
    } finally {
      callers.delete(token);
    }
  }
  async function close() {
    // A completing consumer may register another one before it settles.
    while (pending.size) await Promise.allSettled([...pending]);
    await backend.close();
  }
  const deliverTask = (task: LocalTimerTask) => lifetimes.run(pending, () => backend.deliverTask(task));
  function upload(actor: string, init: RequestInit, reservedId?: string) {
    const send = () => request(actor, '/attachments', init);
    if (!reservedId) return send();
    if (!timers?.evidenceEdits) throw new Error('Discord evidence uploads require the managed writer.');
    return uploadIds.run(reservedId, send);
  }
  return { request, upload, close, deliverTask };
}
