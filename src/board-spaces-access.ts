import type { GrantView } from '@vercel/board';
import type { DisplayProfile } from './board-display-profile.js';
import { settleTypedMentions } from './board-typed-mentions.js';
import { openBoardAuthority, type BoardAuthority } from './board-authority.js';
import { installationGrants, integrationRights, type IntegrationBinding } from './board-installations.js';
import { managedGeneration } from './board-watchers.js';
import type { SpaceCore } from './board-spaces-core.js';
import { channelAccess, foundingGrant, native, nativeCall, sameGrant } from './board-spaces-native.js';
import { captureMentions, channelDirectory } from './board-spaces-audience.js';
import { managerPresent } from './board-spaces-watch-run.js';
import {
  boardName, canReadBoard, denied, display, requireSameReader,
  type CheckedReader, type Me, type Mode, type PickerInteraction, type Rights, type Scoped, type Space, type Who
} from './board-spaces-types.js';

type GuestCan = ReturnType<SpaceCore['guests']['policy']>;
type MountOptions = { recoverSchedules?: boolean; readerActor?: string };
export type UseRequest = {
  reader: CheckedReader;
  name: string;
  mode: Mode;
  binding?: IntegrationBinding;
  interaction?: PickerInteraction;
};
export type ChannelRequest = { reader: CheckedReader; name: string; path: string; mode: Mode; rights: readonly Rights[] };

async function managedCanAct(core: SpaceCore, space: Space, authority: BoardAuthority, gen: string) {
  const w = core.watchers.get(gen);
  return (
    !!w &&
    w.space === space.id &&
    (w.state === 'active' || w.state === 'installing') &&
    (await managerPresent(core, authority, w))
  );
}

function agentOf(core: SpaceCore, space: Space, actor: string) {
  if (actor.startsWith('integration:')) return core.installations.get(space.id, actor.split(':')[1] ?? '')?.agent;
  return actor.startsWith('agent:') ? actor.slice(6) : undefined;
}

async function agentCanAct(core: SpaceCore, space: Space, actor: string, guestCan: GuestCan) {
  const installed = actor.startsWith('integration:');
  const initial = agentOf(core, space, actor);
  if (!initial || (installed && guestCan?.('agent:' + initial))) return false;
  const member = core.board.agentAccess.enabledWorker(initial)?.owner;
  if (!member || !(await core.board.postAccess(member, core.forum, 'write'))) return false;
  const agent = agentOf(core, space, actor);
  return !!agent && core.board.decisions.ownsAgent(member,agent);
}

type Acting = { core: SpaceCore; space: Space; authority: BoardAuthority; guestCan: GuestCan };

async function canAct({ core, space, authority, guestCan }: Acting, principal: string) {
  const actor = display(principal);
  if (actor === 'space:' + space.id) return true;
  const gen = managedGeneration(principal);
  if (gen) return managedCanAct(core, space, authority, gen);
  if (actor.startsWith('discord:')) {
    const member = actor.slice(8);
    return !!member && !!(await core.board.postAccess(member, core.forum, 'write'));
  }
  return agentCanAct(core, space, actor, guestCan);
}

export async function mount<T>(core: SpaceCore, space: Space, work: (authority: BoardAuthority) => Promise<T>, options: MountOptions = {}) {
  const { recoverSchedules = false, readerActor } = options;
  const guestCan = core.guests.policy(space.id);
  await using authority: BoardAuthority = await openBoardAuthority(
    core.nativeDir(space.id),
    {
      recoverSchedules, readerActor, guestCan,
      mentionAudience: (channel,text,principal)=>captureMentions({ core, space, authority, path: channel },text,display(principal)),
      settleChannelMentions: (path, text, found) => settleTypedMentions(text, found, {
        ...channelDirectory({ core, space, authority, path }),
        syncMembers: () => core.participants.sync(space.id, core.nativeDir(space.id))
      }),
      enqueueTask: (task) => core.timers.enqueue(space.id, task),
      canAct: (principal) => canAct({ core, space, authority, guestCan }, principal)
    },
    [...core.archives.middleware(space.id), ...core.postingRules.middleware(space.id)]
  );
  return await work(authority);
}

export async function sealed(space: Space, authority: BoardAuthority) {
  const { grants } = await native<{ grants: GrantView[] }>(authority, space.owner, '/grants');
  if (grants.some((g) => ['g1', 'g2', 'g3'].includes(g.id)) || !grants.some((g) => foundingGrant(g, space)))
    {throw new Error('The named Board authority failed its grant check. Restore its original storage.');}
}

async function activeIntegration(core: SpaceCore, authority: BoardAuthority, space: Space, binding: IntegrationBinding) {
  const spec = core.installations.get(space.id, binding.key);
  if (!spec || spec.channel !== binding.channel) throw denied();
  const { grants } = await native<{ grants: GrantView[] }>(authority, 'space:' + space.id, '/grants');
  const [current, duplicate] = installationGrants(grants).get(spec.key) ?? [];
  if (!current || duplicate || (binding.grant !== undefined && binding.grant !== current.grant.id) ||
      !sameGrant(current.grant, current.actor, spec.channel, integrationRights)) throw denied();
  return { actor: current.actor, installation: spec, grant: current.grant.id };
}

export function verifiedPickerMember(core: SpaceCore, reader: CheckedReader, interaction?: PickerInteraction) {
  if (interaction?.verifiedRead && interaction.forum === core.forum && reader.member === interaction.member) return interaction.member;
  return undefined;
}

type Opening = { core: SpaceCore; space: Space; who: Who; authority: BoardAuthority; reader: CheckedReader; binding?: IntegrationBinding };

async function admit({ core, space, who, authority, binding }: Opening) {
  try {
    await sealed(space, authority);
  } catch {
    if (who.actor === space.owner)
      {throw new Error('The named Board authority failed its grant check. Restore its original storage.');}
    throw denied();
  }
  if (binding && (who.role === 'reader' || core.guests.isGuest(space.id,who.actor))) throw denied();
}

function scopedApi({ core, space, who, authority, reader }: Opening, actor: string): Scoped['api'] {
  return async <R>(path: string, body?: unknown, profile?: DisplayProfile) => {
    const current = body === undefined ? core.who(reader) : await core.check(reader, 'write');
    requireSameReader(who, current);
    try {
      return await nativeCall<R>(authority, actor, path, { body, profile });
    } finally {
      if (body !== undefined) core.board.spaceChanged(space.id);
    }
  };
}

async function openScope(opening: Opening): Promise<Scoped> {
  const { core, space, who, authority, binding } = opening;
  await admit(opening);
  const service = binding && (await activeIntegration(core, authority, space, binding));
  if (service && who.actor !== 'agent:' + service.installation.agent) throw denied();
  const actor = service?.actor ?? who.actor;
  const api = scopedApi(opening, actor);
  const me = await api<Me>('/me');
  if (!canReadBoard(me)) throw denied();
  if (who.role !== 'reader') core.readPositions.enroll(space.id, actor, core.nativeDir(space.id));
  return { space, who: { ...who, actor }, api, me, authority, service };
}

export const readerActor = (who: Who) => (who.role === 'reader' ? who.actor : undefined);

export function use<T>(core: SpaceCore, request: UseRequest, work: (scope: Scoped) => Promise<T>) {
  const { reader, mode, binding, interaction } = request;
  if('installationAgent' in reader && !binding)throw denied();
  const name = boardName(request.name);
  const readAccess = (needed: Mode) => {
    interaction?.signal.throwIfAborted();
    if (needed === 'read' && verifiedPickerMember(core, reader, interaction) !== undefined) return core.who(reader);
    return core.check(reader, needed);
  };
  return core.serial(name, async () => {
    const who = await readAccess(mode);
    const space = core.row(name);
    if (!space?.ready) throw denied();
    const result = await mount(
      core,
      space,
      async (authority) => work(await openScope({ core, space, who, authority, reader, binding })),
      { readerActor: readerActor(who) }
    );
    requireSameReader(who, await readAccess('read'));
    return result;
  },mode);
}

export function useChannel<T>(core: SpaceCore, request: ChannelRequest, work: (scope: Scoped) => T | Promise<T>) {
  const { reader, name, path, mode, rights } = request;
  return use(core, { reader, name, mode }, async scope => {
    await channelAccess(scope.api, path, ...rights);
    return work(scope);
  });
}
