import { deferPanel, forumPanelLocation, panelError } from './discord-board-interaction.js';
import { profileButton, showProfile } from './discord-profiles.js';
import { profileActor } from './board-profiles.js';
import {
  ButtonBuilder,
  MessageFlags,
  type ChatInputCommandInteraction,
  type ButtonInteraction
} from 'discord.js';
import type { BoardService } from './board-service.js';
import { searchQuery, type SearchHit } from './board-search.js';
import { buttonRows, discordButton, displayText } from './components.js';

function excerpt(hit: SearchHit) {
  let start = 0;
    let out = '';
  for (const [left, right] of hit.highlights) {
    out +=
      displayText(hit.snippet.slice(start, left), 220) + '**' + displayText(hit.snippet.slice(left, right), 220) + '**';
    start = right;
  }
  out += displayText(hit.snippet.slice(start), 220);
  return out.length <= 145 ? out : displayText(hit.snippet, 135);
}

const prefix = 'dx:search:';
function commandRequest(options: ChatInputCommandInteraction['options'], actor: string) {
  const text = options.getString('query');
  if (options.getSubcommand() !== 'directory')
    {return { kind: 'search', query: searchQuery(text, options.getString('sort') ?? 'newest') } as const;}
  const profile = options.getString('profile')?.trim();
  if (text) {
    if (profile) throw new Error('Choose a directory query or one profile.');
    return { kind: 'directory', text } as const;
  }
  const target = profile === 'me' ? actor : profile || actor;
  if (!profileActor(target)) throw new Error('Use discord:USER_ID, agent:ENROLLMENT_ID or me.');
  return { kind: 'profile', target } as const;
}

function hitLine(hit: SearchHit, guild: string | null) {
  const entry = 'Entry ' + hit.entry;
  const source = hit.channel ? `[${entry}](https://discord.com/channels/${guild}/${hit.channel}${hit.message ? '/' + hit.message : ''})` : entry;
  const [first] = hit.files;
  const file = first === undefined ? '' : ' · ' + displayText(first, 35) + (hit.files.length > 1 ? ' +' + (hit.files.length - 1) : '');
  return source + ' · ' + displayText(hit.actor, 52) + file + '\n' + (excerpt(hit) || 'Attachment');
}

export async function interactSearch(input: ChatInputCommandInteraction | ButtonInteraction, board?: BoardService) {
  const clear = { embeds: [], attachments: [], files: [] };
  try {
    const location = forumPanelLocation(input, board?.tasks.forum);
    if (!board || !location) throw new Error('Open Board search in the configured task forum.');
    const { member, channel, actor } = location;
    await deferPanel(input);
    const cursor = input.isButton() ? input.customId.slice(prefix.length) : undefined;
    const request = input.isChatInputCommand() ? commandRequest(input.options, actor)
      : board.browser.load(actor, channel, cursor ?? '', 'Open the original search again.', 'search', 'directory');
    const backToDirectory = (text: string) => prefix + (cursor ?? board.browser.save(actor, channel, { kind: 'directory', text, after: '' }));
    if (request.kind === 'profile') {
      await showProfile(input, board, { kind: 'participantProfile', target: request.target, back: backToDirectory(request.target) });
      return;
    }
    const show = (title: string, body: string, next: string | null, profiles: ButtonBuilder[] = []) =>
      input.editReply({ ...clear, content: title + '\n\n' + body, flags: MessageFlags.SuppressEmbeds,
        allowedMentions: { parse: [] }, components: buttonRows(profiles, next ? [discordButton(prefix + next, 'Next page')] : []) });
    if (request.kind === 'search') {
      const page = await board.browser.searchMember(member, channel, request.query, cursor);
      const count = page.total + (page.capped ? '+' : '') + (page.total === 1 ? ' match' : ' matches');
      const lines = page.hits.map(hit => hitLine(hit, input.guildId));
      await show('**Board search** · ' + displayText(request.query.text, 80) + ' · ' + count,
        lines.join('\n\n') || 'No matching messages.', page.next);
      return;
    }
    const { text } = searchQuery(request.text);
    const page = await board.browser.directory(actor, channel, text, { cursor, member });
    const profiles: ButtonBuilder[] = [];
    let back: string | undefined;
    const lines = page.entries.map(item => {
      const name = displayText(item.name, 85);
      if (item.kind === 'post') return `[${name}](https://discord.com/channels/${input.guildId}/${item.id}) · post ${item.id}`;
      if (profileActor(item.id)) {profiles.push(profileButton(board, { member, channel }, {
        kind: 'participantProfile', target: item.id, back: back ??= backToDirectory(text)
      }, item.name));}
      return name + ' · ' + displayText(item.id, 80);
    });
    await show('**Board directory** · ' + displayText(text, 80), lines.join('\n\n') || 'No matching posts or participants.', page.next, profiles);
  } catch (error) {
    await panelError(input, error, 'Search is unavailable.', clear);
  }
}
