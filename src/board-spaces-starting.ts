import { randomUUID } from 'node:crypto';
import type { ChannelView, GrantView } from '@vercel/board';
import type { BoardAuthority } from './board-authority.js';
import type { StartingChannel } from './board-enrollment-invites.js';
import type { GuestAction, GuestPanel } from './board-guests.js';
import type { SpaceCore } from './board-spaces-core.js';
import { mount, sealed, use } from './board-spaces-access.js';
import { channelAccess, existingChannel, foundingGrant, native, occupied } from './board-spaces-native.js';
import { SpaceUnavailable, boardName, denied, exact, user, type Scoped, type Space, type SpaceReader } from './board-spaces-types.js';

type Authorized = { name: string; space: string; channels: Array<{ path: string; writing: boolean; manager: boolean }> };
export type GuestAccessArgs = {
  member: string;
  input: string;
  target: string;
  action?: GuestAction;
  path?: string;
  confirmation?: { panel: GuestPanel; request: string };
};
type GuestResult = { view: ReturnType<SpaceCore['guests']['view']>; panel?: GuestPanel };
type GuestRequest = { name: string; target: string; action: GuestAction; path: string; manager: boolean };

async function startingRights(core: SpaceCore, scope: Scoped, path: string) {
  const { can } = await existingChannel(scope.api, path);
  const manager = can.includes('manage');
  const inherited = core.guests.isGuest(scope.space.id, scope.who.actor);
  return {
    board: scope.space.name,
    space: scope.space.id,
    path,
    manager,
    canInvite: manager || inherited,
    canWrite:
      (manager || (inherited && can.includes('post'))) && !core.archives.state(scope.space.id, path).archived
  };
}
export function startingChannel(core: SpaceCore, member: string, name: string, path: string) {
  return use(core, { reader: { member }, name, mode: 'read' }, (scope) => startingRights(core, scope, path));
}
async function visibleStarting(core: SpaceCore, member: string, channel: StartingChannel) {
  try {
    return await use(core, { reader: { member }, name: channel.board, mode: 'read' }, async (scope) => {
      if (scope.space.id !== channel.space) throw denied();
      await existingChannel(scope.api, channel.path);
      return { channel, epoch: core.policyEpoch.get(channel.space) };
    });
  } catch (error) {
    if (!(error instanceof SpaceUnavailable)) throw error;
    return undefined;
  }
}
export async function visibleStartingChannels(core: SpaceCore, member: string, channels: StartingChannel[]) {
  const seen: Array<{ channel: StartingChannel; epoch?: number }> = [];
  for (const channel of channels) {
    const found = await visibleStarting(core, member, channel);
    if (found) seen.push(found);
  }
  await core.check({ member }, 'read');
  if (seen.some(({ channel, epoch }) => core.policyEpoch.get(channel.space) !== epoch)) throw denied();
  return seen.map((s) => s.channel);
}
async function authorizeGroup(core: SpaceCore, scope: Scoped, name: string, channels: StartingChannel[]): Promise<Authorized> {
  const rights = [];
  for (const channel of channels) {
    if (scope.space.id !== channel.space || scope.space.name !== channel.board) throw denied();
    const current = await startingRights(core, scope, channel.path);
    if (!current.canInvite || (channel.writing && !current.canWrite)) throw denied();
    rights.push({ path: channel.path, writing: channel.writing, manager: current.manager });
  }
  return { name, space: scope.space.id, channels: rights };
}
async function commitStarting<T>(core: SpaceCore, member: string, authorized: Authorized[], commit: (grant: (agent: string) => void) => T) {
  await core.check({ member }, 'write');
  const state = { applied: false };
  const result = commit((agent) => {
    for (const group of authorized) core.guests.enroll(group, member, agent);
    state.applied = true;
  });
  if (!state.applied) return result;
  for (const group of authorized) {
    core.advancePolicy(group.space);
    core.board.spaceChanged(group.space);
  }
  return result;
}
export async function withStartingChannels<T>(
  core: SpaceCore,
  member: string,
  channels: StartingChannel[],
  commit: (grant: (agent: string) => void) => T
): Promise<T> {
  // Each authority is locked in name order and held through the transaction that creates the identity,
  // guest grants and use receipt. Name order keeps two enrollments from waiting on each other.
  const groups = Map.groupBy(channels, channel => boardName(channel.board));
  const names = [...groups.keys()].toSorted();
  const authorized: Authorized[] = [];
  const lock = async (index: number): Promise<T> => {
    const name = names[index];
    if (name === undefined) return commitStarting(core, member, authorized, commit);
    return use(core, { reader: { member }, name, mode: 'write' }, async (scope) => {
      authorized.push(await authorizeGroup(core, scope, name, groups.get(name) ?? []));
      return lock(index + 1);
    });
  };
  return lock(0);
}
async function guestManager(scope: Scoped, request: Omit<GuestRequest, 'name' | 'target'> & { ownAgent: boolean }) {
  const { path, action, manager, ownAgent } = request;
  if (!path) return manager;
  exact(path);
  const rights = await channelAccess(scope.api, path);
  if (manager && !rights.can.includes('manage')) throw denied();
  const promoted = ownAgent && rights.can.includes('manage') && ['invite-read', 'invite-write', 'withdraw'].includes(action);
  if (!(await occupied(scope.api, path))) throw denied();
  return manager || promoted;
}
function applyGuest(core: SpaceCore, scope: Scoped, request: GuestRequest, confirmation: { panel: GuestPanel; request: string }) {
  const p = confirmation.panel;
  const { space, who } = scope;
  if (p.space !== space.id || p.name !== request.name || p.target !== request.target || p.action !== request.action || p.path !== request.path)
    {throw denied();}
  core.guests.apply(p, who.actor, confirmation.request, request.manager);
  core.advancePolicy(space.id);
  core.board.spaceChanged(space.id);
  return { view: core.guests.view(space.id, request.target) };
}
function previewGuest(core: SpaceCore, { space, who }: Scoped, request: GuestRequest) {
  const { name, target, action, path, manager } = request;
  const revision = core.guests.validate({ space: space.id, actor: who.actor, target, action, path, manager });
  const panel: GuestPanel = { kind: 'guestAccess', name, space: space.id, target, action, path, revision };
  return { view: core.guests.view(space.id, target), panel };
}
function guestOwner(core: SpaceCore, scope: Scoped, member: string, target: string) {
  const canManage = scope.me.can['*']?.includes('manage') === true;
  const owner = core.guests.owner(target);
  const ownAgent = target.startsWith('agent:') && owner === member;
  if (!owner || (!canManage && !ownAgent && scope.who.actor !== target)) throw denied();
  return { owner, ownAgent, canManage };
}
export function guestAccess(core: SpaceCore, { member, input, target, action, path = '', confirmation }: GuestAccessArgs) {
  const name = boardName(input);
  return use(core, { reader: { member }, name, mode: action ? 'write' : 'read' }, async (scope): Promise<GuestResult> => {
    const { who, space } = scope;
    const { owner, ownAgent, canManage } = guestOwner(core, scope, member, target);
    if (!action) return { view: core.guests.view(space.id, target) };
    if (space.owner === target || !core.allowedPeople.includes(owner)) throw denied();
    const manager = await guestManager(scope, { path, action, manager: canManage, ownAgent });
    if (!manager && !(ownAgent && core.guests.isGuest(space.id, who.actor))) throw denied();
    await core.check({ member }, 'write');
    const request = { name, target, action, path, manager };
    return confirmation ? applyGuest(core, scope, request, confirmation) : previewGuest(core, scope, request);
  });
}
async function foundBoard(authority: BoardAuthority, actor: string, space: Space) {
  const grants = (await native<{ grants: GrantView[] }>(authority, actor, '/grants')).grants;
  if (!grants.some((g) => foundingGrant(g, space))) {
    const empty = await native<{ channels: ChannelView[] }>(authority, actor, '/channels?limit=1');
    if (
      empty.channels.length ||
      grants.length !== 3 ||
      !['g1', 'g2', 'g3'].every((id) => grants.some((g) => g.id === id))
    )
      {throw new Error('The existing authority does not match this Board registration.');}
    await native(authority, actor, '/grants', {
      principals: [user(actor), user('space:' + space.id)],
      can: { '*': 'all' }
    });
  }
  for (const id of ['g1', 'g2', 'g3'])
    {if (grants.some((g) => g.id === id)) await native(authority, actor, '/grants/' + id + '/revoke', {});}
}
export async function create(core: SpaceCore, reader: SpaceReader, input: string) {
  const name = boardName(input);
  if (!reader.member || !core.operators.includes(reader.member)) throw denied();
  return core.serial(name, async () => {
    const who = await core.check(reader, 'write');
    core.store.db
      .query('INSERT OR IGNORE INTO board_spaces(forum,name,id,owner) VALUES(?,?,?,?)')
      .run(core.forum, name, randomUUID(), who.actor);
    const space = core.row(name);
    if (space?.owner !== who.actor) throw denied();
    await mount(core, space, async (authority) => {
      if (!space.ready) await foundBoard(authority, who.actor, space);
      await sealed(space, authority);
      await core.check(reader, 'write');
      core.store.db.query('UPDATE board_spaces SET ready=1 WHERE id=?').run(space.id);
    });
    return { id: space.id, name };
  },'write');
}
