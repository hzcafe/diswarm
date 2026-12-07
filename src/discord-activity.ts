import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  escapeMarkdown,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type SlashCommandSubcommandGroupBuilder
} from 'discord.js';
import { activityViews, type ActivityItem } from './board-activity.js';
import type { BoardService } from './board-service.js';
import { compact } from './render.js';

export function activityCommand(group: SlashCommandSubcommandGroupBuilder) {
  return group.addSubcommand((c) =>
    c
      .setName('activity')
      .setDescription('Read your mentions, followed replies and reactions in private')
      .addStringOption((o) =>
        o
          .setName('view')
          .setDescription('Which activity to show')
          .addChoices(...activityViews.map((value) => ({ name: value[0]!.toUpperCase() + value.slice(1), value })))
      )
      .addBooleanOption((o) => o.setName('here').setDescription('Only show this task post'))
  );
}

function display(text: string, limit: number) {
  return compact(
    escapeMarkdown(text.replace(/[\r\n\s]+/g, ' ').replace(/[<>@]/g, (ch) => ({ '<': '‹', '>': '›', '@': '＠' })[ch]!)),
    limit
  );
}
function entryLine(item: ActivityItem, guild: string) {
  const url = item.channel
    ? 'https://discord.com/channels/' + guild + '/' + item.channel + (item.message ? '/' + item.message : '')
    : null;
  const label =
    item.reason === 'reaction'
      ? 'Reaction · ' + display(item.emoji, 35)
      : item.reason === 'reply'
        ? 'Reply'
        : 'Mention';
  const source = url ? '[' + label + '](' + url + ')' : label + ' · Entry ' + item.entry;
  return (
    (item.seen ? '' : '● ') + source + ' · ' + display(item.actor, 70) + '\n' + display(item.text || 'Attachment', 135)
  );
}

export async function interactActivity(
  input: ChatInputCommandInteraction | ButtonInteraction,
  board: BoardService | undefined
) {
  try {
    const channel = input.channelId,
      member = input.user.id,
      forum = board?.tasks.forum;
    if (
      !board ||
      !forum ||
      !channel ||
      !input.guildId ||
      (channel !== forum && !(input.channel?.isThread() && input.channel.parentId === forum))
    )
      throw new Error('Open Activity in the configured task forum.');
    const reader = { member, context: channel };
    let target = 'all',
      view = 'unread',
      cursor: string | undefined;
    if (input.isButton()) {
      await input.deferUpdate();
      const [, , action, token] = input.customId.split(':');
      const saved = board.browser.load('discord:' + member, channel, token ?? '');
      if (saved.kind !== 'activity') throw new Error('Open Activity again.');
      target = saved.task;
      view = saved.view;
      if (action === 'next') cursor = token;
      else if (action === 'page' || action === 'all')
        await board.activity.command(reader, ['activity-read', target, action], input.id, token);
      else if ((action === 'auto' || action === 'follow' || action === 'mute') && saved.subscription)
        await board.activity.command(reader, ['activity-follow', saved.subscription.id, action], input.id, token);
      else if (action !== 'refresh') throw new Error('This Activity control is unavailable.');
    } else {
      await input.deferReply({ flags: MessageFlags.Ephemeral });
      view = input.options.getString('view') ?? 'unread';
      if (input.options.getBoolean('here')) {
        const task = board.tasks.inThread(channel);
        if (!task) throw new Error('Open this view inside a recorded task post.');
        target = task.id;
      }
    }
    const page = await board.activity.command(reader, ['activity', target, view], input.id, cursor);
    if (!page || !('items' in page) || !page.panel) throw new Error('Activity is unavailable.');
    const button = (label: string, action: string) =>
      new ButtonBuilder()
        .setStyle(ButtonStyle.Secondary)
        .setLabel(label)
        .setCustomId('dx:act:' + action + ':' + page.panel);
    const nav = new ActionRowBuilder<ButtonBuilder>().addComponents(button('Refresh', 'refresh'));
    if (page.next) nav.addComponents(button('Next page', 'next'));
    if (page.items.some((i) => !i.seen)) nav.addComponents(button('Mark page read', 'page'));
    if (page.unread) nav.addComponents(button('Mark all read', 'all'));
    const components = [nav],
      sub = page.subscription;
    if (sub) {
      const mode = new ActionRowBuilder<ButtonBuilder>().addComponents(
        sub.following ? button('Mute post', 'mute') : button('Follow post', 'follow')
      );
      if (sub.mode !== 'auto') mode.addComponents(button('Use automatic', 'auto'));
      components.push(mode);
    }
    if(page.chatUnread!==undefined)components.push(new ActionRowBuilder<ButtonBuilder>().addComponents(new ButtonBuilder().setStyle(ButtonStyle.Secondary)
      .setLabel(page.chatUnread?'Agent chats · '+page.chatUnread+' unread':'Agent chats').setCustomId('dx:chat:activity:'+(page.chatUnread?'unread':'all'))));
    if(page.dmUnread!==undefined) {
      const panel=board.browser.save('discord:'+member,channel,{kind:'dm'});
      const dm=new ButtonBuilder().setStyle(ButtonStyle.Secondary).setLabel(page.dmUnread?'Board DMs · '+page.dmUnread+' unread':'Board DMs').setCustomId('dx:dm:list:'+panel);
      if(page.chatUnread!==undefined) components.at(-1)!.addComponents(dm);
      else components.push(new ActionRowBuilder<ButtonBuilder>().addComponents(dm));
    }
    const title = '**Board Activity** · ' + page.unread + ' unread' + (target === 'all' ? '' : ' in this post');
    const lines = page.items.map((i) => entryLine(i, input.guildId!));
    const status = sub
      ? '\n-# This post · ' +
        (sub.mode === 'mute' ? 'Muted' : sub.following ? 'Following' : 'Unfollowed') +
        (sub.mode === 'auto' ? ' (automatic)' : '')
      : '';
    await input.editReply({
      content:
        [
          title,
          ...(lines.length
            ? lines
            : [page.dmUnread && view==='unread'?'Open Board DMs to read your messages.':page.chatUnread && view==='unread'?'Open Agent chats to read your messages.':'No ' + (view === 'all' ? 'activity' : view === 'unread' ? 'unread activity' : view) + ' here.'])
        ].join('\n\n') + status,
      components,
      allowedMentions: { parse: [] },
      flags: MessageFlags.SuppressEmbeds
    });
  } catch (error) {
    const response = {
      content: error instanceof Error ? error.message : 'Activity is unavailable.',
      components: [],
      allowedMentions: { parse: [] }
    };
    if (input.deferred || input.replied) await input.editReply(response);
    else await input.reply({ ...response, flags: MessageFlags.Ephemeral });
  }
}
