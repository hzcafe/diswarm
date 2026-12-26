import { savedForumPanel } from './discord-board-interaction.js';
import { selectRow, buttonRows, discordButton, type ControlRows } from './components.js';
import { enrollmentChannels } from './discord-enrollment-channels.js';
import { type ButtonBuilder, ButtonStyle } from 'discord.js';
import { enrollmentInviteStatus, type EnrollmentInviteControl } from './board-enrollment-invites.js';

export const interactEnrollment = savedForumPanel({
  prefix: 'dx:enroll:', kinds: ['enrollmentInvite', 'enrollmentChannels', 'enrollmentUsers', 'enrollmentList', 'enrollmentPicker'],
  service: board => board, location: 'invitations', stale: 'Open the invitations again.', fallback: 'Invitation unavailable.',
  clear: { embeds: [], files: [], attachments: [] }
}, async (board, member, source, save) => {
  const registry = board.enrollmentInvites;
  let id = source.kind === 'command' ? source.options.getString('id') : undefined;
  let after = 0;
  if (source.kind === 'control') {
    const { input, control } = source;
    switch (control.kind) {
      case 'enrollmentChannels': return enrollmentChannels(input, board, control, save);
      case 'enrollmentPicker':
        if (!input.isStringSelectMenu() || !control.ids.includes(input.values[0]!)) throw new Error('Open the invitations again.');
        id = input.values[0];
        break;
      case 'enrollmentInvite':
      case 'enrollmentList':
      case 'enrollmentUsers':
        if (!input.isButton()) throw new Error('Open the invitations again.');
        if (control.kind === 'enrollmentInvite') await registry.change(member, control);
        if ('id' in control) id = control.id;
        if ('after' in control) after = control.after;
    }
  }
  const rows: ControlRows = []; const buttons: ButtonBuilder[] = [];
  const button = (label: string, control: EnrollmentInviteControl, style = ButtonStyle.Secondary) =>
    buttons.push(discordButton(save(control), label, style));
  let content: string;
  if (id) {
    const { invite, version, channelCount, decisions, agents, next } = await registry.history(member, id, after);
    const status = enrollmentInviteStatus(invite);
    const change = { kind: 'enrollmentInvite' as const, id: invite.id, state: invite.state, version };
    const lines = [
      '**Worker invitation** · ' + status,
      '`' + invite.id + '` · <@' + invite.owner + '>',
      invite.name ? 'Agent name · `' + invite.name + '`' : 'Agent name · chosen on the host',
      'Enrollments · ' + invite.used + ' / ' + (invite.capacity ?? 'unlimited'),
      invite.expires === null ? 'No expiry' : 'Expires <t:' + Math.floor(invite.expires / 1000) + ':R>'
    ];
    if (board.spaces || channelCount) {
      lines.push('Starting channels · ' + channelCount);
      button('Starting channels', { kind: 'enrollmentChannels', id, view: 'selected', after: 0, version });
    }
    for (const { state, member: reviewer, time } of decisions)
      {lines.push((state === 'active' ? 'Activated' : 'Revoked') + ` by <@${reviewer}> <t:${Math.floor(time / 1000)}:R>`);}
    for (const agent of agents) lines.push('`' + agent.name + '` · `' + agent.agent + '`');
    if (next !== null) button('More enrolled agents', { kind: 'enrollmentUsers', id, after: next });
    if (status === 'Awaiting owner' && member === invite.owner) {
      lines.push('Match this ID to the one printed on your host before activating.');
      button('Activate invitation', { ...change, action: 'activate' }, ButtonStyle.Primary);
    }
    if (invite.state !== 'revoked' && status !== 'Expired')
      {button('Revoke invitation', { ...change, action: 'revoke' }, ButtonStyle.Danger);}
    content = lines.join('\n');
  } else {
    const page = await registry.list(member, after);
    content = page.items.length ? '**Worker invitations**' : 'No worker invitations on this page.';
    if (page.items.length) {
      const token = save({ kind: 'enrollmentPicker', ids: page.items.map(i => i.id) });
      rows.push(selectRow(token, 'Choose an invitation', page.items.map(i => ({
        label: (i.name ?? 'Any agent name') + ' · ' + i.id.slice(0, 8),
        description: enrollmentInviteStatus(i) + ' · ' + i.owner,
        value: i.id
      }))));
    }
    if (page.next !== null) button('Next page', { kind: 'enrollmentList', after: page.next });
  }
  return { content, components: [...rows, ...buttonRows(buttons)] };
});
