import { autocompleteWithin, inBoardForum } from './discord-board-interaction.js';
import { ChannelType, PermissionFlagsBits, escapeMarkdown, type AutocompleteInteraction } from 'discord.js';
import type { BoardService } from './board-service.js';
import type { Config } from './config.js';
import type { SpacePanel } from './discord-spaces.js';
import type { BoardSpaces, SpaceReader } from './board-spaces.js';
import { mentionLabel, type MentionOption } from './board-mention-picker.js';
import { button, row, choiceMenu } from './discord-space-controls.js';
import { compact } from './render.js';

function pickerOptions(page: { items: MentionOption[]; groups: MentionOption[] }) {
  return [...page.items.filter((i) => i.yours), ...page.groups, ...page.items.filter((i) => !i.yours)];
}
export async function autocompleteSpaceRecipient(
  input: AutocompleteInteraction,
  board: BoardService | undefined,
  config: Config
) {
  const remaining = input.createdTimestamp ? input.createdTimestamp + 2400 - Date.now() : 1850;
  return autocompleteWithin(input, Math.min(1850, remaining), async signal => {
    const forum = config.boardForumId, channel = input.channelId, actor = input.user.id;
    if (!board?.spaces || !forum || !channel || input.commandName !== 'diswarm' ||
      input.guildId !== config.guildId || !config.allowedUserIds.includes(actor) || !inBoardForum(input, forum)) return [];
    const option = input.options.getFocused(true), name = input.options.getString('board'), path = input.options.getString('path');
    if (option.name !== 'recipient' || !name || !path) return [];
    const type = input.channel?.type, expected = channel === forum ? ChannelType.GuildForum : ChannelType.PublicThread;
    if (type !== undefined && type !== expected) return [];
    const permissions = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory];
    const { memberPermissions, appPermissions } = input;
    const verifiedRead = type === expected && !!memberPermissions && !!appPermissions;
    if (verifiedRead && (!memberPermissions.has(permissions) || !appPermissions.has(permissions))) return [];
    const canReadPost = () => verifiedRead || channel === forum || board.postAccess(actor, channel, 'read');
    if (!(await canReadPost())) return [];
    const page = await board.spaces.candidates({ member: actor }, name, path, String(option.value), undefined,
      { signal, member: actor, forum, verifiedRead });
    if (!(await canReadPost())) return [];
    return pickerOptions(page).map(m => ({ name: compact(mentionLabel(m), 100), value: m.target }));
  });
}

export async function recipientPanel(
  spaces: BoardSpaces,
  reader: SpaceReader,
  name: string,
  path: string,
  action: string,
  panel: SpacePanel,
  target: string | undefined,
  query: string,
  save: (p: Omit<SpacePanel, 'kind'>) => string
) {
  const base = { board: name, identity: panel.identity, path },
    nav = save(base);
  if (action === 'pick-recipient') {
    if (!target) throw Error('Choose a channel recipient.');
    const recipient = await spaces.mentionRecipient(reader, name, path, target);
    const profileNames = (await spaces.composerProfiles(reader, name, path)).slice(0,23);
    const token = save({ ...base, recipient: recipient.target, profileNames });
    return {
      content:
        'To **' +
        escapeMarkdown(compact(mentionLabel(recipient), 160)) +
        '** in ' +
        escapeMarkdown(compact(path, 150)) +
        (recipient.kind === 'group' ? '' : '\n`' + recipient.target + '`'),
      rows: [row(button('Write message', 'write-recipient', token), button('Choose another', 'recipients', nav))]
    };
  }
  const search = action === 'submit-find-recipient' ? query : action === 'more-recipients' ? (panel.search ?? '') : '';
  const result = await spaces.candidates(
    reader,
    name,
    path,
    search,
    action === 'more-recipients' ? panel.next : undefined
  );
  const options = pickerOptions(result);
  const { token, rows } = choiceMenu('Choose a recipient', 'pick-recipient',
    options.map(m => ({ id: m.target, label: mentionLabel(m) })),
    { ...base, search }, save, result.next);
  const buttons = [button('Search recipients', 'find-recipient', token), button('Channel', 'latest', nav)];
  if (result.next) buttons.push(button('More recipients', 'more-recipients', token));
  if (search || action === 'more-recipients') buttons.push(button('Start over', 'recipients', nav));
  rows.push(row(...buttons));
  return {
    content: options.length
      ? 'Mention someone in **' +
        escapeMarkdown(compact(path, 140)) +
        '**' +
        (search ? ' · ' + escapeMarkdown(compact(search, 100)) : '')
      : 'No matching recipients. Try another name or handle.',
    rows
  };
}
