import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import type { LocalBackend, LocalOptions, LocalTimerTask } from '@vercel/board/backend-local';
import { compileAccess, parseCan } from '@vercel/board/access';
import type { GuestCan } from './board-guests.js';
import type { Backend, MessageView, Middleware, board as createBoard } from '@vercel/board';

export type BoardAuthority = Awaited<ReturnType<typeof openBoardAuthority>>;
export const gatewayObserver = 'discord-observer';
const principalPrefix = 'vercel:user:discordex-';
export const boardPrincipal = (actor: string) => principalPrefix + Buffer.from(actor).toString('base64url');
export const boardUserId = (actor: string) => boardPrincipal(actor).slice('vercel:user:'.length);

export function decodeBoardActor(principal: string | null) {
  if (principal?.startsWith(principalPrefix)) return Buffer.from(principal.slice(principalPrefix.length), 'base64url').toString();
  return undefined;
}

export function canonicalBoardActor(principal: string) {
  const actor = decodeBoardActor(principal);
  return actor !== undefined && boardPrincipal(actor) === principal ? actor : undefined;
}

export function boardAuthor(actor: string, profile?: string): MessageView['by'] {
  const principal = boardPrincipal(actor);
  return { actor: principal + (profile ? '+' + profile : ''), principal, profile: profile ?? null };
}

export function nativeUpload(name: string, type: string, data: Uint8Array): RequestInit {
  return { method: 'POST', headers: { 'x-board-filename': encodeURIComponent(name), 'content-type': type }, body: new Uint8Array(data) };
}

export function nativeRequest(body?: unknown, profile?: string): RequestInit {
  const headers = new Headers();
  if (profile) headers.set('x-board-profile', profile);
  if (body === undefined) return { method: 'GET', headers };
  headers.set('content-type', 'application/json');
  return { method: 'POST', headers, body: JSON.stringify(body) };
}

// The local backend schedules projection work after returning the HTTP response. Board and its
// log publish these promises through the same request context used in the upstream queue tests.
type RequestContext = { waitUntil?: (task: Promise<unknown>) => void };
type ContextSource = { get?: () => RequestContext | undefined };
const isContextSource = (value: unknown): value is ContextSource => typeof value === 'object' && value !== null;
const lifetimes = new AsyncLocalStorage<Set<Promise<unknown>>>();
let installed = false;
function installRequestContext() {
  if (installed) return;
  const symbol = Symbol.for('@vercel/request-context');
  const existing: unknown = Reflect.get(globalThis, symbol);
  const previous = isContextSource(existing) ? existing : undefined;
  Reflect.set(globalThis, symbol, {
    ...previous,
    get() {
      const parent = previous?.get?.();
      const pending = lifetimes.getStore();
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

type AuthorityOptions = Pick<LocalOptions, 'enqueueTask' | 'recoverSchedules' | 'mentionAudience'> & {
  readerActor?: string;
  guestCan?: (actor: string) => GuestCan | null;
  canAct: (principal: string) => Promise<boolean>;
  evidenceEdits?: boolean;
  settleChannelMentions?: Backend['settleChannelMentions'];
};
type Grant = Awaited<ReturnType<NonNullable<Backend['trust']>['grants']>>[number];
type Binding = Parameters<Backend['bind']>[0];
interface Mount {
  backend: LocalBackend;
  timers?: AuthorityOptions;
  observer?: string;
  guestGrant: (actor: string) => Grant | undefined;
  guestRequest: AsyncLocalStorage<Grant>;
  callers: Map<string, string>;
  pending: Set<Promise<unknown>>;
}
const boardUrl = 'http://discordex.internal/api/board';

function guestGrants(timers?: AuthorityOptions) {
  return (actor: string): Grant | undefined => {
    const can = timers?.guestCan?.(actor);
    if (!can) return undefined;
    return {
      id: 'discordex-guest',
      principals: [{ kind: 'user', userId: boardUserId(actor) }],
      can: Object.keys(can).length ? can : { '*': [] }
    };
  };
}

function readerTrust({ backend: { trust }, observer, guestRequest, timers }: Mount) {
  if (!(observer || timers?.guestCan) || !trust) return {};
  return {
    trust: {
      async grants() {
        const guest = guestRequest.getStore();
        if (guest) return [guest];
        const grants = await trust.grants();
        if (!observer) return grants;
        // Private channels shadow wildcard grants. Match each policy boundary for this read-only identity.
        const patterns = new Set(['*', ...grants.flatMap((grant) => Object.keys(grant.can))]);
        const can = Object.fromEntries(Array.from(patterns, (pattern) => [pattern, ['read'] as const]));
        return [
          ...grants,
          {
            id: 'discordex-reader',
            principals: [
              { kind: 'user' as const, userId: boardUserId(observer) }
            ],
            can
          }
        ];
      }
    }
  };
}

function bindAccess({ backend, timers, guestGrant }: Mount, binding: Binding) {
  backend.bind({
    ...binding,
    async accessNow(principal, grants) {
      // Gateway observations are explicit imports. The observer has no background subscriptions.
      if (principal.id === boardPrincipal(gatewayObserver)) return null;
      const actor = timers?.guestCan && decodeBoardActor(principal.id);
      const guest = actor === undefined ? undefined : guestGrant(actor);
      const access = await binding.accessNow(principal, guest ? [guest] : grants);
      return access && (!timers || (await timers.canAct(principal.id))) ? access : null;
    }
  });
}

/** The read-only observer sees each path the caller asked for, narrowed to reading. */
function readOnlyCan(headers: Headers) {
  const cap = compileAccess(parseCan(headers.get('x-board-can') ?? '*=all'));
  const patterns = Object.entries(cap.narrow({ '*': ['read'] }).summary());
  headers.set(
    'x-board-can',
    patterns.map(([pattern, rights]) => pattern + '=' + rights.join(',')).join(';') || '*='
  );
}

// Requests go directly to the mounted handler. The bridge resolves identity and the current Discord audience.
function mountBoard(board: typeof createBoard, mount: Mount, middleware: Middleware[]) {
  const { backend, timers, callers } = mount;
  return board({
    url: boardUrl,
    middleware,
    backend: {
      ...backend,
      ...readerTrust(mount),
      settleChannelMentions: timers?.settleChannelMentions,
      bind: (binding) => bindAccess(mount, binding)
    },
    basePath: new URL(boardUrl).pathname,
    authenticate: ({ credential }) => {
      const actor = credential && callers.get(credential);
      return actor ? { id: boardPrincipal(actor), kind: 'person', handle: actor } : null;
    }
  });
}

function requester(mount: Mount, mounted: ReturnType<typeof createBoard>) {
  const { backend, observer, callers, pending, guestGrant, guestRequest } = mount;
  return async (actor: string, path: string, init: RequestInit = {}) => {
    const token = randomUUID();
    const headers = new Headers(init.headers);
    if (observer && actor === observer) {
      if (!backend.trust || (init.method ?? 'GET') !== 'GET') return new Response(null, { status: 403 });
      readOnlyCan(headers);
    }
    headers.set('authorization', 'Bearer ' + token);
    callers.set(token, actor);
    try {
      const send = () =>
        lifetimes.run(pending, () => mounted.fetch(new Request(boardUrl + path, { ...init, headers })));
      const guest = guestGrant(actor);
      return await (guest ? guestRequest.run(guest, send) : guestRequest.exit(send));
    } finally {
      callers.delete(token);
    }
  };
}

export async function openBoardAuthority(dir: string, timers?: AuthorityOptions, middleware: Middleware[] = []) {
  const [{ board }, { local }] = await Promise.all([
    import('@vercel/board'),
    import('@vercel/board/backend-local')
  ]);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  installRequestContext();
  const pending = new Set<Promise<unknown>>();
  const uploadIds = new AsyncLocalStorage<string>();
  const backend = local({
    dir,
    enqueueTask: timers?.enqueueTask,
    mentionAudience: timers?.mentionAudience,
    recoverSchedules: timers?.recoverSchedules,
    ...(timers?.evidenceEdits ? { discordEvidence: { reservedUploadId: () => uploadIds.getStore() } } : {})
  });
  const mount: Mount = {
    backend, timers, observer: timers?.readerActor, guestGrant: guestGrants(timers), guestRequest: new AsyncLocalStorage(),
    callers: new Map(), pending
  };
  const request = requester(mount, mountBoard(board, mount, middleware));
  async function close() {
    // A completing consumer may register another one before it settles.
    while (pending.size) await Promise.allSettled(pending);
    await backend.close();
  }
  const deliverTask = (task: LocalTimerTask) => lifetimes.run(pending, () => backend.deliverTask(task));
  function upload(actor: string, init: RequestInit, reservedId?: string) {
    const send = () => request(actor, '/attachments', init);
    if (!reservedId) return send();
    if (!timers?.evidenceEdits) throw new Error('Discord evidence uploads require the managed writer.');
    return uploadIds.run(reservedId, send);
  }
  return { request, upload, close, deliverTask, [Symbol.asyncDispose]: close };
}
