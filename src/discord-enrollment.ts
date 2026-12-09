import { savedForumPanel } from './discord-board-interaction.js';
import { selectRow, actionRow, discordButton, type ControlRows } from './components.js';
import { enrollmentChannels } from './discord-enrollment-channels.js';
import {
  type ButtonBuilder,
  ButtonStyle
} from 'discord.js';
import { enrollmentInviteStatus } from './board-enrollment-invites.js';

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
        if (!input.isStringSelectMenu() || !control.ids.includes(input.values[0]!)) throw Error('Open the invitations again.');
        id = input.values[0];
        break;
      case 'enrollmentInvite':
      case 'enrollmentList':
      case 'enrollmentUsers':
        if (!input.isButton()) throw Error('Open the invitations again.');
        if (control.kind === 'enrollmentInvite') await registry.change(member, control);
        if ('id' in control) id = control.id;
        if ('after' in control) after = control.after;
    }
  }
  const buttons: ButtonBuilder[] = [],
    rows: ControlRows = [];
  let content: string;
  if (id) {
    const history = await registry.history(member, id, after);
    const { invite } = history;
    const status = enrollmentInviteStatus(invite);
    const line = (
      action: 'activate' | 'revoke',
      label: string,
      style: ButtonStyle.Primary | ButtonStyle.Danger
    ) =>
      discordButton(
        save({
          kind: 'enrollmentInvite',
          id: invite.id,
          state: invite.state,
          action,
          version: history.version
        }),
        label,
        style
      );
    content = [
      '**Worker invitation** · ' + status,
      '`' + invite.id + '` · <@' + invite.owner + '>',
      invite.name ? 'Agent name · `' + invite.name + '`' : 'Agent name · chosen on the host',
      'Enrollments · ' + invite.used + ' / ' + (invite.capacity ?? 'unlimited'),
      invite.expires === null ? 'No expiry' : 'Expires <t:' + Math.floor(invite.expires / 1000) + ':R>'
    ].join('\n');
    if (board.spaces || history.channelCount) {
      content += '\nStarting channels · ' + history.channelCount;
      buttons.push(
        discordButton(
          save({
            kind: 'enrollmentChannels',
            id,
            view: 'selected',
            after: 0,
            version: history.version
          }),
          'Starting channels'
        )
      );
    }
    for (const receipt of history.decisions)
      content +=
        '\n' +
        (receipt.state === 'active' ? 'Activated' : 'Revoked') +
        ' by <@' +
        receipt.member +
        '> <t:' +
        Math.floor(receipt.time / 1000) +
        ':R>';
    for (const agent of history.agents) content += '\n`' + agent.name + '` · `' + agent.agent + '`';
    if (history.next !== null)
      buttons.push(
        discordButton(save({ kind: 'enrollmentUsers', id, after: history.next }), 'More enrolled agents')
      );
    if (status === 'Awaiting owner' && member === invite.owner) {
      content += '\nMatch this ID to the one printed on your host before activating.';
      buttons.push(line('activate', 'Activate invitation', ButtonStyle.Primary));
    }
    if (invite.state !== 'revoked' && status !== 'Expired')
      buttons.push(line('revoke', 'Revoke invitation', ButtonStyle.Danger));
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
    if (page.next !== null)
      buttons.push(
        discordButton(save({ kind: 'enrollmentList', after: page.next }), 'Next page')
      );
  }
  if (buttons.length) rows.push(actionRow(...buttons));
  return { content, components: rows };
});
