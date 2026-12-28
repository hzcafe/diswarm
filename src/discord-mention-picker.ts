import { autocompleteWithin, inBoardForum } from './discord-board-interaction.js';
import { ChannelType, PermissionFlagsBits, escapeMarkdown, type AutocompleteInteraction } from 'discord.js';
import type { BoardService } from './board-service.js';
import type { Config } from './config.js';
import type { SpacePanel } from './discord-spaces.js';
import type { BoardSpaces, SpaceReader } from './board-spaces.js';
import { mentionLabel, type MentionOption } from './board-mention-picker.js';
import { button, buttonsFor, row, choiceMenu, panelValue, channelButton } from './discord-space-controls.js';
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
    const query = recipientQuery(input, board, config);
    if (!query) return [];
    const { spaces, forum, channel, actor } = query;
    const verifiedRead = readVerification(input, channel === forum);
    if (verifiedRead === null) return [];
    const canReadPost = () => verifiedRead || channel === forum || query.board.postAccess(actor, channel, 'read');
    if (!(await canReadPost())) return [];
    const page = await spaces.candidates({ reader: { member: actor }, name: query.name, path: query.path, search: query.value, cursor: undefined,
      interaction: { signal, member: actor, forum, verifiedRead } });
    if (!(await canReadPost())) return [];
    return pickerOptions(page).map(m => ({ name: compact(mentionLabel(m), 100), value: m.target }));
  });
}

function permitted(input: AutocompleteInteraction, config: Config, forum: string) {
  return input.commandName === 'diswarm' && input.guildId === config.guildId &&
    config.allowedUserIds.includes(input.user.id) && inBoardForum(input, forum);
}

function recipientQuery(input: AutocompleteInteraction, board: BoardService | undefined, config: Config) {
  const forum = config.boardForumId; const channel = input.channelId; const actor = input.user.id;
  if (!board?.spaces || !forum || !channel || !permitted(input, config, forum)) return undefined;
  const option = input.options.getFocused(true); const name = input.options.getString('board'); const path = input.options.getString('path');
  if (option.name !== 'recipient' || !name || !path) return undefined;
  return { board, spaces: board.spaces, forum, channel, actor, name, path, value: option.value };
}

/** Whether Discord's own permission data proves read access, or null when it shows the channel is unreadable. */
function readVerification(input: AutocompleteInteraction, inForum: boolean) {
  const type = input.channel?.type; const expected = inForum ? ChannelType.GuildForum : ChannelType.PublicThread;
  if (type !== undefined && type !== expected) return null;
  const permissions = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory];
  const { memberPermissions, appPermissions } = input;
  const verifiedRead = type === expected && !!memberPermissions && !!appPermissions;
  if (verifiedRead && (!memberPermissions.has(permissions) || !appPermissions.has(permissions))) return null;
  return verifiedRead;
}

type RecipientRequest =
  | { kind: 'recipient'; target: string }
  | { kind: 'search'; query: string; after?: never }
  | { kind: 'more'; query: string; after?: string };
type PickRequest = (panel: SpacePanel, item: string | undefined, value: (field: string) => string) => RecipientRequest;
export const recipientActions = new Map(Object.entries<PickRequest>({
  'pick-recipient': (_, item) => ({ kind: 'recipient', target: panelValue(item, 'Choose a channel recipient.') }),
  recipients: () => ({ kind: 'search', query: '' }),
  'submit-find-recipient': (_, __, value) => ({ kind: 'search', query: value('query') }),
  'more-recipients': panel => ({ kind: 'more', query: panel.search ?? '', after: panel.next })
}));

export async function recipientPanel(spaces: BoardSpaces, channel: { readonly reader: SpaceReader; readonly name: string; readonly path: string },
  request: RecipientRequest, save: (state: Pick<SpacePanel, 'choices' | 'search' | 'next' | 'recipient' | 'profileNames'>) => string) {
  const nav = save({}); const path = channel.path;
  if (request.kind === 'recipient') {
    const recipient = await spaces.mentionRecipient({ ...channel, target: request.target });
    const profileNames = (await spaces.composerProfiles(channel.reader, channel.name, channel.path)).slice(0, 23);
    const token = save({ recipient: recipient.target, profileNames });
    const label = escapeMarkdown(compact(mentionLabel(recipient), 160));
    return {
      content: 'To **' + label + '** in ' + escapeMarkdown(compact(path, 150)) +
        (recipient.kind === 'group' ? '' : '\n`' + recipient.target + '`'),
      rows: [row(button('Write message', 'write-recipient', token), button('Choose another', 'recipients', nav))]
    };
  }
  const { query, after } = request;
  const result = await spaces.candidates({ ...channel, search: query, cursor: after });
  const options = pickerOptions(result).map(m => ({ id: m.target, label: mentionLabel(m) }));
  const { token, rows } = choiceMenu('Choose a recipient', 'pick-recipient', options, { state: { search: query }, save, next: result.next });
  rows.push(row(button('Search recipients', 'find-recipient', token), channelButton(nav),
    ...buttonsFor(token, ['More recipients', 'more-recipients', !!result.next]),
    ...buttonsFor(nav, ['Start over', 'recipients', !!query || request.kind === 'more'])));
  const title = 'Mention someone in **' + escapeMarkdown(compact(path, 140)) + '**';
  return { content: options.length ? title + (query ? ' · ' + escapeMarkdown(compact(query, 100)) : '')
    : 'No matching recipients. Try another name or handle.', rows };
}
