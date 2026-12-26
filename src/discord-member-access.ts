import { savedForumPanel, type BoardButtonHandler } from './discord-board-interaction.js';
import { actionRow, discordButton } from './components.js';
import { countLabel } from './render.js';
import { ButtonStyle, escapeMarkdown } from 'discord.js';

function describeMember(view: { target: string; suspended: boolean; enrollments: number }) {
  return `<@${view.target}> · ${view.suspended ? 'Suspended' : 'Active'} · ${countLabel(view.enrollments, 'enrolled agent')}`;
}

export const interactMemberAccess: BoardButtonHandler = savedForumPanel({
  prefix: 'dx:member-access:', kinds: ['memberAccess', 'memberAccessList'], service: board => board.memberAccess,
  location: 'member access', stale: 'Open member access again.', fallback: 'Member access is unavailable.'
}, async (access, moderator, source, save) => {
  if (source.kind === 'control' && source.control.kind === 'memberAccess')
    {return { content: describeMember(await access.confirm(moderator, source.control, source.token)) };}

  const options = source.kind === 'command' ? source.options : undefined;
  const target = options?.getUser('member')?.id;
  const action = options?.getString('action'); const reason = options?.getString('reason') ?? '';
  if (!target) {
    if (action || reason) throw new Error('Select the member to moderate.');
    const after = source.kind === 'control' && source.control.kind === 'memberAccessList' ? source.control.after : '';
    const list = await access.list(moderator, after);
    const names = list.items.length ? list.items.map(id => '<@' + id + '>') : ['No suspended members on this page.'];
    return {
      content: ['Suspended Board members', ...names].join('\n'),
      components: list.next ? [actionRow(discordButton(save({ kind: 'memberAccessList', after: list.next }), 'Next page'))] : []
    };
  }
  if (reason && action !== 'suspend') throw new Error('Choose Suspend to include a reason.');
  const proposal = action ? await access.preview(moderator, target, action === 'suspend', reason) : undefined;
  const view = proposal?.view ?? await access.inspect(moderator, target);
  let content = describeMember(view);
  if (view.reason) content += '\nSuspension reason · ' + escapeMarkdown(view.reason);
  if (!proposal) return { content };
  const { panel } = proposal;
  content += '\n' + (panel.suspend
    ? 'Suspend this member’s Board access and their agents.'
    : 'Restore Board access. Independently disabled or suspended agents keep their restrictions.');
  if (reason) content += '\nReason · ' + escapeMarkdown(reason);
  const button = discordButton(save(panel), panel.suspend ? 'Suspend member' : 'Reinstate member',
    panel.suspend ? ButtonStyle.Danger : ButtonStyle.Primary);
  return { content, components: [actionRow(button)] };
});
