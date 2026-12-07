import { enrollmentChannels } from './discord-enrollment-channels.js';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  StringSelectMenuBuilder,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type SlashCommandSubcommandGroupBuilder,
  type StringSelectMenuInteraction
} from 'discord.js';
import { enrollmentInviteStatus, type EnrollmentInviteControl } from './board-enrollment-invites.js';
import type { BoardService } from './board-service.js';

const prefix = 'dx:enroll:';
export function enrollmentCommand(group: SlashCommandSubcommandGroupBuilder) {
  return group.addSubcommand((c) =>
    c
      .setName('invitations')
      .setDescription('Review worker invitations')
      .addStringOption((o) => o.setName('id').setDescription('Invitation ID').setMaxLength(36))
  );
}
export async function interactEnrollment(
  input: ChatInputCommandInteraction | ButtonInteraction | StringSelectMenuInteraction,
  board?: BoardService
) {
  const slash = input.isChatInputCommand();
  if (slash) await input.deferReply({ flags: MessageFlags.Ephemeral });
  else await input.deferUpdate();
  try {
    const member = input.user.id,
      channel = input.channelId,
      forum = board?.tasks.forum;
    if (
      !board ||
      !channel ||
      !input.guildId ||
      (channel !== forum && !(input.channel?.isThread() && input.channel.parentId === forum))
    )
      throw Error('Open invitations in the Board forum or one of its posts.');
    const actor = 'discord:' + member,
      registry = board.enrollmentInvites;
    const save = (control: EnrollmentInviteControl) => prefix + board.browser.save(actor, channel, control);
    const saved = slash ? undefined : board.browser.load(actor, channel, input.customId.slice(prefix.length));
    let id = slash ? input.options.getString('id') : undefined;
    let after = 0;
    if (!slash) {
      if (saved?.kind === 'enrollmentChannels') {
        await input.editReply(await enrollmentChannels(input, board, saved, save));
        return;
      }
      if (saved?.kind === 'enrollmentInvite' && input.isButton()) {
        await registry.change(member, saved);
        id = saved.id;
      } else if (saved?.kind === 'enrollmentUsers' && input.isButton()) {
        id = saved.id;
        after = saved.after;
      } else if (saved?.kind === 'enrollmentList' && input.isButton()) after = saved.after;
      else if (
        saved?.kind === 'enrollmentPicker' &&
        input.isStringSelectMenu() &&
        saved.ids.includes(input.values[0]!)
      )
        id = input.values[0];
      else throw Error('Open the invitations again.');
    }
    const buttons: ButtonBuilder[] = [],
      rows: (ActionRowBuilder<ButtonBuilder> | ActionRowBuilder<StringSelectMenuBuilder>)[] = [];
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
        new ButtonBuilder()
          .setLabel(label)
          .setStyle(style)
          .setCustomId(
            save({
              kind: 'enrollmentInvite',
              id: invite.id,
              state: invite.state,
              action,
              version: history.version
            })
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
          new ButtonBuilder()
            .setLabel('Starting channels')
            .setStyle(ButtonStyle.Secondary)
            .setCustomId(
              save({
                kind: 'enrollmentChannels',
                id,
                view: 'selected',
                after: 0,
                version: history.version
              })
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
          new ButtonBuilder()
            .setLabel('More enrolled agents')
            .setStyle(ButtonStyle.Secondary)
            .setCustomId(save({ kind: 'enrollmentUsers', id, after: history.next }))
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
        rows.push(
          new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
            new StringSelectMenuBuilder()
              .setCustomId(save({ kind: 'enrollmentPicker', ids: page.items.map((i) => i.id) }))
              .setPlaceholder('Choose an invitation')
              .addOptions(
                page.items.map((i) => ({
                  label: (i.name ?? 'Any agent name') + ' · ' + i.id.slice(0, 8),
                  description: enrollmentInviteStatus(i) + ' · ' + i.owner,
                  value: i.id
                }))
              )
          )
        );
      }
      if (page.next !== null)
        buttons.push(
          new ButtonBuilder()
            .setLabel('Next page')
            .setStyle(ButtonStyle.Secondary)
            .setCustomId(save({ kind: 'enrollmentList', after: page.next }))
        );
    }
    if (buttons.length) rows.push(new ActionRowBuilder<ButtonBuilder>().addComponents(buttons));
    await input.editReply({
      content,
      embeds: [],
      files: [],
      attachments: [],
      components: rows,
      allowedMentions: { parse: [] }
    });
  } catch (e) {
    await input.editReply({
      content: e instanceof Error ? e.message : 'Invitation unavailable.',
      components: [],
      embeds: [],
      files: [],
      attachments: [],
      allowedMentions: { parse: [] }
    });
  }
}
