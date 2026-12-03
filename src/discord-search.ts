import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  escapeMarkdown,
  MessageFlags,
  type ChatInputCommandInteraction,
  type ButtonInteraction,
  type SlashCommandSubcommandGroupBuilder
} from 'discord.js';
import type { BoardService } from './board-service.js';
import { searchQuery, type SearchQuery, type SearchHit } from './board-search.js';
import { compact } from './render.js';

export function boardSearchCommand(group: SlashCommandSubcommandGroupBuilder) {
  return group
    .addSubcommand((c) =>
      c
        .setName('directory')
        .setDescription('Find readable task posts and participants by name or ID')
        .addStringOption((o) =>
          o
            .setName('query')
            .setDescription('Part of a post title, participant name or ID')
            .setRequired(true)
            .setMaxLength(100)
        )
    )
    .addSubcommand((c) =>
      c
        .setName('search')
        .setDescription('Find messages and evidence across task posts you can read')
        .addStringOption((o) =>
          o
            .setName('query')
            .setDescription('Words, "exact phrase", from:ACTOR, in:POST, has:file, is:edited and more')
            .setRequired(true)
            .setMaxLength(500)
        )
        .addStringOption((o) =>
          o
            .setName('sort')
            .setDescription('Order matching messages')
            .addChoices(
              { name: 'Newest', value: 'newest' },
              { name: 'Oldest', value: 'oldest' },
              { name: 'Relevance', value: 'relevance' }
            )
        )
    );
}
function display(text: string, limit: number) {
  return compact(
    escapeMarkdown(text.replace(/[\r\n\s]+/g, ' ').replace(/[<>@]/g, (ch) => ({ '<': '‹', '>': '›', '@': '＠' })[ch]!)),
    limit
  );
}
function excerpt(hit: SearchHit) {
  let start = 0,
    out = '';
  for (const [left, right] of hit.highlights) {
    out += display(hit.snippet.slice(start, left), 220) + '**' + display(hit.snippet.slice(left, right), 220) + '**';
    start = right;
  }
  out += display(hit.snippet.slice(start), 220);
  return out.length <= 145 ? out : display(hit.snippet, 135);
}
export async function interactSearch(
  input: ChatInputCommandInteraction | ButtonInteraction,
  board: BoardService | undefined
) {
  try {
    const forum = board?.tasks.forum,
      channel = input.channelId,
      member = input.user.id;
    if (
      !board ||
      !channel ||
      !forum ||
      (channel !== forum && !(input.channel?.isThread() && input.channel.parentId === forum))
    )
      throw new Error('Open Board search in the configured task forum.');
    let query: SearchQuery,
      cursor: string | undefined,
      directory = false;
    if (input.isButton()) {
      await input.deferUpdate();
      cursor = input.customId.slice('dx:search:'.length);
      const saved = board.browser.load('discord:' + member, channel, cursor);
      if (saved.kind !== 'search' && saved.kind !== 'directory') throw new Error('Open the original search again.');
      directory = saved.kind === 'directory';
      query = saved.kind === 'directory' ? searchQuery(saved.text) : saved.query;
    } else {
      await input.deferReply({ flags: MessageFlags.Ephemeral });
      directory = input.options.getSubcommand() === 'directory';
      query = searchQuery(
        input.options.getString('query'),
        directory ? 'newest' : (input.options.getString('sort') ?? 'newest')
      );
    }
    let lines: string[],
      next: string | null,
      count = '';
    if (directory) {
      const page = await board.browser.directory('discord:' + member, channel, query.text, cursor, { member });
      next = page.next;
      lines = page.entries.map((item) =>
        item.kind === 'post'
          ? '[' +
            display(item.name, 85) +
            '](https://discord.com/channels/' +
            input.guildId +
            '/' +
            item.id +
            ') · post ' +
            item.id
          : display(item.name, 85) + ' · ' + display(item.id, 80)
      );
    } else {
      const page = await board.browser.searchMember(member, channel, query, cursor);
      next = page.next;
      count = ' · ' + page.total + (page.capped ? '+' : '') + (page.total === 1 ? ' match' : ' matches');
      lines = page.hits.map((hit) => {
        const link = hit.channel
          ? 'https://discord.com/channels/' + input.guildId + '/' + hit.channel + (hit.message ? '/' + hit.message : '')
          : undefined;
        const entry = 'Entry ' + hit.entry;
        const source = link ? '[' + entry + '](' + link + ')' : entry;
        const body = excerpt(hit);
        const file = hit.files.length
          ? ' · ' + display(hit.files[0]!, 35) + (hit.files.length > 1 ? ' +' + (hit.files.length - 1) : '')
          : '';
        return source + ' · ' + display(hit.actor, 52) + file + '\n' + (body || 'Attachment');
      });
    }
    const title = directory ? 'Board directory' : 'Board search';
    await input.editReply({
      content: [
        '**' + title + '** · ' + display(query.text, 80) + count,
        ...(lines.length ? lines : [directory ? 'No matching posts or participants.' : 'No matching messages.'])
      ].join('\n\n'),
      flags: MessageFlags.SuppressEmbeds,
      allowedMentions: { parse: [] },
      components: next
        ? [
            new ActionRowBuilder<ButtonBuilder>().addComponents(
              new ButtonBuilder()
                .setStyle(ButtonStyle.Secondary)
                .setLabel('Next page')
                .setCustomId('dx:search:' + next)
            )
          ]
        : []
    });
  } catch (error) {
    const response = {
      content: error instanceof Error ? error.message : 'Search is unavailable.',
      components: [],
      allowedMentions: { parse: [] }
    };
    if (input.deferred || input.replied) await input.editReply(response);
    else await input.reply({ ...response, flags: MessageFlags.Ephemeral });
  }
}
