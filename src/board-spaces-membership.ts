import { cachedPermission } from './board-permissions.js';
import { cursorPage } from './pagination.js';
import { boardPrincipal } from './board-authority.js';
import { groupChoices, mentionCandidates, mentionGroups, pickerQuery, visibleRecipients, type MentionOption } from './board-mention-picker.js';
import type { ChannelMember } from './board-channel-members.js';
import type { SpaceCore } from './board-spaces-core.js';
import { use, verifiedPickerMember } from './board-spaces-access.js';
import { channelDirectory, groupReason, participantVisibility, selectableMember } from './board-spaces-audience.js';
import { settle } from './board-spaces-mutation.js';
import { existingChannel } from './board-spaces-native.js';
import { denied, digestRequest, display, type PickerInteraction, type Rights, type Scoped, type SpaceReader } from './board-spaces-types.js';

export type CandidateArgs = { reader: SpaceReader; name: string; path: string; search?: string; cursor?: string; interaction?: PickerInteraction };
export type RecipientArgs = { reader: SpaceReader; name: string; path: string; target: string };
export type MembersArgs = { reader: SpaceReader; name: string; path: string; after?: string; group?: string };
export type MemberChangeArgs = { reader: SpaceReader; name: string; path: string; target: string; join: boolean; edit?: { expected: number; request: string } };
export type ArchiveArgs = { reader: SpaceReader; name: string; path: string; expected: number; archived: boolean; request: string };

const audienceOf = (core: SpaceCore, scope: Scoped, path: string) => ({ core, space: scope.space, authority: scope.authority, path });
const recipientUnavailable = () => new Error('This recipient is unavailable. Choose again.');

async function membershipScope(core: SpaceCore, scope: Scoped, path: string) {
  const rights = await existingChannel(scope.api, path);
  await core.participants.sync(scope.space.id, core.nativeDir(scope.space.id));
  return { rights, self: core.participants.get(scope.space.id, path, scope.who.actor) };
}
function membershipPolicy(core: SpaceCore, { space, who }: Scoped, rights: Rights[], joined: boolean) {
  const manage = rights.includes('manage'); const post = rights.includes('post');
  const invite = manage || (joined && post);
  const guest = core.guests.isGuest(space.id, who.actor);
  const ownAgentOf = (target: string) =>
    who.actor.startsWith('discord:') && target.startsWith('agent:') && core.memberOwner(target) === who.member;
  return { post, invite, allows: (target: string, addedBy: string | undefined, join: boolean) => {
    const own = who.actor === target;
    const ownAgent = ownAgentOf(target);
    if (guest && !own && !ownAgent) return false;
    return join ? invite || (own && post) : manage || own || ownAgent || addedBy === who.actor;
  } };
}
function savedSearch(core: SpaceCore, scope: Scoped, search: { context: string; cursor?: string; query: string }) {
  if (!search.cursor) return undefined;
  const saved = core.board.browser.load(scope.who.actor, search.context, search.cursor);
  if (saved.kind !== 'mentionCandidates' || saved.query !== search.query)
    {throw new Error('Reopen the original recipient search.');}
  return saved;
}
export function candidates(core: SpaceCore, { reader, name, path, search = '', cursor, interaction }: CandidateArgs) {
  const signal = interaction?.signal;
  const query = pickerQuery(search);
  return use(core, { reader, name, mode: 'read', interaction }, async (scope) => {
    signal?.throwIfAborted();
    await membershipScope(core, scope, path);
    const context = JSON.stringify(['mention-candidates', scope.space.id, path]);
    const saved = savedSearch(core, scope, { context, cursor, query });
    const found = await mentionCandidates({
      ...channelDirectory(audienceOf(core, scope, path), verifiedPickerMember(core, reader, interaction)),
      actor: scope.who.actor, query, after: saved?.after, signal
    });
    signal?.throwIfAborted();
    const next = found.after && !signal
      ? core.board.browser.save(scope.who.actor, context, { kind: 'mentionCandidates', query, after: found.after })
      : null;
    return { items: found.items, groups: cursor ? [] : groupChoices(scope.who.actor, query), next };
  });
}
async function namedRecipient(core: SpaceCore, scope: Scoped, path: string, target: string): Promise<MentionOption> {
  const { space, who, authority } = scope;
  const selectable = () => target !== who.actor && selectableMember(core, space.id, path, target) &&
    participantVisibility({ core, space, authority, path })(target);
  if (!(await selectable())) throw recipientUnavailable();
  const joined = () => !!core.participants.get(space.id, path, target)?.joined;
  if (target.startsWith('discord:')) {
    const id = target.slice(8);
    const person = (await core.board.directoryNames('actor', id))[0] || id;
    if (!person || !(await selectable())) throw recipientUnavailable();
    return { name: person, target, kind: 'person', joined: joined(), yours: false };
  }
  const agent = core.store.db.query<{ name: string; owner: string }, [string, string]>(
    'SELECT name,owner FROM board_agents WHERE forum=? AND agent=?').get(core.forum, target.slice(6));
  if (!agent?.name || !(await selectable())) throw recipientUnavailable();
  return { name: agent.name, target, kind: 'agent', joined: joined(), yours: who.actor === 'discord:' + agent.owner };
}
export function mentionRecipient(core: SpaceCore, { reader, name, path, target }: RecipientArgs): Promise<MentionOption> {
  return use(core, { reader, name, mode: 'read' }, async (scope) => {
    const { rights } = await membershipScope(core, scope, path);
    core.archives.requireOpen(scope.space.id, path);
    if (!rights.can.includes('post') || !(await core.board.postAccess(scope.who.member, core.forum, 'write')))
      {throw denied();}
    if (!mentionGroups.includes(target)) return namedRecipient(core, scope, path, target);
    const group = groupChoices(scope.who.actor, '').find(g => g.target === target);
    if (!group) throw recipientUnavailable();
    return group;
  });
}
async function visibleMembers(core: SpaceCore, scope: Scoped, path: string, page: { after: string; group: string }) {
  const groups = new Set([page.group]);
  const items: ChannelMember[] = [];
  const visibleToChannel = cachedPermission(participantVisibility(audienceOf(core, scope, path)));
  for (const batch of core.participants.pages(scope.space.id, path, page.after)) {
    const matching = page.group ? batch.filter(r=>groupReason(core, scope.who.actor,r.actor,groups)) : batch;
    for await (const member of visibleRecipients(matching, r => visibleToChannel(r.actor))) items.push(member);
    if (items.length > 12) break;
  }
  return { items, visibleToChannel };
}
export function members(core: SpaceCore, { reader, name, path, after = '', group = '' }: MembersArgs) {
  if (!['', 'all', 'humans', 'agents', 'myagents'].includes(group))
    {throw new Error('Choose all, humans, agents or myagents.');}
  return use(core, { reader, name, mode: 'read' }, async (scope) => {
    const { rights, self } = await membershipScope(core, scope, path);
    const { items, visibleToChannel } = await visibleMembers(core, scope, path, { after, group });
    const write = !!(await core.board.postAccess(scope.who.member, core.forum, 'write'));
    const open = !core.archives.state(scope.space.id, path).archived;
    const joined = !!self?.joined;
    const policy = membershipPolicy(core, scope, rights.can, joined);
    const page = cursorPage(items, 12, item => item.actor);
    const listed = await Promise.all(
      page.items.map(async (r) => ({
        actor: r.actor,
        addedAt: r.addedAt,
        addedBy: (await visibleToChannel(r.addedBy)) ? r.addedBy : null,
        version: r.version,
        canRemove: write && policy.allows(r.actor, r.addedBy, false)
      }))
    );
    return {
      items: listed,
      next: page.next,
      self: { actor: scope.who.actor, joined, version: self?.version ?? 0 },
      canJoin: write && open && policy.post,
      canLeave: write && joined,
      canAdd: write && open && policy.invite
    };
  });
}
const memberState = (current: ReturnType<SpaceCore['participants']['get']>) => ({ joined: !!current?.joined, version: current?.version ?? 0 });
type MemberEdit = { path: string; target: string; join: boolean; edit: { expected: number; request: string } };
function applyMemberChange(core: SpaceCore, scope: Scoped, { path, target, join, edit }: MemberEdit) {
  const member = core.participants.change(scope.space.id, path, {
    by: scope.who.actor,
    target,
    join,
    expected: edit.expected,
    request: digestRequest(edit.request),
    checkNew: () => {
      if (join) core.archives.requireOpen(scope.space.id, path);
    }
  });
  return { actor: target, joined: !!member.joined, version: member.version };
}
export function memberChange(core: SpaceCore, { reader, name, path, target, join, edit }: MemberChangeArgs) {
  return use(core, { reader, name, mode: edit ? 'write' : 'read' }, async (scope) => {
    const { self, rights } = await membershipScope(core, scope, path);
    const policy = membershipPolicy(core, scope, rights.can, !!self?.joined);
    const current = core.participants.get(scope.space.id, path, target);
    if (!policy.allows(target, current?.addedBy, join)) throw denied();
    if (join && !edit) core.archives.requireOpen(scope.space.id, path);
    await core.check(reader, 'write');
    if (!(await participantVisibility(audienceOf(core, scope, path))(target))) throw denied();
    core.who(reader);
    if (!edit) return { actor: target, ...memberState(current) };
    return applyMemberChange(core, scope, { path, target, join, edit });
  });
}
async function describeChannel(core: SpaceCore, scope: Scoped, path: string) {
  const { api, space, who } = scope;
  const rights = await existingChannel(api, path);
  await core.participants.sync(space.id,core.nativeDir(space.id),path);
  const origin = core.participants.origin(space.id,path);
  const authorized = rights.can.includes('manage') || (rights.can.includes('post') &&
    origin?.principal === boardPrincipal(who.actor) && !core.guests.isGuest(space.id,who.actor));
  return { path, createdBy: origin?.principal ? display(origin.principal) : null, createdAt: origin?.created ?? null,
    canArchive: authorized && !!(await core.board.postAccess(who.member, core.forum, 'write')),
    ...core.archives.state(space.id,path) };
}
export function channelInfo(core: SpaceCore, reader: SpaceReader, name: string, path: string) {
  return use(core, { reader, name, mode: 'read' }, scope => describeChannel(core, scope, path));
}
export function changeArchive(core: SpaceCore, { reader, name, path, expected, archived, request }: ArchiveArgs) {
  return use(core, { reader, name, mode: 'write' }, async scope => {
    const described = await describeChannel(core, scope, path);
    if (!described.canArchive) throw denied();
    await settle(core, scope, '');
    await core.check(reader, 'write');
    const state = core.archives.change(scope.space.id, path, { actor: scope.who.actor, request: digestRequest(request), expected, archived });
    core.board.spaceChanged(scope.space.id);
    return state;
  });
}
