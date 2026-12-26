import type { MessageView } from '@vercel/board';
import { watcherIdentity, watchSpec, type ManagedWatcher, type WatchSpec } from './board-watchers.js';
import type { SpaceCore } from './board-spaces-core.js';
import { useChannel } from './board-spaces-access.js';
import { nativeGrants, sameGrant } from './board-spaces-native.js';
import { currentWatcher, managerPresent, runWatcher, watcherApi } from './board-spaces-watch-run.js';
import { denied, digestRequest, watcherManagerRights, watcherRights, type Scoped, type SpaceReader } from './board-spaces-types.js';

export type WatcherArgs = [reader: SpaceReader, name: string, path: string, gen: string];
export type WatcherPageArgs = [reader: SpaceReader, name: string, path: string, before?: string];
export type InspectWatcherArgs = [...WatcherArgs, before?: string];
export type PreviewWatcherArgs = [reader: SpaceReader, name: string, path: string, input: unknown];
export type InstallWatcherArgs = [...PreviewWatcherArgs, expected: string, request: string];
export type RemindWatcherArgs = [...WatcherArgs, delay: string, text: string, request: string];

type WatchEvent = { type: string; cursor: string; message?: MessageView };

function watchView(w: ManagedWatcher) {
  const spec: WatchSpec = JSON.parse(w.spec);
  return {
    generation: w.gen,
    channel: w.channel,
    spec,
    state: w.state,
    owner: w.approver,
    grant: w.grantId,
    detail: w.detail
  };
}
function channelWatcher(core: SpaceCore, scope: Scoped, path: string, gen: string) {
  const watcher = core.watchers.get(gen);
  if (!watcher || watcher.space !== scope.space.id || watcher.channel !== path) throw denied();
  return watcher;
}
export function listWatchers(core: SpaceCore, ...[reader, name, path, before]: WatcherPageArgs) {
  return useChannel(core, { reader, name, path, mode: 'read', rights: ['manage'] }, scope => {
    const page = core.watchers.list(scope.space.id, path, before);
    return { ...page, items: page.items.map((w) => watchView(w)) };
  });
}
export function inspectWatcher(core: SpaceCore, ...[reader, name, path, gen, before]: InspectWatcherArgs) {
  return useChannel(core, { reader, name, path, mode: 'read', rights: ['manage'] }, scope => {
    const watcher = channelWatcher(core, scope, path, gen);
    return { ...watchView(watcher), ...core.watchers.effects(gen, before) };
  });
}
export function previewWatcher(core: SpaceCore, ...[reader, name, path, input]: PreviewWatcherArgs) {
  return useChannel(core, { reader, name, path, mode: 'read', rights: watcherManagerRights }, async (scope) => {
    const spec = watchSpec(input);
    const previous = core.watchers.current(scope.space.id, path, spec.id);
    if (previous && previous.state !== 'stopped') throw new Error('Stop the current watcher before replacing it.');
    const query = new URLSearchParams({ channel: path, last: '20', ...(spec.label ? { label: spec.label } : {}) });
    const { events } = await scope.api<{ events: WatchEvent[] }>('/events?' + query);
    const sources = events.filter((e): e is WatchEvent & { message: MessageView } =>
      e.type === spec.event && e.message?.channel === path && !e.message.deleted);
    return {
      expected: previous?.gen ?? '-',
      spec,
      sample: sources.map((e) => ({ cursor: e.cursor, source: e.message.id, thread: e.message.re ?? e.message.id }))
    };
  });
}
export function installWatcher(core: SpaceCore, ...[reader, name, path, input, expected, request]: InstallWatcherArgs) {
  return useChannel(core, { reader, name, path, mode: 'write', rights: watcherManagerRights }, async (scope) => {
    core.archives.requireOpen(scope.space.id,path);
    const spec = watchSpec(input);
    await core.check(reader, 'write');
    const w = core.watchers.install({
      space: scope.space.id,
      channel: path,
      spec,
      member: scope.who.member,
      approver: scope.who.actor,
      request: digestRequest(request),
      expected
    });
    if (w.state === 'installing') await runWatcher({ core, space: scope.space, authority: scope.authority }, w, false);
    return watchView(currentWatcher(core, w.gen));
  });
}
export function stopWatcher(core: SpaceCore, ...[reader, name, path, gen]: WatcherArgs) {
  return useChannel(core, { reader, name, path, mode: 'write', rights: ['manage'] }, async (scope) => {
    channelWatcher(core, scope, path, gen);
    await core.check(reader, 'write');
    core.watchers.stop(gen, 'Stopped by ' + scope.who.actor, scope.who.actor);
    const current = currentWatcher(core, gen);
    if (current.state === 'stopping') await runWatcher({ core, space: scope.space, authority: scope.authority }, current, false);
    return watchView(currentWatcher(core, gen));
  });
}
export function remindWatcher(core: SpaceCore, ...[reader, name, path, gen, delay, text, request]: RemindWatcherArgs) {
  return useChannel(core, { reader, name, path, mode: 'write', rights: watcherManagerRights }, async (scope) => {
    core.archives.requireOpen(scope.space.id,path);
    const w = channelWatcher(core, scope, path, gen);
    if (w.state !== 'active' || !(await managerPresent(core, scope.authority, w))) throw denied();
    const grant = (await nativeGrants(watcherApi(scope.authority, 'space:' + scope.space.id))).find(
      (g) => g.id === w.grantId
    );
    if (!grant || !sameGrant(grant, watcherIdentity(gen), path, watcherRights)) throw denied();
    const api = watcherApi(scope.authority, watcherIdentity(gen), async () => {
      await core.check(reader, 'write');
    });
    const spec: WatchSpec = JSON.parse(w.spec);
    if (spec.event !== 'message.posted')
      {throw new Error('Only a message.posted watcher responds to reminders.');}
    return core.watchers.remind(w, { actor: scope.who.actor, request: digestRequest(request), text, when: delay }, api);
  });
}
