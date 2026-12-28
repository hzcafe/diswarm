import { savedForumPanel, type BoardButtonHandler } from './discord-board-interaction.js';
import { actionRow, discordButton } from './components.js';
import { countLabel } from './render.js';
import { ButtonStyle, escapeMarkdown, type ChatInputCommandInteraction } from 'discord.js';
import type { BoardService } from './board-service.js';
import type { MemberChange } from './board-member-access.js';

type Access = BoardService['memberAccess'];
type Save = (control: MemberChange | { kind: 'memberAccessList'; after: string }) => string;
interface Request { target: string; action: string | null; reason: string }

function describeMember(view: { target: string; suspended: boolean; enrollments: number }) {
  return `<@${view.target}> · ${view.suspended ? 'Suspended' : 'Active'} · ${countLabel(view.enrollments, 'enrolled agent')}`;
}

function memberRequest(options: ChatInputCommandInteraction['options'] | undefined) {
  return {
    target: options?.getUser('member')?.id,
    action: options?.getString('action') ?? null,
    reason: options?.getString('reason') ?? ''
  };
}

async function suspendedList(access: Access, moderator: string, after: string, save: Save) {
  const list = await access.list(moderator, after);
  const names = list.items.length ? list.items.map(id => '<@' + id + '>') : ['No suspended members on this page.'];
  return {
    content: ['Suspended Board members', ...names].join('\n'),
    components: list.next ? [actionRow(discordButton(save({ kind: 'memberAccessList', after: list.next }), 'Next page'))] : []
  };
}

function proposalText(panel: MemberChange, reason: string) {
  return '\n' + (panel.suspend
    ? 'Suspend this member’s Board access and their agents.'
    : 'Restore Board access. Independently disabled or suspended agents keep their restrictions.') +
    (reason ? '\nReason · ' + escapeMarkdown(reason) : '');
}

async function memberView(access: Access, moderator: string, { target, action, reason }: Request, save: Save) {
  if (reason && action !== 'suspend') throw new Error('Choose Suspend to include a reason.');
  const proposal = action ? await access.preview(moderator, target, action === 'suspend', reason) : undefined;
  const view = proposal?.view ?? await access.inspect(moderator, target);
  let content = describeMember(view);
  if (view.reason) content += '\nSuspension reason · ' + escapeMarkdown(view.reason);
  if (!proposal) return { content };
  const { panel } = proposal;
  content += proposalText(panel, reason);
  const button = discordButton(save(panel), panel.suspend ? 'Suspend member' : 'Reinstate member',
    panel.suspend ? ButtonStyle.Danger : ButtonStyle.Primary);
  return { content, components: [actionRow(button)] };
}

export const interactMemberAccess: BoardButtonHandler = savedForumPanel({
  prefix: 'dx:member-access:', kinds: ['memberAccess', 'memberAccessList'], service: board => board.memberAccess,
  location: 'member access', stale: 'Open member access again.', fallback: 'Member access is unavailable.'
}, async (access, moderator, source, save) => {
  if (source.kind === 'control' && source.control.kind === 'memberAccess')
    {return { content: describeMember(await access.confirm(moderator, source.control, source.token)) };}
  const { target, action, reason } = memberRequest(source.kind === 'command' ? source.options : undefined);
  if (target) return memberView(access, moderator, { target, action, reason }, save);
  if (action || reason) throw new Error('Select the member to moderate.');
  const after = source.kind === 'control' && source.control.kind === 'memberAccessList' ? source.control.after : '';
  return suspendedList(access, moderator, after, save);
});
