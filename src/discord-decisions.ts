import { deferPanel, type PanelInput } from './discord-board-interaction.js';
import { selectRow, textModal, textInput, pageButtons, discordButton as button, actionRow as row } from './components.js';
import type { Config } from './config.js';
import { discordNotFound } from './chat.js';
import { discordBotId } from './discord-directory.js';
import {
  ChannelType, ComponentType, type Client, PermissionFlagsBits, escapeMarkdown, MessageFlags, TextInputStyle, type InteractionEditReplyOptions
} from 'discord.js';
import {
  DecisionUnavailable, StaleDecision, defaultInbox, inboxFilters, inboxSorts, type DecisionAccess,
  type InboxLocation, type BoardDecisions
} from './board-decisions.js';
import { presenceListId } from './discord-presence.js';
import { compact, countLabel } from './render.js';

export async function discordDecisionAccess(client: Client, config: Pick<Config, 'allowedUserIds' | 'boardForumId' | 'guildId'>, owner: string, id: string, mode: 'read' | 'write', message?: string): ReturnType<DecisionAccess> {
  return discordThreadAccess(client,config,config.boardForumId,owner,id,mode,message);
}
export async function discordThreadAccess(client: Client, config: Pick<Config,'allowedUserIds'|'guildId'>, parentId:string|undefined,
  owner:string,id:string,mode:'read'|'write',message?:string):ReturnType<DecisionAccess> {
  if (!config.allowedUserIds.includes(owner) || !parentId) return false;
  try {
    const channel = await client.channels.fetch(id, { force: true });
    const parent = channel?.type === ChannelType.GuildForum && channel.id === parentId;
    if (!channel || (!parent && (channel.type !== ChannelType.PublicThread || channel.parentId !== parentId)) || channel.guildId !== config.guildId) return false;
    const bot = await discordBotId(client);
    const people = [...new Set([owner, bot])];
    const [forum, members] = await Promise.all([
      parent ? channel : client.channels.fetch(parentId, { force: true }),
      Promise.all(people.map(user => channel.guild.members.fetch({ user, force: true }))),
      channel.guild.roles.fetch()
    ]);
    if (forum?.type !== ChannelType.GuildForum || forum.guildId !== config.guildId) return false;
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

export { decisionCommands } from './discord-commands.js';

type View = Awaited<ReturnType<BoardDecisions['open']>>;
const answerLetters = new Map(Array.from('abcdefghijklmnopqrst', (letter, index) => [String(index), letter]));
const menu = (id: string, label: string, options: Array<{ label: string; value: string }>, max = 1) =>
  selectRow(id, label, options, max);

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
  for (const source of item.sources) {if (!quoted.has(source))
    {sections.push(sourceLabel(source,guild) + ('removed' in source ? ' · unavailable' : ''));}}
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
  if (item.description) text.push(compact(escapeMarkdown(item.description),180));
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
  const controls: Array<NonNullable<InteractionEditReplyOptions['components']>[number]> = [];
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
  const controls: Array<NonNullable<InteractionEditReplyOptions['components']>[number]> = [];
  if (items.length) {controls.push(menu(prefix + 'open:' + key, 'Open a question', items.map(i => ({
    label: compact((i.seen ? '' : '• ') + i.title.replace(/\s+/g, ' '), 100), value: String(i.id)
  }))));}
  controls.push(menu(prefix + 'sort:' + key, 'Sort questions', inboxSorts.flatMap(sort => (['asc', 'desc'] as const).map((direction, i) =>
    ({ label: sortNames[sort][i]!, value: locationKey({ ...location, sort, direction, page: 0, afterId: 0 }) })))));
  const filters = inboxFilters.filter(f => f !== location.filter).map(filter => button(prefix + 'browse:' + locationKey({ ...location, filter, page: 0, afterId: 0 }), filter[0]!.toUpperCase() + filter.slice(1)));
  if (items.some(i => !i.seen)) filters.push(button(prefix + 'read:' + key, 'Mark page read'));
  filters.push(button(prefix + 'forum:0', 'Forum questions'), button(prefix + 'tasks:0', 'Forum tasks'));
  controls.push(row(...filters));
  const navigation = pageButtons(location.page, location.page + 1 < pages,
    (label, page) => button(prefix + 'browse:' + locationKey({ ...location, page }), label));
  navigation.push(button(prefix + 'plans:0', 'Forum plans'));
  controls.push(row(...navigation));
  return {
    content: '**My Inbox · ' + location.filter + '**\n' + (count ? countLabel(count, 'question') + ' · ' : '') + sortNames[location.sort][location.direction === 'asc' ? 0 : 1]
      + (pages > 1 ? ' · Page ' + (location.page + 1) + ' of ' + pages : '') + (items.length ? '' : '\nNo questions on this page.'),
    components: controls, allowedMentions: { parse: [] }
  };
}

async function movePicker(decisions: BoardDecisions, owner: string, prefix: string, item: View, side: 'before' | 'after', page: number, expected?: number): Promise<InteractionEditReplyOptions> {
  const result = await decisions.page(owner, { ...defaultInbox, filter: item.state === 'open' ? 'open' : 'archived', page }, item.id);
  if (expected !== undefined && result.orderVersion !== expected) throw new Error('Your Inbox order changed. Open Move again.');
  const position = [item.id.toString(36), result.orderVersion.toString(36)].join(':') + ':';
  const key = position + (side === 'before' ? 'b' : 'a');
  const controls: Array<NonNullable<InteractionEditReplyOptions['components']>[number]> = [];
  const options = result.items.map(i => ({ label: compact(i.title.replace(/\s+/g, ' '), 100), value: i.id.toString(36) }));
  if (options.length) controls.push(menu(prefix + 'place:' + key, 'Place ' + side + ' this question', options));
  const other = side === 'before' ? 'after' : 'before';
  const base = prefix + 'neighbors:' + key + ':';
  const buttons = [button(prefix + 'neighbors:' + position + (other === 'before' ? 'b' : 'a') + ':' + result.location.page.toString(36), 'Place ' + other),
  button(prefix + 'last:' + key, 'Move to end')];
  buttons.push(...pageButtons(result.location.page, result.location.page + 1 < result.pages,
    (label, page) => button(base + page.toString(36), label)));
  controls.push(row(...buttons), row(button(prefix + 'resume', 'Inbox')));
  const current = await decisions.inspect(owner, item.id);
  return { content: 'Move **' + escapeMarkdown(current.title) + '** in your manual order.', components: controls };
}
async function inboxResponse(interaction: PanelInput, decisions: BoardDecisions, prefix: string,
  [action, param, ver, selected, cursor]: string[]): Promise<InteractionEditReplyOptions> {
  const owner = interaction.user.id; const guild = interaction.guildId!;
  const id = Number(param); const version = Number(ver);
  const list = (location: InboxLocation) => listing(decisions, owner, prefix, location);
  const show = (item: View, location = decisions.saved(owner).location) => detail(prefix, item, guild, location);
  const rotate = (request: string, activate: boolean) => {
    const grant = decisions.rotation(owner, request, activate);
    const who = escapeMarkdown(grant.name) + ' (`' + grant.agent + '`)';
    return grant.applied ? { content: 'Credential rotation recorded for ' + who + '.', components: [] } :
      {
        content: 'Replace the credential for ' + who + '? Its current key will stop working. Its grants and questions stay with this agent.',
        components: [row(button(prefix + 'activate:' + request, 'Replace credential'))]
      };
  };
  const place = async (neighbor: number | null) => {
    const question = parseInt(param!, 36);
    await decisions.move(owner, { id: question, neighbor, side: neighbor === null || selected === 'a' ? 'after' : 'before', version: parseInt(ver!, 36) }, interaction.id);
    const moved = await decisions.inspect(owner, question);
    return list({ ...defaultInbox, filter: moved.state === 'open' ? 'open' : 'archived' });
  };
  if (action === 'browse') return list(parseLocation(param!));
  // Older cards have an ID cursor in the original ascending list.
  if (action === 'page') return list({ ...defaultInbox, filter: param as InboxLocation['filter'], sort: 'latest', afterId: version });
  if (interaction.isChatInputCommand()) {
    const options = interaction.options;
    if (action === 'link-agent') {
      const grant = await decisions.link(owner, options.getString('agent', true), interaction.channelId!, interaction.id);
      const access=decisions.delegateControl(owner,grant.channel,grant.grantId);
      return { content: 'Linked ' + escapeMarkdown(grant.name) + ' to <#' + grant.channel + '>. Grant ID `' + grant.grantId + '`.\n' +
        (access.enabled ? 'This agent can manage your other agents’ questions from this post when it can read every source.' :
          'This agent can manage its own questions. You can also allow it to read, close, restore and reorder your other agents’ questions from this post when it can read every source.'),
        components:[row(button(prefix+'delegate:'+access.token,access.enabled?'Remove Inbox delegation':'Allow Inbox delegation'))]};
    }
    if (action === 'agents') {
      const found = await decisions.grants(owner, options.getInteger('after') ?? 0);
      const lines = found.slice(0, 10).map(g => compact(escapeMarkdown(g.name), 64) + (g.channel ? ' · <#' + g.channel + '>' : ' · destination unavailable') + (g.delegatesInbox ? ' · Inbox delegation enabled' : '') + '\nGrant `' + g.grantId + '` · Agent `' + g.agent + '`');
      if (found.length > 10) lines.push('Continue with `/diswarm board agents after:' + found[9]!.cursor + '`.');
      return { content: lines.join('\n') || 'You have no grants on this page.', components:[row(button(presenceListId(owner),'Agent presence'))] };
    }
    if (action === 'notices') {
      let p = decisions.notices.preferences(owner);
      const minutes = options.getInteger('minutes');
      const start = options.getInteger('quiet-start'); const end = options.getInteger('quiet-end');
      const clear = options.getBoolean('clear-quiet');
      const hours = start !== null || end !== null;
      if (clear && hours) throw new Error('Choose quiet hours or clear the existing window.');
      const editHours = hours || clear;
      if (editHours || minutes !== null)
        {p = decisions.notices.configure(owner, minutes ?? p.minutes, editHours ? start : p.quietStart, editHours ? end : p.quietEnd);}
      return {
        content: p.minutes ? 'Private Inbox DM digest · ' + p.minutes + ' min.' +
          (p.quietStart === null ? '' : ' Quiet hours ' + String(p.quietStart).padStart(2, '0') + ':00–' + String(p.quietEnd).padStart(2, '0') + ':00 UTC.') +
          (p.blocked ? ' Discord declined the last DM. Enable DMs and set the interval again to resume.' : ' Only a reminder and forum link are sent.') : 'Private Inbox DMs are off.'
      };
    }
    if (action === 'revoke') {
      decisions.revoke(owner, options.getString('grant', true));
      return { content: 'Agent grant revoked.' };
    }
    if (action === 'rotate') return rotate(options.getString('request', true), false);
    if (action === 'inbox' || action === 'resume') {
      const saved = decisions.saved(owner);
      const filter = options.getString('view') as InboxLocation['filter'] | null;
      if (filter) return list({ ...saved.location, filter, page: 0, afterId: 0 });
      if (action === 'inbox' && saved.selected) {
        try {
          const item = await decisions.inspect(owner, saved.selected);
          if ((item.state !== 'open') === (saved.location.filter === 'archived')) return show(item, saved.location);
        } catch (error) { if (!(error instanceof DecisionUnavailable)) throw error; }
      }
      return list(saved.location);
    }
  } else if (action === 'resume') return list(decisions.saved(owner).location);
  else if (interaction.isButton()) {
    if (action === 'activate') return rotate(param!, true);
    if (action === 'last') return place(null);
    if (action === 'delegate') {
      const enabled=await decisions.confirmDelegation(owner,interaction.channelId!,param!);
      return {content:enabled?'Inbox delegation is enabled for this agent in this post. Only you can answer.':'Inbox delegation is off for this agent in this post.',components:[]};
    }
    if (action === 'evidence') {
      const item = await decisions.inspect(owner,id);
      if (item.version !== version) throw new Error('This question changed. Reopen it to review the current evidence.');
      const pages = evidencePages(item,guild);
      const page = Number(selected); const key = prefix + 'evidence:' + id + ':' + version + ':';
      if (!pages[page]) throw new Error('This evidence page is unavailable.');
      const buttons = [button(prefix + 'question:' + id, 'Question')];
      buttons.push(...pageButtons(page, page + 1 < pages.length, (label, n) => button(key + n, label + ' evidence')));
      return {content: '**' + escapeMarkdown(item.title) + '**', embeds: [{title: 'Evidence · ' + (page+1) + '/' + pages.length, description:pages[page]}],
        components:[row(...buttons)]};
    }
    if (action === 'read') {
      const pick = interaction.message.components.flatMap(part => {
        const data = part.toJSON();
        return data.type === ComponentType.ActionRow ? data.components : [];
      }).find(c => c.type === ComponentType.StringSelect && c.custom_id === prefix + 'open:' + param);
      if (pick?.type !== ComponentType.StringSelect) throw new Error('Reopen the page to mark its questions read.');
      await decisions.markRead(owner, pick.options.map(o => Number(o.value)));
      return list(parseLocation(param!));
    }
    if (action === 'arrange') return movePicker(decisions, owner, prefix, await decisions.inspect(owner, id), 'before', 0);
    if (action === 'neighbors') {return movePicker(decisions, owner, prefix, await decisions.inspect(owner, parseInt(param!, 36)),
      selected === 'a' ? 'after' : 'before', parseInt(cursor!, 36), parseInt(ver!, 36));}
    if (action === 'question') return show(await decisions.open(owner, id));
    if (action === 'retry') return show(await decisions.retryDelivery(owner, id));
    if (action === 'dismissed' || action === 'done' || action === 'restore')
      {return show(await decisions.change(owner, { id, version, action }, interaction.id));}
  } else if (interaction.isStringSelectMenu()) {
    const [choice] = interaction.values;
    if (action === 'place') return place(parseInt(choice!, 36));
    if (action === 'sort') return list(parseLocation(choice!));
    if (action === 'open') {
      const location = param ? parseLocation(param) : decisions.saved(owner).location;
      const item = await decisions.open(owner, Number(choice));
      decisions.remember(owner, location, item.id);
      return show(item, location);
    }
  } else if (interaction.isModalSubmit() && (action === 'ans' || action === 'submit')) {
    const modern = action === 'ans';
    if (modern && !/^(-|[a-t]{1,20})$/.test(selected ?? '')) throw new Error('Invalid answer selection.');
    const choices = modern ? (selected === '-' ? [] : Array.from(selected!, c => c.charCodeAt(0) - 97))
      : (selected === 'text' ? [] : [Number(selected)]);
    const question = modern ? parseInt(param!, 36) : id;
    const note = interaction.fields.getTextInputValue('note');
    let result;
    try { result = await decisions.answer(owner, question, { version: modern ? parseInt(ver!, 36) : version, selection: choices, note }, interaction.id); }
    catch (error) {
      if (!(error instanceof StaleDecision)) throw error;
      const item = await decisions.preserveDraft(owner, question, note);
      const fresh = show(item);
      return { ...fresh, content: 'This question changed. Review the current choices.\n' + fresh.content };
    }
    return {
      content: (result.destination==='chat'?'Recorded in private agent chat at message ':'Recorded in task history at entry ') + result.entry + '.\n' + escapeMarkdown(compact(result.text, 700)),
      components: [row(button(prefix + 'resume', 'Inbox'))]
    };
  }
  throw new Error('Reopen the Inbox for current controls.');
}

export async function interactDecisions(interaction: PanelInput, decisions: BoardDecisions | undefined, forum?: string) {
  const owner = interaction.user.id;
  const prefix = 'dx:inbox:' + forum + ':' + owner + ':';
  if (!forum || !decisions || (!interaction.isChatInputCommand() && !interaction.customId.startsWith(prefix))) {
    await interaction.reply({ content: 'This Inbox control is unavailable.', flags: MessageFlags.Ephemeral }); return;
  }
  const args = interaction.isChatInputCommand() ? [interaction.options.getSubcommand()] : interaction.customId.slice(prefix.length).split(':');
  const [action, param, ver] = args;
  if (((action === 'choose'||action==='chooseChat') && interaction.isStringSelectMenu()) || ((action === 'write'||action==='writeChat') && interaction.isButton())) {
    const choices = interaction.isStringSelectMenu() ? interaction.values.map(v => answerLetters.get(v)) : [];
    if (choices.includes(undefined) || new Set(choices).size !== choices.length) {
      await interaction.reply({ content: 'Select distinct choices from this question.', flags: MessageFlags.Ephemeral }); return;
    }
    const choice = choices.join('') || '-';
    const field = textInput('note', choices.length ? 'Optional note with your selection' : 'Your answer',
      1200, TextInputStyle.Paragraph).setRequired(!choices.length);
    const note = interaction.message?.embeds?.find(embed => embed.title === 'Unsent note')?.description;
    if (note) field.setValue(note);
    await interaction.showModal(textModal(
      prefix + ['ans', Number(param).toString(36), Number(ver).toString(36), choice].join(':'),
      action?.endsWith('Chat')?'Send answer to private agent chat':'Send answer to task post',
      field
    ));
    return;
  }
  await deferPanel(interaction);
  try {
    const response = await inboxResponse(interaction, decisions, prefix, args);
    await interaction.editReply({ embeds: [], ...response, allowedMentions: { parse: [] } });
  } catch (error) {
    await interaction.editReply({ content: compact(error instanceof Error ? error.message : 'Inbox unavailable.'), embeds: [], components: [], allowedMentions: { parse: [] } });
  }
}
