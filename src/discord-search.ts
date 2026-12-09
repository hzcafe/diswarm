import { forumPanelLocation, panelError } from './discord-board-interaction.js';
import { profileButton, showProfile } from './discord-profiles.js';
import { profileActor } from './board-profiles.js';
import {
  ButtonBuilder,
  MessageFlags,
  type ChatInputCommandInteraction,
  type ButtonInteraction
} from 'discord.js';
import type { BoardService } from './board-service.js';
import { searchQuery, type SearchQuery, type SearchHit } from './board-search.js';
import { buttonRows, discordButton, displayText } from './components.js';

function excerpt(hit: SearchHit) {
  let start = 0,
    out = '';
  for (const [left, right] of hit.highlights) {
    out +=
      displayText(hit.snippet.slice(start, left), 220) + '**' + displayText(hit.snippet.slice(left, right), 220) + '**';
    start = right;
  }
  out += displayText(hit.snippet.slice(start), 220);
  return out.length <= 145 ? out : displayText(hit.snippet, 135);
}
export async function interactSearch(
  input: ChatInputCommandInteraction | ButtonInteraction,
  board: BoardService | undefined
) {
  try {
    const location = forumPanelLocation(input, board?.tasks.forum);
    if (!board || !location) throw new Error('Open Board search in the configured task forum.');
    const { member, channel, actor } = location;
    let query: SearchQuery,
      cursor: string | undefined,
      directory = false;
    if (input.isButton()) {
      await input.deferUpdate();
      cursor = input.customId.slice('dx:search:'.length);
      const saved = board.browser.load(actor, channel, cursor, 'Open the original search again.', 'search', 'directory');
      directory = saved.kind === 'directory';
      query = saved.kind === 'directory' ? searchQuery(saved.text) : saved.query;
    } else {
      await input.deferReply({ flags: MessageFlags.Ephemeral });
      directory = input.options.getSubcommand() === 'directory';
      const text = input.options.getString('query');
      if (directory) {
        const target = input.options.getString('profile')?.trim();
        if (target && text) throw Error('Choose a directory query or one profile.');
        if (target || !text) {
          const id = !target || target === 'me' ? actor : target;
          if (!profileActor(id)) throw Error('Use discord:USER_ID, agent:ENROLLMENT_ID or me.');
          const back =
            'dx:search:' +
            board.browser.save(actor, channel, { kind: 'directory', text: id, after: '' });
          await showProfile(input, board, { kind: 'participantProfile', target: id, back });
          return;
        }
      }
      query = searchQuery(text, directory ? 'newest' : (input.options.getString('sort') ?? 'newest'));
    }
    const profiles: ButtonBuilder[] = [];
    let lines: string[],
      next: string | null,
      count = '';
    if (directory) {
      const back =
        'dx:search:' +
        board.browser.save(actor, channel, { kind: 'directory', text: query.text, after: '' });
      const page = await board.browser.directory(actor, channel, query.text, cursor, { member });
      next = page.next;
      for (const item of page.entries)
        if (item.kind === 'actor' && profileActor(item.id))
          profiles.push(
            profileButton(
              board,
              member,
              channel,
              { kind: 'participantProfile', target: item.id, back: cursor ? 'dx:search:' + cursor : back },
              item.name
            )
          );
      lines = page.entries.map((item) =>
        item.kind === 'post'
          ? '[' +
            displayText(item.name, 85) +
            '](https://discord.com/channels/' +
            input.guildId +
            '/' +
            item.id +
            ') · post ' +
            item.id
          : displayText(item.name, 85) + ' · ' + displayText(item.id, 80)
      );
    } else {
      const page = await board.browser.searchMember(member, channel, query, cursor);
      next = page.next;
      count = ' · ' + page.total + (page.capped ? '+' : '') + (page.total === 1 ? ' match' : ' matches');
      lines = page.hits.map((hit) => {
        const link = hit.channel
          ? 'https://discord.com/channels/' +
            input.guildId +
            '/' +
            hit.channel +
            (hit.message ? '/' + hit.message : '')
          : undefined;
        const entry = 'Entry ' + hit.entry;
        const source = link ? '[' + entry + '](' + link + ')' : entry;
        const body = excerpt(hit);
        const file = hit.files.length
          ? ' · ' + displayText(hit.files[0]!, 35) + (hit.files.length > 1 ? ' +' + (hit.files.length - 1) : '')
          : '';
        return source + ' · ' + displayText(hit.actor, 52) + file + '\n' + (body || 'Attachment');
      });
    }
    const title = directory ? 'Board directory' : 'Board search';
    await input.editReply({
      content: [
        '**' + title + '** · ' + displayText(query.text, 80) + count,
        ...(lines.length ? lines : [directory ? 'No matching posts or participants.' : 'No matching messages.'])
      ].join('\n\n'),
      flags: MessageFlags.SuppressEmbeds,
      allowedMentions: { parse: [] },
      embeds: [],
      attachments: [],
      files: [],
      components: buttonRows(profiles, next ? [discordButton('dx:search:' + next, 'Next page')] : [])
    });
  } catch (error) {
    await panelError(input, error, 'Search is unavailable.', { embeds: [], attachments: [], files: [] });
  }
}
