import type { GrantView, MessageView } from '@vercel/board';
import { nativeRequest, type BoardAuthority } from './board-authority.js';
import { watcherIdentity, WatchRequestError, type ManagedWatcher, type WatchSpec } from './board-watchers.js';
import type { SpaceCore } from './board-spaces-core.js';
import { createUserGrant, exactMessage, native, sameGrant } from './board-spaces-native.js';
import { SpaceUnavailable, hasChannelRights, watcherManagerRights, watcherRights, type Explain, type Space } from './board-spaces-types.js';

type WatchFailure = { error?: { code?: string | number; message?: unknown } };
type WatchRun = { core: SpaceCore; space: Space; authority: BoardAuthority };

function watchError(status: number, path: string, value: WatchFailure) {
  const [route = path] = path.split('?');
  const code = value.error?.code;
  const message = value.error?.message;
  const reason = status === 422 && code === 'dropped' && typeof message === 'string' ? message.slice(0, 512) : undefined;
  return new WatchRequestError(status, String(code ?? 'unavailable'), route, reason);
}

export function watcherApi(authority: BoardAuthority, actor: string, check?: () => Promise<void>) {
  return async <T>(path: string, body?: unknown, profile?: string): Promise<T> => {
    if (check) await check();
    const r = await authority.request(actor, path, nativeRequest(body, profile));
    const value = await r.json();
    if (!r.ok) throw watchError(r.status, path, value);
    const result: T = value;
    return result;
  };
}

const ownsApprover = (core: SpaceCore, w: ManagedWatcher) =>
  !w.approver.startsWith('agent:') || core.board.decisions.ownsAgent(w.member, w.approver.slice(6));

export async function managerPresent(core: SpaceCore, authority: BoardAuthority, w: ManagedWatcher) {
  if (!ownsApprover(core, w)) return false;
  if (!(await core.board.postAccess(w.member, core.forum, 'write'))) return false;
  const api = watcherApi(authority, w.approver);
  try {
    const rights = await api<Explain>('/grants/explain?' + new URLSearchParams({ channel: w.channel }));
    return ownsApprover(core, w) && hasChannelRights(rights.can, watcherManagerRights);
  } catch (e) {
    if (e instanceof WatchRequestError && [403, 404].includes(e.status)) return false;
    throw e;
  }
}

export function currentWatcher(core: SpaceCore, gen: string) {
  const w = core.watchers.get(gen);
  if (!w) throw new Error('The watcher record is missing.');
  return w;
}

async function refreshWatcher({ core, authority }: WatchRun, w: ManagedWatcher, grant: GrantView | undefined) {
  if (w.state === 'stopping') return w;
  if (!(await managerPresent(core, authority, w))) core.watchers.stop(w.gen, 'Approving manager lost access');
  else if (w.grantId && grant?.id !== w.grantId) core.watchers.stop(w.gen, 'Watcher grant withdrawn');
  return currentWatcher(core, w.gen);
}

async function revokeWatcherGrant({ space, authority }: WatchRun, w: ManagedWatcher, grant: GrantView) {
  await watcherApi(authority, watcherIdentity(w.gen))('/watchers', { watch: {}, sync: [] });
  const managers = [...new Set([w.stopper ?? w.approver, w.approver, 'space:' + space.id, space.owner])];
  for (const actor of managers) {
    try {
      await watcherApi(authority, actor)('/grants/' + grant.id + '/revoke', {});
      return;
    } catch (e) {
      if (!(e instanceof WatchRequestError) || e.status !== 403 || actor === managers.at(-1)) throw e;
    }
  }
}

async function parentId(authority: BoardAuthority, owner: ManagedWatcher, key: string) {
  try {
    const found = await watcherApi(authority, watcherIdentity(owner.gen))<{ message: MessageView }>(
      '/posts/' + key,
      undefined,
      owner.name
    );
    return found.message.id;
  } catch (e) {
    if (e instanceof WatchRequestError && e.status === 404) return null;
    throw e;
  }
}

async function sourceAvailable(authority: BoardAuthority, identity: string, channel: string, id: string) {
  try {
    await exactMessage((path, body) => native(authority, identity, path, body), channel, id);
    return true;
  } catch (e) {
    if (e instanceof SpaceUnavailable) return false;
    throw e;
  }
}

/** Advances one watcher and returns the delay before it runs again. */
export async function runWatcher(run: WatchRun, watcher: ManagedWatcher, pull: boolean) {
  const { core, space, authority } = run;
  const identity = watcherIdentity(watcher.gen);
  const system = watcherApi(authority, 'space:' + space.id);
  const grants = (await system<{ grants: GrantView[] }>('/grants')).grants;
  const grant = grants.find((g) => sameGrant(g, identity, watcher.channel, watcherRights));
  const w = await refreshWatcher(run, watcher, grant);
  if (w.state === 'stopping') {
    if (grant) await revokeWatcherGrant(run, w, grant);
    core.watchers.stopped(w.gen);
    return 300000;
  }
  const verify = async () => {
    if (!(await managerPresent(core, authority, w))) throw new Error('Watcher manager unavailable.');
  };
  const api = watcherApi(authority, identity, verify);
  if (w.state === 'installing') {
    const accepted = grant ?? await createUserGrant(watcherApi(authority, w.approver, verify), identity, w.channel, watcherRights);
    core.watchers.setGrant(w.gen, accepted.id);
    const spec: WatchSpec = JSON.parse(w.spec);
    const tail = w.channel + (spec.label ? ' --label ' + spec.label : '');
    await api('/watchers', { watch: { [w.name]: { tail } }, sync: [] });
    core.watchers.activate(w.gen);
    return 0;
  }
  if (!pull) return 0;
  return core.watchers.deliver(w, {
    api,
    changed: () => core.board.spaceChanged(space.id),
    resolveParent: (m) => core.watchers.parent(space.id, m, (owner, key) => parentId(authority, owner, key)),
    sourceAvailable: (id) => sourceAvailable(authority, identity, w.channel, id)
  });
}
