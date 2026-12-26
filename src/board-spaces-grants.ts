import type { GrantView } from '@vercel/board';
import { sha256Json } from './digest.js';
import { boardPrincipal } from './board-authority.js';
import {
  checkInstallation, grantUser, installationGrants, integrationRights, serviceGrant, type Installation
} from './board-installations.js';
import { managedGeneration, watcherIdentity } from './board-watchers.js';
import type { SpaceCore } from './board-spaces-core.js';
import { use, useChannel } from './board-spaces-access.js';
import { mutation } from './board-spaces-mutation.js';
import { channelAccess, checkGrantPreview, createUserGrant, foundingGrant, native, nativeGrants, sameGrant } from './board-spaces-native.js';
import { watcherApi } from './board-spaces-watch-run.js';
import {
  denied, display, exact, permissionList, watcherRights,
  type CheckedReader, type GrantRequest, type Scoped, type SpaceReader, type SpaceWrite
} from './board-spaces-types.js';

export type GrantArgs = { reader: SpaceReader; name: string; pattern: string; target: string; rights: string; request: string; expected?: string };
export type InstallArgs = { reader: SpaceReader; name: string; spec: Installation; request: string; expected?: string };
export type IntegrationArgs = { reader: SpaceReader; name: string; channel: string };
export type IntegrationAccessArgs = { reader: SpaceReader; name: string; key: string; channel: string };
export type RevokeArgs = { reader: SpaceReader; name: string; id: string; request: string; expected?: string };

function recipient(core: SpaceCore, target: string) {
  if (/^discord:\d{15,20}$/.test(target)) return;
  if (target.startsWith('agent:') && core.board.agentAccess.enabledWorker(target.slice(6))) return;
  throw new Error('Use discord:USER_ID or agent:ENROLLMENT_ID from this forum.');
}
export function grant(core: SpaceCore, { reader, name, pattern, target, rights, request, expected }: GrantArgs) {
  if (pattern !== '*') exact(pattern.replace(/\/$/, ''));
  const can = permissionList(rights);
  return use(core, { reader, name, mode: 'write' }, async (scope) => {
    const grants = await nativeGrants(scope.api);
    recipient(core, target);
    const change: GrantRequest = ['grant', pattern, target, ...can];
    return mutation(core, scope, { request, args: change }, async (saved, prepare) => {
      checkGrantPreview(saved, expected, grants);
      prepare(change);
      const found = grants.find(g => sameGrant(g, target, pattern, can)) ?? await createUserGrant(scope.api, target, pattern, can);
      if (can.includes('read')) core.readPositions.enroll(scope.space.id, target, core.nativeDir(scope.space.id));
      return { id: found.id, target, pattern, can };
    });
  });
}
function integrationActor(scope: Scoped, spec: Installation, request: string) {
  const digest = sha256Json([
    scope.space.id,
    scope.who.actor,
    request,
    spec.key,
    spec.channel,
    spec.agent,
    spec.platform,
    spec.destination
  ]);
  return 'integration:' + spec.key + ':' + digest.slice(0, 32);
}
export function install(core: SpaceCore, { reader, name, spec, request, expected }: InstallArgs) {
  exact(spec.channel);
  checkInstallation(spec);
  recipient(core, 'agent:' + spec.agent);
  return use(core, { reader, name, mode: 'write' }, async (scope) => {
    const grants = await nativeGrants(scope.api);
    await channelAccess(scope.api, spec.channel, 'manage', ...integrationRights);
    const actor = integrationActor(scope, spec, request);
    const change: GrantRequest = ['grant', spec.channel, actor, ...integrationRights];
    const receipt = await mutation(core, scope, { request, args: change }, async (saved, prepare) => {
      checkGrantPreview(saved, expected, grants);
      core.installations.reserve(scope.space.id, spec);
      const active = installationGrants(grants).get(spec.key)?.[0]?.grant;
      if (active && !sameGrant(active, actor, spec.channel, integrationRights))
        {throw new Error('This installation already has an active grant. Review it in Manage grants.');}
      prepare(change);
      const accepted = active ?? await createUserGrant(scope.api, actor, spec.channel, integrationRights);
      return { id: accepted.id, target: actor, pattern: spec.channel, can: [...integrationRights] };
    });
    core.installations.rememberGrant(scope.space.id, spec.key, receipt.id);
    return receipt;
  });
}
type Registration = { owner: string; watch: Record<string, unknown>; sync: Array<{ key: string; platform: string }> };
export function integrationStatus(core: SpaceCore, { reader, name, channel }: IntegrationArgs) {
  return useChannel(core, { reader, name, path: channel, mode: 'read', rights: [] }, async (scope) => {
    const grants = installationGrants(await nativeGrants(scope.api));
    const { watchers } = await scope.api<{ watchers: Registration[] }>('/watchers');
    return core.installations.list(scope.space.id, channel).map((spec) => {
      const current = grants.get(spec.key)?.[0];
      const reg = current && watchers.find(w => w.owner === boardPrincipal(current.actor));
      return {
        ...spec,
        grant: current?.grant.id ?? null,
        watch: reg?.watch ?? {},
        sync: reg?.sync ?? [],
        history: core.installations.history(scope.space.id, spec.key)
      };
    });
  });
}
export function integrationAccess(core: SpaceCore, { reader, name, key, channel }: IntegrationAccessArgs) {
  return use(
    core,
    { reader, name, mode: 'read', binding: { key, channel } },
    async ({ space, service }) => ({ boardId: space.id, grant: service?.grant, installation: service?.installation })
  );
}
export function policy(core: SpaceCore, reader: SpaceReader, name: string) {
  return use(core, { reader, name, mode: 'read' }, async ({ api, space }) => {
    const all = await nativeGrants(api);
    return {
      version: sha256Json(all),
      grants: all.map((g) => ({
        id: g.id,
        protected: foundingGrant(g, space) || g.principals.some((p) => p.kind === 'everyone'),
        principals: g.principals
          .map((p) => (p.kind === 'user' ? display('vercel:user:' + p.userId) : p.kind))
          .filter((p) => p !== 'space:' + space.id),
        can: g.can
      }))
    };
  });
}
type Revoking = { core: SpaceCore; scope: Scoped; reader: CheckedReader; target: GrantView };
async function stopRevokedWatcher({ core, scope, reader, target }: Revoking) {
  const principal = grantUser(target);
  const gen = principal && managedGeneration('vercel:user:' + principal);
  const watcher = gen ? core.watchers.get(gen) : null;
  if (
    watcher?.space !== scope.space.id ||
    watcher.grantId !== target.id ||
    !sameGrant(target, watcherIdentity(watcher.gen), watcher.channel, watcherRights)
  )
    {return;}
  await channelAccess(scope.api, watcher.channel, 'manage');
  await core.check(reader, 'write');
  core.watchers.stop(watcher.gen, 'Channel grant withdrawn', scope.who.actor);
  await watcherApi(scope.authority, watcherIdentity(watcher.gen))('/watchers', { watch: {}, sync: [] });
}
async function stopRevokedService({ core, scope, reader, target }: Revoking) {
  const service = serviceGrant(target);
  if (!service) return;
  const installation = core.installations.get(scope.space.id, service.key);
  if (!installation || !sameGrant(target, service.actor, installation.channel, integrationRights))
    {throw denied();}
  await channelAccess(scope.api, installation.channel, 'manage');
  await core.check(reader, 'write');
  core.installations.rememberGrant(scope.space.id, service.key, target.id);
  await native(scope.authority, service.actor, '/watchers', { watch: {}, sync: [] });
}
export function revoke(core: SpaceCore, { reader, name, id, request, expected }: RevokeArgs) {
  if (!/^g\d+$/.test(id)) throw new Error('Use the grant ID shown in Access.');
  return use(core, { reader, name, mode: 'write' }, async (scope) => {
    const grants = await nativeGrants(scope.api);
    const change = ['revoke', id] satisfies SpaceWrite;
    return mutation(core, scope, { request, args: change }, async (saved, prepare) => {
      checkGrantPreview(saved, expected, grants);
      const target = grants.find((g) => g.id === id);
      if (!target && !saved) throw denied();
      if (target) {
        if (target.principals.some((p) => p.kind === 'everyone') || foundingGrant(target, scope.space))
          {throw new Error('This grant protects the private audience or the founding manager.');}
        prepare(change);
        await stopRevokedWatcher({ core, scope, reader, target });
        await stopRevokedService({ core, scope, reader, target });
        await scope.api('/grants/' + id + '/revoke', {});
      }
      return { revoked: id };
    });
  });
}
