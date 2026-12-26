import { cachedPermission } from './board-permissions.js';
import { mentionGroups, visibleRecipients, type ChannelDirectory } from './board-mention-picker.js';
import { activityMentions } from './board-activity.js';
import { HttpError } from '@vercel/board';
import type { BoardAuthority } from './board-authority.js';
import type { SpaceCore } from './board-spaces-core.js';
import { native, readable } from './board-spaces-native.js';
import type { Explain, Space } from './board-spaces-types.js';

export type Audience = { core: SpaceCore; space: Space; authority: BoardAuthority; path: string };

export function participantVisibility({ core, authority, path }: Audience, verifiedMember?: string) {
  const forumRead = cachedPermission(owner => core.board.postAccess(owner, core.forum, 'read').then(Boolean));
  const route = '/grants/explain?' + new URLSearchParams({ channel: path });
  return (target: string) => readable(async () => {
    const owner = core.memberOwner(target);
    if (!owner) return false;
    const rights = await native<Explain>(authority, target, route);
    return rights.can.includes('read') && (owner === verifiedMember || await forumRead(owner));
  });
}
export function channelDirectory(audience: Audience, verifiedMember?: string): ChannelDirectory {
  const { core, space, path } = audience;
  const visibility = () => participantVisibility(audience, verifiedMember);
  // Resolving a Discord name can cross a permission change. Check the eventual recipients afresh.
  const mayName = visibility();
  return {
    store: core.store, forum: core.forum, space: space.id, path, people: core.allowedPeople,
    visibleNames: async target => (await mayName(target)) ? core.board.directoryNames('actor', target.slice(8)) : undefined,
    canSee: visibility()
  };
}
function agentReason(core: SpaceCore, actor: string, target: string, groups: Set<string>) {
  if (groups.has('myagents') && actor.startsWith('discord:') && core.memberOwner(target) === actor.slice(8))
    {return 'myagents';}
  return groups.has('agents') ? 'agents' : undefined;
}
export function groupReason(core: SpaceCore, actor: string, target: string, groups: Set<string>) {
  if (actor === target) return undefined;
  if (target.startsWith('agent:')) {
    const reason = agentReason(core, actor, target, groups);
    if (reason) return reason;
  } else if (groups.has('humans') && target.startsWith('discord:')) return 'humans';
  return groups.has('all') ? 'all' : undefined;
}
export function selectableMember(core: SpaceCore, space: string, path: string, target: string) {
  return !!core.participants.get(space, path, target)?.joined ||
    (target.startsWith('discord:') && core.allowedPeople.includes(target.slice(8)));
}
async function groupCandidates({ core, space, path }: Audience, actor: string, groups: Set<string>) {
  const candidates = new Map<string, string>();
  if (![...groups].some((g) => ['all', 'humans', 'agents', 'myagents'].includes(g))) return candidates;
  await core.participants.sync(space.id, core.nativeDir(space.id));
  for (const batch of core.participants.pages(space.id, path)) {
    for (const member of batch) {
      const reason = groupReason(core, actor, member.actor, groups);
      if (reason) candidates.set(member.actor, reason);
    }
  }
  return candidates;
}
async function checkPicked(audience: Audience, actor: string, recipients: Map<string, string>, groups: Set<string>) {
  const { core, space, authority, path } = audience;
  const pick = core.pickedWrites.get(authority);
  if (pick?.path !== path || pick.actor !== actor) return;
  const { target } = pick;
  if (!target.startsWith('@')) await core.participants.sync(space.id, core.nativeDir(space.id));
  const addressed = mentionGroups.includes(target)
    ? groups.has(target.slice(1)) && (target !== '@myagents' || actor.startsWith('discord:'))
    : recipients.get(target) === 'direct' && selectableMember(core, space.id, path, target);
  if (!addressed)
    {throw new HttpError(
      422,
      'recipient_unavailable',
      'This recipient is unavailable or the mention was removed. Choose again.'
    );}
}
export async function captureMentions(audience: Audience, text: string | null | undefined, actor: string) {
  const { core, space, authority, path } = audience;
  const body = text ?? '';
  if (!body.includes('@') && !core.pickedWrites.has(authority)) return undefined;
  const { direct, groups } = activityMentions(body, true);
  const candidates = await groupCandidates(audience, actor, groups);
  for (const target of direct) if (target !== actor && core.memberOwner(target)) candidates.set(target, 'direct');
  const canSee = participantVisibility(audience);
  const recipients = new Map<string, string>();
  for await (const [target, reason] of visibleRecipients([...candidates], ([candidate]) => canSee(candidate))) {
    recipients.set(target, reason);
  }
  await checkPicked(audience, actor, recipients, groups);
  return core.mentionRecords.capture(space.id, path, recipients);
}
