import type { Config } from './config.js';
import { discordNotFound } from './chat.js';
import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, ComponentType, type Client, Routes, type APIUser, PermissionFlagsBits, escapeMarkdown, MessageFlags, ModalBuilder, SlashCommandSubcommandGroupBuilder,
  StringSelectMenuBuilder, TextInputBuilder, TextInputStyle, type ButtonInteraction, type ChatInputCommandInteraction,
  type InteractionEditReplyOptions, type ModalSubmitInteraction, type StringSelectMenuInteraction
} from 'discord.js';
import {
  DecisionUnavailable, StaleDecision, defaultInbox, inboxFilters, inboxSorts, type DecisionAccess,
  type InboxLocation, type BoardDecisions
} from './board-decisions.js';
import { presenceListId } from './discord-presence.js';
import { compact } from './render.js';

export async function discordDecisionAccess(client: Client, config: Pick<Config, 'allowedUserIds' | 'boardForumId' | 'guildId'>, owner: string, id: string, mode: 'read' | 'write', message?: string): ReturnType<DecisionAccess> {
  return discordThreadAccess(client,config,config.boardForumId,ChannelType.GuildForum,owner,id,mode,message);
}
export async function discordThreadAccess(client: Client, config: Pick<Config,'allowedUserIds'|'guildId'>, parentId:string|undefined,
  parentType:ChannelType.GuildForum|ChannelType.GuildText, owner:string,id:string,mode:'read'|'write',message?:string):ReturnType<DecisionAccess> {
  if (!config.allowedUserIds.includes(owner) || !parentId) return false;
  try {
    const channel = await client.channels.fetch(id, { force: true });
    const parent = channel?.type === parentType && channel.id === parentId;
    if (!channel || (!parent && (channel.type !== ChannelType.PublicThread || channel.parentId !== parentId)) || channel.guildId !== config.guildId) return false;
    const bot = client.user?.id ?? (await client.rest.get(Routes.user('@me')) as APIUser).id;
    const people = [...new Set([owner, bot])];
    const [forum, members] = await Promise.all([
      parent ? channel : client.channels.fetch(parentId, { force: true }),
      Promise.all(people.map(user => channel.guild.members.fetch({ user, force: true }))),
      channel.guild.roles.fetch()
    ]);
    if (forum?.type !== parentType || forum.guildId !== config.guildId) return false;
    if (mode === 'write' && channel.type === ChannelType.PublicThread && (channel.archived || channel.locked)) return false;
    for (const member of members) {
      const rights = forum.permissionsFor(member);
      if (!rights.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory])) return false;
      if (mode === 'write' && (member.isCommunicationDisabled() || !rights.has(PermissionFlagsBits.SendMessagesInThreads))) return false;
    }
    if (message) {
      if (channel.type !== ChannelType.PublicThread) return false;
      const target = await channel.messages.fetch({ message, force: true });
      if (target.id !== message || target.channelId !== id) return false;
    }
    return { name: channel.name };
  } catch (error) {
    if (discordNotFound(error, 10003) || discordNotFound(error, 10007) || discordNotFound(error, 10008) || (error as { status?: number })?.status === 403) return false;
    throw error;
  }
}

export const decisionCommands = () => new SlashCommandSubcommandGroupBuilder().setName('board').setDescription('Board agents and decisions')
  .addSubcommand(c => c.setName('inbox').setDescription('Open your decision Inbox')
    .addStringOption(o => o.setName('view').setDescription('Which questions to show').addChoices(
      { name: 'Open', value: 'open' }, { name: 'Unread', value: 'unread' }, { name: 'Archived', value: 'archived' })))
  .addSubcommand(c => c.setName('link-agent').setDescription('Allow your agent to ask questions from this post')
    .addStringOption(o => o.setName('agent').setDescription('Agent enrollment ID').setRequired(true)))
  .addSubcommand(c => c.setName('presence').setDescription('Inspect an agent’s request and polling history')
    .addStringOption(o => o.setName('agent').setDescription('Agent ID')))
  .addSubcommand(c => c.setName('agents').setDescription('List your grants and revocation IDs')
    .addIntegerOption(o => o.setName('after').setDescription('Next-page cursor').setMinValue(0)))
  .addSubcommand(c => c.setName('notices').setDescription('Manage your Inbox DM digest')
    .addIntegerOption(o => o.setName('minutes').setDescription('Batch interval in minutes (0 disables DMs)').setMinValue(0).setMaxValue(1440))
    .addIntegerOption(o => o.setName('quiet-start').setDescription('Quiet start hour (UTC, 0–23)').setMinValue(0).setMaxValue(23))
    .addIntegerOption(o => o.setName('quiet-end').setDescription('Quiet end hour (UTC, 0–23)').setMinValue(0).setMaxValue(23))
    .addBooleanOption(o => o.setName('clear-quiet').setDescription('Clear quiet hours')))
  .addSubcommand(c => c.setName('rotate').setDescription('Review a replacement agent key')
    .addStringOption(o => o.setName('request').setDescription('Rotation request ID').setRequired(true)))
  .addSubcommand(c => c.setName('revoke').setDescription('Revoke an agent grant')
    .addStringOption(o => o.setName('grant').setDescription('Grant ID from your list').setRequired(true)));

type Input = ChatInputCommandInteraction | ButtonInteraction | StringSelectMenuInteraction | ModalSubmitInteraction;
type View = Awaited<ReturnType<BoardDecisions['open']>>;
const button = (id: string, label: string) => new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(ButtonStyle.Secondary);
const row = (...buttons: ButtonBuilder[]) => new ActionRowBuilder<ButtonBuilder>().addComponents(buttons);
const menu = (id: string, label: string, options: { label: string; value: string }[], max = 1) =>
  new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(new StringSelectMenuBuilder().setCustomId(id).setPlaceholder(label).setMaxValues(max).addOptions(options));

function locationKey(location: InboxLocation) {
  return [inboxFilters.indexOf(location.filter), inboxSorts.indexOf(location.sort), location.direction === 'asc' ? 0 : 1].join('') + '.' + location.page.toString(36) + (location.afterId ? '.' + location.afterId.toString(36) : '');
}
function parseLocation(key: string): InboxLocation {
  const match = /^([0-2])([0-3])([01])\.([0-9a-z]+)(?:\.([0-9a-z]+))?$/.exec(key);
  if (!match) throw new Error('This Inbox page is unavailable.');
  return { filter: inboxFilters[Number(match[1])]!, sort: inboxSorts[Number(match[2])]!, direction: match[3] === '0' ? 'asc' : 'desc', page: parseInt(match[4]!, 36), ...(match[5] ? { afterId: parseInt(match[5], 36) } : {}) };
}
function sourceLabel(source: View['sources'][number], guild: string) {
  if (source.task === 'chat') return 'Private chat · Message ' + source.seq;
  const label = 'Evidence entry ' + source.seq;
  return source.message ? '[' + label + '](https://discord.com/channels/' + guild + '/' + source.channel + '/' + source.message + ')' :
    label + ' in <#' + source.channel + '>';
}

function evidencePages(item: View, guild: string) {
  const sections = [escapeMarkdown(item.description)];
  const quoted = new Set<View['sources'][number]>();
  for (const block of item.blocks) {
    if (block.type === 'text') sections.push(escapeMarkdown(block.text));
    else {
      const ref = block.source;
      const source = item.sources.find(s => typeof ref === 'number'
        ? s.seq === ref && s.channel === item.channel && (s.task === 'chat') === (item.destination === 'chat')
        : s.seq === ref.seq && s.task === ref.task);
      if (!source) continue;
      quoted.add(source);
      sections.push(sourceLabel(source, guild) + '\n' +
        ('text' in source ? escapeMarkdown(String(source.text)) || '(attachment only)' : 'Source unavailable'));
    }
  }
  for (const source of item.sources) if (!quoted.has(source))
    sections.push(sourceLabel(source,guild) + ('removed' in source ? ' · unavailable' : ''));
  const pages: string[] = [];
  let page = '';
  for (const section of sections.filter(Boolean)) {
    if (page && page.length + section.length + 2 > 2700) { pages.push(page); page=''; }
    if (page) page += '\n\n';
    // Discord counts UTF-16 units. Preserve complete Unicode characters across page boundaries.
    for (const ch of section) {
      if (page.length + ch.length > 2700) { pages.push(page); page=''; }
      page += ch;
    }
  }
  if (page) pages.push(page);
  return pages;
}

function detail(prefix: string, item: View, guild: string, location: InboxLocation): InteractionEditReplyOptions {
  const target = 'https://discord.com/channels/' + guild + '/' + item.channel;
  const chat = item.destination === 'chat';
  const agent = escapeMarkdown(item.agent);
  let destination: string;
  if (chat) {
    destination = 'Answer goes to your private chat with ' + agent +
      (item.anchor ? ' as a reply to message ' + item.anchor : '') + '.';
  } else if (item.anchor) {
    destination = 'Answer replies to [this message](' + target + '/' + item.anchor + ') in <#' + item.channel + '>.';
  } else {
    destination = 'Answer goes to <#' + item.channel + '>.';
  }
  const text = ['**' + escapeMarkdown(item.title) + '**', 'From ' + agent, destination];
  const paged = Boolean(item.description || item.blocks.length || item.sources.length > 5);
  if (paged && item.description) text.push(compact(escapeMarkdown(item.description),180));
  const evidence = paged ? [] : item.sources.map(source => {
    if (source.task === 'chat') {
      const quote = 'text' in source ? ' · ' + compact(escapeMarkdown(String(source.text)), 120) : ' · unavailable';
      return 'Chat evidence · Message ' + source.seq + quote;
    }
    return source.message ? sourceLabel(source, guild) :
      'Evidence entry ' + source.seq + ('removed' in source ? ' · unavailable' : ' · recorded in task history');
  });
  if (item.answer) {
    text.push('Recorded answer · ' + compact(escapeMarkdown(item.answer.text), 400));
    if (chat) text.push('Saved in your private chat at message '+item.answer.entry+'.');
    else if (item.projected?.message) text.push('[Open posted answer](' + target + '/' + item.projected.message + ')');
    else text.push(item.projected?.blocked ? 'Forum delivery is blocked.' : 'Waiting for forum delivery.');
  }
  const tail = ':' + item.id + ':' + item.version;
  const controls: NonNullable<InteractionEditReplyOptions['components']>[number][] = [];
  if (item.state === 'open') {
    if (item.choices.length) controls.push(menu(prefix + (chat ? 'chooseChat' : 'choose') + tail, item.multiple ? 'Choose one or more answers' : 'Choose an answer', item.choices.map((label, i) => ({ label, value: String(i) })), item.multiple ? item.choices.length : 1));
    controls.push(row(button(prefix + (chat ? 'writeChat' : 'write') + tail, 'Write answer'), button(prefix + 'done' + tail, 'Mark done'), button(prefix + 'dismissed' + tail, 'Dismiss')));
  } else {
    text.push('Archived · ' + item.state);
    controls.push(row(button(prefix + 'restore' + tail, 'Restore')));
  }
  const navigation = [button(prefix + 'browse:' + locationKey(location), 'Inbox'), button(prefix + 'arrange:' + item.id, 'Move'),button('dx:chat:open:'+item.agentId,'Chat with agent')];
  if (paged) navigation.push(button(prefix + 'evidence' + tail + ':0', 'Read evidence'));
  if (item.projected?.retryable) navigation.push(button(prefix + 'retry' + tail, 'Retry delivery'));
  controls.push(row(...navigation));
  const embeds = item.draft ? [{ title: 'Unsent note', description: item.draft }] : [];
  const withEvidence = [...text.slice(0, 3), ...evidence, ...text.slice(3)].join('\n');
  if (withEvidence.length <= 1900) return { content: withEvidence, embeds, components: controls, allowedMentions: { parse: [] } };
  embeds.push({ title: 'Evidence', description: evidence.join('\n') });
  return { content: text.join('\n'), embeds, components: controls, allowedMentions: { parse: [] } };
}

const sortNames = {
  manual: ['Manual order', 'Reverse manual order'], latest: ['Oldest first', 'Newest first'],
  channel: ['Post name A–Z', 'Post name Z–A'], agent: ['Agent name A–Z', 'Agent name Z–A']
} as const;

async function listing(decisions: BoardDecisions, owner: string, prefix: string, requested: InboxLocation): Promise<InteractionEditReplyOptions> {
  const { items, pages, location, count } = await decisions.page(owner, requested);
  decisions.remember(owner, location, null);
  const key = locationKey(location);
  const controls: NonNullable<InteractionEditReplyOptions['components']>[number][] = [];
  if (items.length) controls.push(menu(prefix + 'open:' + key, 'Open a question', items.map(i => ({
    label: compact((i.seen ? '' : '• ') + i.title.replace(/\s+/g, ' '), 100), value: String(i.id)
  }))));
  controls.push(menu(prefix + 'sort:' + key, 'Sort questions', inboxSorts.flatMap(sort => (['asc', 'desc'] as const).map((direction, i) =>
    ({ label: sortNames[sort][i]!, value: locationKey({ ...location, sort, direction, page: 0, afterId: 0 }) })))));
  const filters = inboxFilters.filter(f => f !== location.filter).map(filter => button(prefix + 'browse:' + locationKey({ ...location, filter, page: 0, afterId: 0 }), filter[0]!.toUpperCase() + filter.slice(1)));
  if (items.some(i => !i.seen)) filters.push(button(prefix + 'read:' + key, 'Mark page read'));
  controls.push(row(...filters));
  const pageButtons: ButtonBuilder[] = [];
  if (location.page) pageButtons.push(button(prefix + 'browse:' + locationKey({ ...location, page: location.page - 1 }), 'Previous'));
  if (location.page + 1 < pages) pageButtons.push(button(prefix + 'browse:' + locationKey({ ...location, page: location.page + 1 }), 'Next'));
  if (pageButtons.length) controls.push(row(...pageButtons));
  return {
    content: '**My Inbox · ' + location.filter + '**\n' + (count ? count + ' question' + (count === 1 ? '' : 's') + ' · ' : '') + sortNames[location.sort][location.direction === 'asc' ? 0 : 1]
      + (pages > 1 ? ' · Page ' + (location.page + 1) + ' of ' + pages : '') + (items.length ? '' : '\nNo questions on this page.'),
    components: controls, allowedMentions: { parse: [] }
  };
}

async function movePicker(decisions: BoardDecisions, owner: string, prefix: string, item: View, side: 'before' | 'after', page: number, expected?: number): Promise<InteractionEditReplyOptions> {
  const result = await decisions.page(owner, { ...defaultInbox, filter: item.state === 'open' ? 'open' : 'archived', page }, item.id);
  if (expected !== undefined && result.orderVersion !== expected) throw new Error('Your Inbox order changed. Open Move again.');
  const position = [item.id.toString(36), result.orderVersion.toString(36)].join(':') + ':';
  const key = position + (side === 'before' ? 'b' : 'a');
  const controls: NonNullable<InteractionEditReplyOptions['components']>[number][] = [];
  const options = result.items.map(i => ({ label: compact(i.title.replace(/\s+/g, ' '), 100), value: i.id.toString(36) }));
  if (options.length) controls.push(menu(prefix + 'place:' + key, 'Place ' + side + ' this question', options));
  const other = side === 'before' ? 'after' : 'before';
  const base = prefix + 'neighbors:' + key + ':';
  const buttons = [button(prefix + 'neighbors:' + position + (other === 'before' ? 'b' : 'a') + ':' + result.location.page.toString(36), 'Place ' + other),
  button(prefix + 'last:' + key, 'Move to end')];
  if (result.location.page) buttons.push(button(base + (result.location.page - 1).toString(36), 'Previous'));
  if (result.location.page + 1 < result.pages) buttons.push(button(base + (result.location.page + 1).toString(36), 'Next'));
  controls.push(row(...buttons), row(button(prefix + 'resume', 'Inbox')));
  const current = await decisions.inspect(owner, item.id);
  return { content: 'Move **' + escapeMarkdown(current.title) + '** in your manual order.', components: controls };
}
export async function interactDecisions(interaction: Input, decisions: BoardDecisions | undefined, forum?: string) {
  const owner = interaction.user.id;
  const prefix = 'dx:inbox:' + forum + ':' + owner + ':';
  if (!forum || !decisions || (!interaction.isChatInputCommand() && !interaction.customId.startsWith(prefix))) {
    await interaction.reply({ content: 'This Inbox control is unavailable.', flags: MessageFlags.Ephemeral }); return;
  }
  const [action, param, ver, selected, cursor] = interaction.isChatInputCommand() ? [interaction.options.getSubcommand()] : interaction.customId.slice(prefix.length).split(':');
  const id = Number(param), version = Number(ver);
  if (((action === 'choose'||action==='chooseChat') && interaction.isStringSelectMenu()) || ((action === 'write'||action==='writeChat') && interaction.isButton())) {
    const choices = interaction.isStringSelectMenu() ? interaction.values.map(v => /^([0-9]|1[0-9])$/.test(v) ? Number(v) : -1) : [];
    if (choices.includes(-1) || choices.length > 20 || new Set(choices).size !== choices.length) {
      await interaction.reply({ content: 'Select distinct choices from this question.', flags: MessageFlags.Ephemeral }); return;
    }
    const choice = choices.length ? choices.map(i => String.fromCharCode(97 + i)).join('') : '-';
    const field = new TextInputBuilder().setCustomId('note').setLabel(choice === '-' ? 'Your answer' : 'Optional note with your selection')
      .setStyle(TextInputStyle.Paragraph).setRequired(choice === '-').setMaxLength(1200);
    const note = interaction.message?.embeds?.find(embed => embed.title === 'Unsent note')?.description;
    if (note) field.setValue(note);
    await interaction.showModal(new ModalBuilder().setCustomId(prefix + ['ans', id.toString(36), version.toString(36), choice].join(':')).setTitle(action?.endsWith('Chat')?'Send answer to private agent chat':'Send answer to task post')
      .addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(field)));
    return;
  }
  if (interaction.isChatInputCommand() || (interaction.isModalSubmit() && !interaction.isFromMessage?.())) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  } else await interaction.deferUpdate();
  try {
    let response: InteractionEditReplyOptions;
    if (interaction.isChatInputCommand() && action === 'link-agent') {
      const grant = await decisions.link(owner, interaction.options.getString('agent', true), interaction.channelId!, interaction.id);
      const access=decisions.delegateControl(owner,grant.channel,grant.grantId);
      response = { content: 'Linked ' + escapeMarkdown(grant.name) + ' to <#' + grant.channel + '>. Grant ID `' + grant.grantId + '`.\n' +
        (access.enabled ? 'This agent can manage your other agents’ questions from this post when it can read every source.' :
          'This agent can manage its own questions. You can also allow it to read, close, restore and reorder your other agents’ questions from this post when it can read every source.'),
        components:[row(button(prefix+'delegate:'+access.token,access.enabled?'Remove Inbox delegation':'Allow Inbox delegation'))]};
    } else if(action==='delegate' && interaction.isButton()) {
      const enabled=await decisions.confirmDelegation(owner,interaction.channelId!,param!);
      response={content:enabled?'Inbox delegation is enabled for this agent in this post. Only you can answer.':'Inbox delegation is off for this agent in this post.',components:[]};
    } else if (interaction.isChatInputCommand() && action === 'agents') {
      const found = await decisions.grants(owner, interaction.options.getInteger('after') ?? 0);
      const lines = found.slice(0, 10).map(g => compact(escapeMarkdown(g.name), 64) + (g.channel ? ' · <#' + g.channel + '>' : ' · destination unavailable') + (g.delegatesInbox ? ' · Inbox delegation enabled' : '') + '\nGrant `' + g.grantId + '` · Agent `' + g.agent + '`');
      if (found.length > 10) lines.push('Continue with `/diswarm board agents after:' + found[9]!.cursor + '`.');
      response = { content: lines.join('\n') || 'You have no grants on this page.', components:[row(button(presenceListId(owner),'Agent presence'))] };
    } else if (action === 'notices' && interaction.isChatInputCommand()) {
      let p = decisions.notices.preferences(owner);
      const minutes = interaction.options.getInteger('minutes');
      const start = interaction.options.getInteger('quiet-start'), end = interaction.options.getInteger('quiet-end');
      const clear = interaction.options.getBoolean('clear-quiet');
      if (clear && (start !== null || end !== null)) throw new Error('Choose quiet hours or clear the existing window.');
      if (minutes !== null || start !== null || end !== null || clear) {
        const keep = start === null && end === null && !clear;
        p = decisions.notices.configure(owner, minutes ?? p.minutes, keep ? p.quietStart : start, keep ? p.quietEnd : end);
      }
      response = {
        content: p.minutes ? 'Private Inbox DM digest · ' + p.minutes + ' min.' +
          (p.quietStart === null ? '' : ' Quiet hours ' + String(p.quietStart).padStart(2, '0') + ':00–' + String(p.quietEnd).padStart(2, '0') + ':00 UTC.') +
          (p.blocked ? ' Discord declined the last DM. Enable DMs and set the interval again to resume.' : ' Only a reminder and forum link are sent.') : 'Private Inbox DMs are off.'
      };
    } else if ((action === 'rotate' && interaction.isChatInputCommand()) || (action === 'activate' && interaction.isButton())) {
      const request = interaction.isChatInputCommand() ? interaction.options.getString('request', true) : param!;
      const grant = decisions.rotation(owner, request, action === 'activate');
      const who = escapeMarkdown(grant.name) + ' (`' + grant.agent + '`)';
      response = grant.applied ? { content: 'Credential rotation recorded for ' + who + '.', components: [] } :
        {
          content: 'Replace the credential for ' + who + '? Its current key will stop working. Its grants and questions stay with this agent.',
          components: [row(button(prefix + 'activate:' + request, 'Replace credential'))]
        };
    } else if (interaction.isChatInputCommand() && action === 'revoke') {
      decisions.revoke(owner, interaction.options.getString('grant', true));
      response = { content: 'Agent grant revoked.' };
    } else if ((action === 'inbox' && interaction.isChatInputCommand()) || action === 'resume') {
      const saved = decisions.saved(owner);
      const filter = interaction.isChatInputCommand() ? interaction.options.getString('view') as InboxLocation['filter'] | null : null;
      let item: View | undefined;
      if (action === 'inbox' && !filter && saved.selected) {
        try { item = await decisions.inspect(owner, saved.selected); }
        catch (error) { if (!(error instanceof DecisionUnavailable)) throw error; }
      }
      response = item && (item.state !== 'open') === (saved.location.filter === 'archived')
        ? detail(prefix, item, interaction.guildId!, saved.location)
        : await listing(decisions, owner, prefix, filter ? { ...saved.location, filter, page: 0, afterId: 0 } : saved.location);
    } else if (action === 'browse' || (action === 'sort' && interaction.isStringSelectMenu())) {
      response = await listing(decisions, owner, prefix, parseLocation(action === 'sort' && interaction.isStringSelectMenu() ? interaction.values[0]! : param!));
    } else if (action === 'page') {
      // Older cards have an ID cursor in the original ascending list.
      response = await listing(decisions, owner, prefix, { ...defaultInbox, filter: param as InboxLocation['filter'], sort: 'latest', afterId: version });
    } else if (action === 'open' && interaction.isStringSelectMenu()) {
      const location = param ? parseLocation(param) : decisions.saved(owner).location;
      const item = await decisions.open(owner, Number(interaction.values[0]));
      decisions.remember(owner, location, item.id);
      response = detail(prefix, item, interaction.guildId!, location);
    } else if (action === 'evidence' && interaction.isButton()) {
      const item = await decisions.inspect(owner,id);
      if (item.version !== version) throw new Error('This question changed. Reopen it to review the current evidence.');
      const pages = evidencePages(item,interaction.guildId!);
      const page = Number(selected), key = prefix + 'evidence:' + id + ':' + version + ':';
      if (!Number.isSafeInteger(page) || page < 0 || !pages[page]) throw new Error('This evidence page is unavailable.');
      const buttons = [button(prefix + 'question:' + id, 'Question')];
      if (page > 0) buttons.push(button(key + (page-1), 'Previous evidence'));
      if (page + 1 < pages.length) buttons.push(button(key + (page+1), 'Next evidence'));
      response = {content: '**' + escapeMarkdown(item.title) + '**', embeds: [{title: 'Evidence · ' + (page+1) + '/' + pages.length, description:pages[page]}],
        components:[row(...buttons)]};
    } else if (action === 'question' && interaction.isButton()) {
      response = detail(prefix,await decisions.open(owner,id),interaction.guildId!,decisions.saved(owner).location);
    } else if (action === 'read' && interaction.isButton()) {
      const pick = interaction.message.components.flatMap(part => {
        const data = part.toJSON();
        return data.type === ComponentType.ActionRow ? data.components : [];
      }).find(c => c.type === ComponentType.StringSelect && c.custom_id === prefix + 'open:' + param);
      if (pick?.type !== ComponentType.StringSelect) throw new Error('Reopen the page to mark its questions read.');
      await decisions.markRead(owner, pick.options.map(o => Number(o.value)));
      response = await listing(decisions, owner, prefix, parseLocation(param!));
    } else if (action === 'arrange' && interaction.isButton()) {
      response = await movePicker(decisions, owner, prefix, await decisions.inspect(owner, id), 'before', 0);
    } else if (action === 'neighbors' && interaction.isButton()) {
      response = await movePicker(decisions, owner, prefix, await decisions.inspect(owner, parseInt(param!, 36)), selected === 'a' ? 'after' : 'before', parseInt(cursor!, 36), parseInt(ver!, 36));
    } else if ((action === 'place' && interaction.isStringSelectMenu()) || (action === 'last' && interaction.isButton())) {
      const neighbor = interaction.isStringSelectMenu() ? parseInt(interaction.values[0]!, 36) : null;
      await decisions.move(owner, parseInt(param!, 36), neighbor, neighbor === null || selected === 'a' ? 'after' : 'before', parseInt(ver!, 36), interaction.id);
      const moved = await decisions.inspect(owner, parseInt(param!, 36));
      response = await listing(decisions, owner, prefix, { ...defaultInbox, filter: moved.state === 'open' ? 'open' : 'archived' });
    } else if ((action === 'ans' || action === 'submit') && interaction.isModalSubmit()) {
      const modern = action === 'ans';
      if (modern && !/^(-|[a-t]{1,20})$/.test(selected ?? '')) throw new Error('Invalid answer selection.');
      const choices = modern ? (selected === '-' ? [] : Array.from(selected!, c => c.charCodeAt(0) - 97))
        : (selected === 'text' ? [] : [Number(selected)]);
      const question = modern ? parseInt(param!, 36) : id;
      const note = interaction.fields.getTextInputValue('note');
      let result;
      try { result = await decisions.answer(owner, question, modern ? parseInt(ver!, 36) : version, choices, note, interaction.id); }
      catch (error) {
        if (!(error instanceof StaleDecision)) throw error;
        const item = await decisions.preserveDraft(owner, question, note);
        const fresh = detail(prefix, item, interaction.guildId!, decisions.saved(owner).location);
        await interaction.editReply({ ...fresh, content: 'This question changed. Review the current choices.\n' + fresh.content });
        return;
      }
      response = {
        content: (result.destination==='chat'?'Recorded in private agent chat at message ':'Recorded in task history at entry ') + result.entry + '.\n' + escapeMarkdown(compact(result.text, 700)),
        components: [row(button(prefix + 'resume', 'Inbox'))]
      };
    } else if (action === 'retry' && interaction.isButton()) {
      response = detail(prefix, await decisions.retryDelivery(owner, id), interaction.guildId!, decisions.saved(owner).location);
    } else if ((action === 'dismissed' || action === 'done' || action === 'restore') && interaction.isButton()) {
      response = detail(prefix, await decisions.change(owner, id, version, action, interaction.id), interaction.guildId!, decisions.saved(owner).location);
    } else throw new Error('Reopen the Inbox for current controls.');
    await interaction.editReply({ embeds: [], ...response, allowedMentions: { parse: [] } });
  } catch (error) {
    await interaction.editReply({ content: compact(error instanceof Error ? error.message : 'Inbox unavailable.'), embeds: [], components: [], allowedMentions: { parse: [] } });
  }
}
