import { forumPanelLocation, panelError } from './discord-board-interaction.js';
import {
  MessageFlags,
  type ButtonInteraction,
  type ChatInputCommandInteraction
} from 'discord.js';
import { type ActivityItem } from './board-activity.js';
import type { BoardService } from './board-service.js';
import { actionRow, discordButton, displayText } from './components.js';


function entryLine(item: ActivityItem, guild: string) {
  const url = item.channel
    ? 'https://discord.com/channels/' + guild + '/' + item.channel + (item.message ? '/' + item.message : '')
    : null;
  const label =
    item.reason === 'reaction'
      ? 'Reaction · ' + displayText(item.emoji, 35)
      : item.reason === 'reply'
        ? 'Reply'
        : 'Mention';
  const source = url ? '[' + label + '](' + url + ')' : label + ' · Entry ' + item.entry;
  return (
    (item.seen ? '' : '● ') + source + ' · ' + displayText(item.actor, 70) + '\n' + displayText(item.text || 'Attachment', 135)
  );
}

export async function interactActivity(
  input: ChatInputCommandInteraction | ButtonInteraction,
  board: BoardService | undefined
) {
  try {
    const location = forumPanelLocation(input, board?.tasks.forum);
    if (!board || !location || !input.guildId) throw new Error('Open Activity in the configured task forum.');
    const { member, channel, actor } = location;
    const reader = { member, context: channel };
    let target = 'all';
      let view = 'unread';
      let cursor: string | undefined;
    if (input.isButton()) {
      await input.deferUpdate();
      const [, , action, token] = input.customId.split(':');
      const saved = board.browser.load(actor, channel, token ?? '', 'Open Activity again.', 'activity');
      target = saved.task;
      view = saved.view;
      if (action === 'next') cursor = token;
      else if (action === 'page' || action === 'all')
        {await board.activity.command(reader, ['activity-read', target, action], input.id, token);}
      else if ((action === 'auto' || action === 'follow' || action === 'mute') && saved.subscription)
        {await board.activity.command(reader, ['activity-follow', saved.subscription.id, action], input.id, token);}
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
      discordButton('dx:act:' + action + ':' + page.panel, label);
    const nav = actionRow(button('Refresh', 'refresh'));
    if (page.next) nav.addComponents(button('Next page', 'next'));
    if (page.items.some((i) => !i.seen)) nav.addComponents(button('Mark page read', 'page'));
    if (page.unread) nav.addComponents(button('Mark all read', 'all'));
    const components = [nav];
      const sub = page.subscription;
    if (sub) {
      const mode = actionRow(
        sub.following ? button('Mute post', 'mute') : button('Follow post', 'follow')
      );
      if (sub.mode !== 'auto') mode.addComponents(button('Use automatic', 'auto'));
      components.push(mode);
    }
    if(page.chatUnread!==undefined){components.push(actionRow(discordButton(
      'dx:chat:activity:'+(page.chatUnread?'unread':'all'),
      page.chatUnread?'Agent chats · '+page.chatUnread+' unread':'Agent chats'
    )));}
    if(page.dmUnread!==undefined) {
      const panel=board.browser.save('discord:'+member,channel,{kind:'dm'});
      const dm=discordButton('dx:dm:list:'+panel, page.dmUnread?'Board DMs · '+page.dmUnread+' unread':'Board DMs');
      if(page.chatUnread!==undefined) components.at(-1)!.addComponents(dm);
      else components.push(actionRow(dm));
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
    await panelError(input, error, 'Activity is unavailable.');
  }
}
