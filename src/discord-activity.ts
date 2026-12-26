import { forumPanelLocation, panelError } from './discord-board-interaction.js';
import {
  MessageFlags,
  type ButtonInteraction,
  type ChatInputCommandInteraction
} from 'discord.js';
import { type ActivityItem } from './board-activity.js';
import type { BoardService } from './board-service.js';
import { actionRow, discordButton, displayText } from './components.js';

type ActivityPage = Extract<NonNullable<Awaited<ReturnType<BoardService['activity']['command']>>>, { items: unknown }>;
type Subscription = NonNullable<ActivityPage['subscription']>;
type Reader = { member: string; context: string };
interface ActivityRequest { target: string; view: string; cursor?: string | undefined }
interface Location { member: string; channel: string; actor: string }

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

async function buttonRequest(input: ButtonInteraction, board: BoardService, { actor, channel, member }: Location): Promise<ActivityRequest> {
  await input.deferUpdate();
  const reader = { member, context: channel };
  const [, , action, token] = input.customId.split(':');
  const saved = board.browser.load(actor, channel, token ?? '', 'Open Activity again.', 'activity');
  const request = { target: saved.task, view: saved.view };
  if (action === 'next') return { ...request, cursor: token };
  if (action === 'page' || action === 'all')
    {await board.activity.command(reader, ['activity-read', request.target, action], input.id, token);}
  else if ((action === 'auto' || action === 'follow' || action === 'mute') && saved.subscription)
    {await board.activity.command(reader, ['activity-follow', saved.subscription.id, action], input.id, token);}
  else if (action !== 'refresh') throw new Error('This Activity control is unavailable.');
  return request;
}

async function commandRequest(input: ChatInputCommandInteraction, board: BoardService, channel: string): Promise<ActivityRequest> {
  await input.deferReply({ flags: MessageFlags.Ephemeral });
  const view = input.options.getString('view') ?? 'unread';
  if (!input.options.getBoolean('here')) return { target: 'all', view };
  const task = board.tasks.inThread(channel);
  if (!task) throw new Error('Open this view inside a recorded task post.');
  return { target: task.id, view };
}

async function activityPage(board: BoardService, reader: Reader, request: ActivityRequest & { id: string }) {
  const page = await board.activity.command(reader, ['activity', request.target, request.view], request.id, request.cursor);
  if (!page || !('items' in page) || !page.panel) throw new Error('Activity is unavailable.');
  return { page, panel: page.panel };
}

function subscriptionRow(sub: Subscription, button: (label: string, action: string) => ReturnType<typeof discordButton>) {
  const mode = actionRow(sub.following ? button('Mute post', 'mute') : button('Follow post', 'follow'));
  if (sub.mode !== 'auto') mode.addComponents(button('Use automatic', 'auto'));
  return mode;
}

function inboxRow(board: BoardService, page: ActivityPage, { member, channel }: Location) {
  const buttons = [];
  if (page.chatUnread !== undefined) {
    buttons.push(discordButton(
      'dx:chat:activity:' + (page.chatUnread ? 'unread' : 'all'),
      page.chatUnread ? 'Agent chats · ' + page.chatUnread + ' unread' : 'Agent chats'
    ));
  }
  if (page.dmUnread !== undefined) {
    const panel = board.browser.save('discord:' + member, channel, { kind: 'dm' });
    buttons.push(discordButton('dx:dm:list:' + panel, page.dmUnread ? 'Board DMs · ' + page.dmUnread + ' unread' : 'Board DMs'));
  }
  return buttons.length ? [actionRow(...buttons)] : [];
}

function activityComponents(board: BoardService, { page, panel }: { page: ActivityPage; panel: string }, location: Location) {
  const button = (label: string, action: string) =>
    discordButton('dx:act:' + action + ':' + panel, label);
  const nav = actionRow(button('Refresh', 'refresh'));
  if (page.next) nav.addComponents(button('Next page', 'next'));
  if (page.items.some((i) => !i.seen)) nav.addComponents(button('Mark page read', 'page'));
  if (page.unread) nav.addComponents(button('Mark all read', 'all'));
  const components = [nav];
  if (page.subscription) components.push(subscriptionRow(page.subscription, button));
  return [...components, ...inboxRow(board, page, location)];
}

function emptyLine(page: ActivityPage, view: string) {
  if (page.dmUnread && view === 'unread') return 'Open Board DMs to read your messages.';
  if (page.chatUnread && view === 'unread') return 'Open Agent chats to read your messages.';
  return 'No ' + (view === 'all' ? 'activity' : view === 'unread' ? 'unread activity' : view) + ' here.';
}

function subscriptionStatus(sub: Subscription | undefined) {
  if (!sub) return '';
  return '\n-# This post · ' +
    (sub.mode === 'mute' ? 'Muted' : sub.following ? 'Following' : 'Unfollowed') +
    (sub.mode === 'auto' ? ' (automatic)' : '');
}

function activityContent(page: ActivityPage, { target, view }: ActivityRequest, guild: string) {
  const title = '**Board Activity** · ' + page.unread + ' unread' + (target === 'all' ? '' : ' in this post');
  const lines = page.items.map((i) => entryLine(i, guild));
  return [title, ...(lines.length ? lines : [emptyLine(page, view)])].join('\n\n') + subscriptionStatus(page.subscription ?? undefined);
}

export async function interactActivity(
  input: ChatInputCommandInteraction | ButtonInteraction,
  board: BoardService | undefined
) {
  try {
    const location = forumPanelLocation(input, board?.tasks.forum);
    const guild = input.guildId;
    if (!board || !location || !guild) throw new Error('Open Activity in the configured task forum.');
    const reader = { member: location.member, context: location.channel };
    const request = input.isButton() ? await buttonRequest(input, board, location) : await commandRequest(input, board, location.channel);
    const result = await activityPage(board, reader, { ...request, id: input.id });
    await input.editReply({
      content: activityContent(result.page, request, guild),
      components: activityComponents(board, result, location),
      allowedMentions: { parse: [] },
      flags: MessageFlags.SuppressEmbeds
    });
  } catch (error) {
    await panelError(input, error, 'Activity is unavailable.');
  }
}
