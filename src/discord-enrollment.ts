import { savedForumPanel } from './discord-board-interaction.js';
import { selectRow, buttonRows, discordButton, type ControlRows } from './components.js';
import { enrollmentChannels } from './discord-enrollment-channels.js';
import { type ButtonBuilder, ButtonStyle, type ButtonInteraction, type StringSelectMenuInteraction } from 'discord.js';
import { enrollmentInviteStatus, type EnrollmentInviteControl } from './board-enrollment-invites.js';
import type { BoardService } from './board-service.js';

type Save = (control: EnrollmentInviteControl) => string;
interface Panel { board: BoardService; member: string; save: Save; rows: ControlRows; buttons: ButtonBuilder[] }
type Target = { id: string | null | undefined; after: number };
const reopen = () => new Error('Open the invitations again.');

const button = (panel: Panel, label: string, control: EnrollmentInviteControl, style = ButtonStyle.Secondary) =>
  panel.buttons.push(discordButton(panel.save(control), label, style));

/** Applies a saved control and returns the invitation or page it leads to. */
async function controlTarget(panel: Panel, input: ButtonInteraction | StringSelectMenuInteraction, control: Exclude<EnrollmentInviteControl, { kind: 'enrollmentChannels' }>): Promise<Target> {
  if (control.kind === 'enrollmentPicker') {
    const choice = input.isStringSelectMenu() ? input.values[0] : undefined;
    if (!choice || !control.ids.includes(choice)) throw reopen();
    return { id: choice, after: 0 };
  }
  if (!input.isButton()) throw reopen();
  if (control.kind === 'enrollmentInvite') await panel.board.enrollmentInvites.change(panel.member, control);
  return { id: 'id' in control ? control.id : undefined, after: 'after' in control ? control.after : 0 };
}

type Invite = Awaited<ReturnType<BoardService['enrollmentInvites']['history']>>['invite'];
function inviteLines(invite: Invite, status: string) {
  return [
    '**Worker invitation** · ' + status,
    '`' + invite.id + '` · <@' + invite.owner + '>',
    invite.name ? 'Agent name · `' + invite.name + '`' : 'Agent name · chosen on the host',
    'Enrollments · ' + invite.used + ' / ' + (invite.capacity ?? 'unlimited'),
    invite.expires === null ? 'No expiry' : 'Expires <t:' + Math.floor(invite.expires / 1000) + ':R>'
  ];
}

async function inviteView(panel: Panel, id: string, after: number) {
  const { board, member } = panel;
  const { invite, version, channelCount, decisions, agents, next } = await board.enrollmentInvites.history(member, id, after);
  const status = enrollmentInviteStatus(invite);
  const lines = inviteLines(invite, status);
  if (board.spaces || channelCount) {
    lines.push('Starting channels · ' + channelCount);
    button(panel, 'Starting channels', { kind: 'enrollmentChannels', id, view: 'selected', after: 0, version });
  }
  for (const { state, member: reviewer, time } of decisions)
    {lines.push((state === 'active' ? 'Activated' : 'Revoked') + ` by <@${reviewer}> <t:${Math.floor(time / 1000)}:R>`);}
  for (const agent of agents) lines.push('`' + agent.name + '` · `' + agent.agent + '`');
  if (next !== null) button(panel, 'More enrolled agents', { kind: 'enrollmentUsers', id, after: next });
  inviteDecisions(panel, { invite, status, version, lines });
  return lines.join('\n');
}

function inviteDecisions(panel: Panel, { invite, status, version, lines }: { invite: Invite; status: string; version: number; lines: string[] }) {
  const change = { kind: 'enrollmentInvite' as const, id: invite.id, state: invite.state, version };
  if (status === 'Awaiting owner' && panel.member === invite.owner) {
    lines.push('Match this ID to the one printed on your host before activating.');
    button(panel, 'Activate invitation', { ...change, action: 'activate' }, ButtonStyle.Primary);
  }
  if (invite.state !== 'revoked' && status !== 'Expired')
    {button(panel, 'Revoke invitation', { ...change, action: 'revoke' }, ButtonStyle.Danger);}
}

async function listView(panel: Panel, after: number) {
  const page = await panel.board.enrollmentInvites.list(panel.member, after);
  if (page.items.length) {
    const token = panel.save({ kind: 'enrollmentPicker', ids: page.items.map(i => i.id) });
    panel.rows.push(selectRow(token, 'Choose an invitation', page.items.map(i => ({
      label: (i.name ?? 'Any agent name') + ' · ' + i.id.slice(0, 8),
      description: enrollmentInviteStatus(i) + ' · ' + i.owner,
      value: i.id
    }))));
  }
  if (page.next !== null) button(panel, 'Next page', { kind: 'enrollmentList', after: page.next });
  return page.items.length ? '**Worker invitations**' : 'No worker invitations on this page.';
}

export const interactEnrollment = savedForumPanel({
  prefix: 'dx:enroll:', kinds: ['enrollmentInvite', 'enrollmentChannels', 'enrollmentUsers', 'enrollmentList', 'enrollmentPicker'],
  service: board => board, location: 'invitations', stale: 'Open the invitations again.', fallback: 'Invitation unavailable.',
  clear: { embeds: [], files: [], attachments: [] }
}, async (board, member, source, save) => {
  const panel: Panel = { board, member, save, rows: [], buttons: [] };
  let target: Target = { id: undefined, after: 0 };
  if (source.kind === 'command') target = { id: source.options.getString('id'), after: 0 };
  else if (source.control.kind === 'enrollmentChannels') return enrollmentChannels(source.input, board, source.control, save);
  else target = await controlTarget(panel, source.input, source.control);
  const content = target.id ? await inviteView(panel, target.id, target.after) : await listView(panel, target.after);
  return { content, components: [...panel.rows, ...buttonRows(panel.buttons)] };
});
