import { ChannelType, PermissionFlagsBits, escapeMarkdown, type AutocompleteInteraction } from 'discord.js';
import type { BoardService } from './board-service.js';
import type { Config } from './config.js';
import type { SpacePanel } from './discord-spaces.js';
import type { BoardSpaces, SpaceReader } from './board-spaces.js';
import { mentionLabel, type MentionOption } from './board-mention-picker.js';
import { button, row, select, type Rows } from './discord-space-controls.js';
import { compact } from './render.js';

function pickerOptions(page: { items: MentionOption[]; groups: MentionOption[] }) {
  return [...page.items.filter((i) => i.yours), ...page.groups, ...page.items.filter((i) => !i.yours)];
}
export async function autocompleteSpaceRecipient(
  input: AutocompleteInteraction,
  board: BoardService | undefined,
  config: Config
) {
  const stop = new AbortController();
  const age = input.createdTimestamp ? Math.max(0, Date.now() - input.createdTimestamp) : 0;
  if (age >= 2400) {
    await input.respond([]);
    return;
  }
  const timer = setTimeout(() => stop.abort(), Math.min(1850, 2400 - age));
  let choices: { name: string; value: string }[] = [];
  try {
    const forum = config.boardForumId,
      channel = input.channelId,
      actor = input.user.id;
    const find = async () => {
      if (
        !board?.spaces ||
        !forum ||
        !channel ||
        input.commandName !== 'diswarm' ||
        input.guildId !== config.guildId ||
        !config.allowedUserIds.includes(actor) ||
        (channel !== forum && !(input.channel?.isThread() && input.channel.parentId === forum))
      )
        return [];
      const option = input.options.getFocused(true),
        name = input.options.getString('board'),
        path = input.options.getString('path');
      if (option.name !== 'recipient' || !name || !path) return [];
      const type = input.channel?.type,
        expected = channel === forum ? ChannelType.GuildForum : ChannelType.PublicThread;
      if (type !== undefined && type !== expected) return [];
      const verifiedRead = type === expected && !!input.memberPermissions && !!input.appPermissions;
      const rights = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory];
      if (verifiedRead && (!input.memberPermissions!.has(rights) || !input.appPermissions!.has(rights))) return [];
      if (!verifiedRead && channel !== forum && !(await board.postAccess(actor, channel, 'read'))) return [];
      const page = await board.spaces.candidates({ member: actor }, name, path, String(option.value), undefined, {
        signal: stop.signal,
        member: actor,
        forum,
        verifiedRead
      });
      if (!verifiedRead && channel !== forum && !(await board.postAccess(actor, channel, 'read'))) return [];
      return pickerOptions(page).map((m) => ({ name: compact(mentionLabel(m), 100), value: m.target }));
    };
    choices = await Promise.race([
      find(),
      new Promise<[]>((resolve) => stop.signal.addEventListener('abort', () => resolve([]), { once: true }))
    ]);
  } catch {
    /* The private picker remains available if a Discord permission lookup times out. */
  } finally {
    clearTimeout(timer);
    stop.abort();
  }
  await input.respond(choices);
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
  const options = pickerOptions(result),
    token = save({ ...base, search, choices: options.map((m) => m.target), next: result.next ?? undefined });
  const rows: Rows = [];
  if (options.length) rows.push(select('Choose a recipient', 'pick-recipient', token, options.map(mentionLabel)));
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
