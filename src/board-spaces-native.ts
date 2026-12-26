import { sha256Json } from './digest.js';
import { displayHeader, type DisplayProfile } from './board-display-profile.js';
import { nativeRequest, boardPrincipal, boardUserId, type BoardAuthority } from './board-authority.js';
import { grantUser } from './board-installations.js';
import type { ChannelView, GrantView, MessageView, ScheduleView } from '@vercel/board';
import {
  SpaceUnavailable, denied, exact, hasChannelRights, user,
  type Explain, type NativeRequest, type Prepared, type Rights, type Scoped, type Space, type SpaceWrite
} from './board-spaces-types.js';

export async function nativeCall<T>(
  mount: BoardAuthority,
  actor: string,
  path: string,
  { body, profile }: { body?: unknown; profile?: DisplayProfile }
): Promise<T> {
  const response = await mount.request(actor, path, nativeRequest(body, profile && displayHeader(profile)));
  const result = await response.json();
  if (!response.ok) {
    if ([401, 403, 404].includes(response.status)) throw denied();
    if (response.status === 422 && ['dropped','recipient_unavailable'].includes(result.error?.code)) throw new Error(result.error.message);
    throw new Error('Board rejected the request (' + (result.error?.code ?? response.status) + ').');
  }
  const value: T = result;
  return value;
}
export const native = <T>(mount: BoardAuthority, actor: string, path: string, body?: unknown) =>
  nativeCall<T>(mount, actor, path, { body });
export const nativeGrants = (api: NativeRequest) => api<{ grants: GrantView[] }>('/grants').then((r) => r.grants);
export function sameGrant(grant: GrantView, actor: string, pattern: string, can: readonly Rights[] | 'all') {
  if (grantUser(grant) !== boardUserId(actor) || Object.keys(grant.can).length !== 1) return false;
  const saved = grant.can[pattern];
  return can === 'all'
    ? saved === 'all'
    : Array.isArray(saved) && saved.length === can.length && can.every((r) => saved.includes(r));
}
export function privateChannelGrants(grants: GrantView[], actor: string, pattern: string) {
  return grants.some(g => sameGrant(g, actor, pattern, 'all')) && grants.some(g =>
    g.principals.length === 1 && g.principals[0]?.kind === 'everyone' &&
    Array.isArray(g.can[pattern]) && g.can[pattern].length === 0);
}
export function checkGrantPreview(prepared: Prepared<SpaceWrite> | undefined, expected: string | undefined, grants: GrantView[]) {
  if (!prepared && expected && expected !== sha256Json(grants))
    {throw new Error('Board grants changed. Open a fresh preview.');}
}
export async function createUserGrant(api: NativeRequest, target: string, pattern: string, can: readonly Rights[]) {
  const result = await api<{ grant: GrantView }>('/grants', { principals: [user(target)], can: { [pattern]: can } });
  return result.grant;
}
export function foundingGrant(g: GrantView, space: Space) {
  return (
    g.principals.length === 2 &&
    g.can['*'] === 'all' &&
    [space.owner, 'space:' + space.id].every((a) =>
      g.principals.some((p) => p.kind === 'user' && p.userId === boardUserId(a))
    )
  );
}
export async function readable(check: () => Promise<boolean>) {
  try { return await check(); }
  catch (error) {
    if (error instanceof SpaceUnavailable) return false;
    throw error;
  }
}
export async function channelAccess(api: Scoped['api'], path: string, ...additional: Rights[]) {
  const rights = await api<Explain>('/grants/explain?' + new URLSearchParams({ channel: exact(path) }));
  if (!hasChannelRights(rights.can, additional)) throw denied();
  return { channel: rights.channel, pattern: rights.pattern, can: rights.can };
}
type Thread = { message: MessageView; replies: MessageView[] };
async function threadChannel(api: NativeRequest, path: string | undefined, thread: Thread) {
  if (path === undefined) {
    await channelAccess(api, thread.message.channel);
    return thread.message.channel;
  }
  if (thread.message.channel !== path) throw denied();
  return path;
}
async function messageAfter(api: NativeRequest, channel: string, id: string) {
  const query = new URLSearchParams({ channel, after: String(Number(id) - 1), limit: '1' });
  return (await api<{ messages: MessageView[] }>('/messages?' + query)).messages[0];
}
// The local authority uses decimal log positions. Its thread endpoint returns the root even when given a reply.
export async function exactMessage(api: NativeRequest, path: string | undefined, id: string, includeRemoved = false) {
  if (path !== undefined) await channelAccess(api, path);
  if (!/^[1-9][0-9]{0,14}$/.test(id)) throw denied();
  // A direct native read catches the projection up to this ID on a newly reopened store.
  const thread = await api<Thread>('/messages/' + id + '?limit=1');
  const channel = await threadChannel(api, path, thread);
  const message = [thread.message, ...thread.replies].find((m) => m.id === id) ?? await messageAfter(api, channel, id);
  if (message?.id !== id || message.channel !== channel || (message.deleted && !includeRemoved)) throw denied();
  return message;
}
export async function publishedAttachment({ api, authority, who }: Scoped, path: string, message: string, id: string) {
  const parent = await exactMessage(api, path, message);
  const file = parent.attachments.find(f => f.id === id);
  if (!file) throw denied();
  const response = await authority.request(who.actor, '/attachments/' + encodeURIComponent(id), {
    headers: { 'x-board-can': path + '=read' }
  });
  return { file, response };
}
export async function* channelPages(api: NativeRequest, options: { prefix?: string; limit?: string; signal?: AbortSignal } = {}) {
  const query = new URLSearchParams();
  if (options.prefix !== undefined) query.set('prefix', options.prefix);
  query.set('limit', options.limit ?? '100');
  for (;;) {
    options.signal?.throwIfAborted();
    const page = await api<{ channels: ChannelView[]; next: string | null }>('/channels?' + query);
    yield page.channels;
    if (!page.next) return;
    if (query.get('after') === page.next) throw new Error('The channel cursor stopped advancing.');
    query.set('after', page.next);
  }
}
export async function readableChannels(api: NativeRequest) {
  const paths = new Set<string>();
  for await (const channels of channelPages(api)) {
    for (const { path } of channels) paths.add(path);
  }
  return paths;
}
export async function occupied(api: NativeRequest, path: string, descendants = false) {
  for await (const channels of channelPages(api, { prefix: path.slice(0, 501), limit: '64' })) {
    if (channels.some(c => c.path === path || (descendants && c.path.startsWith(path + '/')))) return true;
  }
  return false;
}
export async function existingChannel(api: NativeRequest, path: string) {
  const rights = await channelAccess(api, path);
  if (!(await occupied(api, path))) throw denied();
  return rights;
}
export const scheduleList = async (api: NativeRequest, channel: string, re?: string, all = false) => {
  if (re) await exactMessage(api, channel, re);
  const query = new URLSearchParams({ channel, ...(re ? { re } : {}), ...(all ? { all: '1' } : {}) });
  return (await api<{ schedules: ScheduleView[] }>('/schedules?' + query)).schedules;
};
export async function recoverSchedule(api: NativeRequest, actor: string, channel: string, after: string) {
  const authored = (await scheduleList(api, channel, undefined, true)).filter(
    (s) => s.by.actor === boardPrincipal(actor) && Number(s.id.slice(1)) > Number(after)
  );
  if (authored.length > 1) throw new Error('The pending schedule could not be uniquely identified.');
  return authored[0] && { id: authored[0].id };
}
