import { selectRow, pageButtons, discordButton as button, actionRow as row } from './components.js';
import { escapeMarkdown, type InteractionEditReplyOptions } from 'discord.js';
import { defaultInbox, inboxFilters, inboxSorts, type InboxLocation, type BoardDecisions } from './board-decisions.js';
import { compact, countLabel } from './render.js';
import type { DecisionReference } from './decision-evidence.js';

export type View = Awaited<ReturnType<BoardDecisions['open']>>;
type Source = View['sources'][number];
type Controls = Array<NonNullable<InteractionEditReplyOptions['components']>[number]>;
export const menu = (id: string, label: string, options: Array<{ label: string; value: string }>, max = 1) =>
  selectRow(id, label, options, max);

export function locationKey(location: InboxLocation) {
  return [inboxFilters.indexOf(location.filter), inboxSorts.indexOf(location.sort), location.direction === 'asc' ? 0 : 1].join('') + '.' + location.page.toString(36) + (location.afterId ? '.' + location.afterId.toString(36) : '');
}
export function parseLocation(key: string): InboxLocation {
  const match = /^([0-2])([0-3])([01])\.([0-9a-z]+)(?:\.([0-9a-z]+))?$/.exec(key);
  const [, filterIndex, sortIndex, direction, page, after] = match ?? [];
  const filter = inboxFilters[Number(filterIndex)];
  const sort = inboxSorts[Number(sortIndex)];
  if (!match || !filter || !sort || !page) throw new Error('This Inbox page is unavailable.');
  return { filter, sort, direction: direction === '0' ? 'asc' : 'desc', page: parseInt(page, 36), ...(after ? { afterId: parseInt(after, 36) } : {}) };
}
function sourceLabel(source: Source, guild: string) {
  if (source.task === 'chat') return 'Private chat · Message ' + source.seq;
  const label = 'Evidence entry ' + source.seq;
  return source.message ? '[' + label + '](https://discord.com/channels/' + guild + '/' + source.channel + '/' + source.message + ')' :
    label + ' in <#' + source.channel + '>';
}

function blockSource(item: View, ref: DecisionReference) {
  return item.sources.find(s => typeof ref === 'number'
    ? s.seq === ref && s.channel === item.channel && (s.task === 'chat') === (item.destination === 'chat')
    : s.seq === ref.seq && s.task === ref.task);
}

function evidenceSections(item: View, guild: string) {
  const sections = [escapeMarkdown(item.description)];
  const quoted = new Set<Source>();
  for (const block of item.blocks) {
    if (block.type === 'text') { sections.push(escapeMarkdown(block.text)); continue; }
    const source = blockSource(item, block.source);
    if (!source) continue;
    quoted.add(source);
    sections.push(sourceLabel(source, guild) + '\n' +
      ('text' in source ? escapeMarkdown(source.text) || '(attachment only)' : 'Source unavailable'));
  }
  for (const source of item.sources) {
    if (!quoted.has(source)) sections.push(sourceLabel(source, guild) + ('removed' in source ? ' · unavailable' : ''));
  }
  return sections.filter(Boolean);
}

export function evidencePages(item: View, guild: string) {
  const pages: string[] = [];
  let page = '';
  for (const section of evidenceSections(item, guild)) {
    if (page && page.length + section.length + 2 > 2700) { pages.push(page); page = ''; }
    if (page) page += '\n\n';
    // Discord counts UTF-16 units. Preserve complete Unicode characters across page boundaries.
    for (const ch of section) {
      if (page.length + ch.length > 2700) { pages.push(page); page = ''; }
      page += ch;
    }
  }
  if (page) pages.push(page);
  return pages;
}

function destinationLine(item: View, target: string) {
  if (item.destination === 'chat') {
    return 'Answer goes to your private chat with ' + escapeMarkdown(item.agent) +
      (item.anchor ? ' as a reply to message ' + item.anchor : '') + '.';
  }
  if (item.anchor) return 'Answer replies to [this message](' + target + '/' + item.anchor + ') in <#' + item.channel + '>.';
  return 'Answer goes to <#' + item.channel + '>.';
}

function evidenceLine(source: Source, guild: string) {
  if (source.task === 'chat') {
    const quote = 'text' in source ? ' · ' + compact(escapeMarkdown(source.text), 120) : ' · unavailable';
    return 'Chat evidence · Message ' + source.seq + quote;
  }
  return source.message ? sourceLabel(source, guild) :
    'Evidence entry ' + source.seq + ('removed' in source ? ' · unavailable' : ' · recorded in task history');
}

function answerLines(item: View, target: string) {
  if (!item.answer) return [];
  const recorded = 'Recorded answer · ' + compact(escapeMarkdown(item.answer.text), 400);
  if (item.destination === 'chat') return [recorded, 'Saved in your private chat at message ' + item.answer.entry + '.'];
  if (item.projected?.message) return [recorded, '[Open posted answer](' + target + '/' + item.projected.message + ')'];
  return [recorded, item.projected?.blocked ? 'Forum delivery is blocked.' : 'Waiting for forum delivery.'];
}

function stateControls(prefix: string, item: View): Controls {
  const chat = item.destination === 'chat';
  const tail = ':' + item.id + ':' + item.version;
  if (item.state !== 'open') return [row(button(prefix + 'restore' + tail, 'Restore'))];
  const controls: Controls = [];
  if (item.choices.length) controls.push(menu(prefix + (chat ? 'chooseChat' : 'choose') + tail, item.multiple ? 'Choose one or more answers' : 'Choose an answer', item.choices.map((label, i) => ({ label, value: String(i) })), item.multiple ? item.choices.length : 1));
  controls.push(row(button(prefix + (chat ? 'writeChat' : 'write') + tail, 'Write answer'), button(prefix + 'done' + tail, 'Mark done'), button(prefix + 'dismissed' + tail, 'Dismiss')));
  return controls;
}

function navigationRow(prefix: string, item: View, location: InboxLocation, paged: boolean) {
  const tail = ':' + item.id + ':' + item.version;
  const navigation = [button(prefix + 'browse:' + locationKey(location), 'Inbox'), button(prefix + 'arrange:' + item.id, 'Move'), button('dx:chat:open:' + item.agentId, 'Chat with agent')];
  if (paged) navigation.push(button(prefix + 'evidence' + tail + ':0', 'Read evidence'));
  if (item.projected?.retryable) navigation.push(button(prefix + 'retry' + tail, 'Retry delivery'));
  return row(...navigation);
}

export interface DetailInput { prefix: string; item: View; guild: string; location: InboxLocation }

export function detail({ prefix, item, guild, location }: DetailInput): InteractionEditReplyOptions {
  const target = 'https://discord.com/channels/' + guild + '/' + item.channel;
  const text = ['**' + escapeMarkdown(item.title) + '**', 'From ' + escapeMarkdown(item.agent), destinationLine(item, target)];
  const paged = Boolean(item.description || item.blocks.length || item.sources.length > 5);
  if (item.description) text.push(compact(escapeMarkdown(item.description), 180));
  const evidence = paged ? [] : item.sources.map(source => evidenceLine(source, guild));
  text.push(...answerLines(item, target));
  if (item.state !== 'open') text.push('Archived · ' + item.state);
  const controls = [...stateControls(prefix, item), navigationRow(prefix, item, location, paged)];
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
const sortName = (location: Pick<InboxLocation, 'sort' | 'direction'>) => sortNames[location.sort][location.direction === 'asc' ? 0 : 1];

function filterButtons(prefix: string, location: InboxLocation, unread: boolean) {
  const key = locationKey(location);
  const filters = inboxFilters.filter(f => f !== location.filter).map(filter => button(prefix + 'browse:' + locationKey({ ...location, filter, page: 0, afterId: 0 }), filter.charAt(0).toUpperCase() + filter.slice(1)));
  if (unread) filters.push(button(prefix + 'read:' + key, 'Mark page read'));
  filters.push(button(prefix + 'forum:0', 'Forum questions'), button(prefix + 'tasks:0', 'Forum tasks'));
  return filters;
}

export async function listing(decisions: BoardDecisions, owner: string, prefix: string, requested: InboxLocation): Promise<InteractionEditReplyOptions> {
  const { items, pages, location, count } = await decisions.page(owner, requested);
  decisions.remember(owner, location, null);
  const key = locationKey(location);
  const controls: Controls = [];
  if (items.length) {controls.push(menu(prefix + 'open:' + key, 'Open a question', items.map(i => ({
    label: compact((i.seen ? '' : '• ') + i.title.replace(/\s+/g, ' '), 100), value: String(i.id)
  }))));}
  controls.push(menu(prefix + 'sort:' + key, 'Sort questions', inboxSorts.flatMap(sort => (['asc', 'desc'] as const).map(direction =>
    ({ label: sortName({ sort, direction }), value: locationKey({ ...location, sort, direction, page: 0, afterId: 0 }) })))));
  controls.push(row(...filterButtons(prefix, location, items.some(i => !i.seen))));
  const navigation = pageButtons(location.page, location.page + 1 < pages,
    (label, page) => button(prefix + 'browse:' + locationKey({ ...location, page }), label));
  navigation.push(button(prefix + 'plans:0', 'Forum plans'));
  controls.push(row(...navigation));
  return {
    content: '**My Inbox · ' + location.filter + '**\n' + (count ? countLabel(count, 'question') + ' · ' : '') + sortName(location)
      + (pages > 1 ? ' · Page ' + (location.page + 1) + ' of ' + pages : '') + (items.length ? '' : '\nNo questions on this page.'),
    components: controls, allowedMentions: { parse: [] }
  };
}

export interface MovePickerInput { owner: string; prefix: string; item: View; side: 'before' | 'after'; page: number; expected?: number | undefined }

export async function movePicker(decisions: BoardDecisions, { owner, prefix, item, side, page, expected }: MovePickerInput): Promise<InteractionEditReplyOptions> {
  const result = await decisions.page(owner, { ...defaultInbox, filter: item.state === 'open' ? 'open' : 'archived', page }, item.id);
  if (expected !== undefined && result.orderVersion !== expected) throw new Error('Your Inbox order changed. Open Move again.');
  const position = [item.id.toString(36), result.orderVersion.toString(36)].join(':') + ':';
  const key = position + (side === 'before' ? 'b' : 'a');
  const controls: Controls = [];
  const options = result.items.map(i => ({ label: compact(i.title.replace(/\s+/g, ' '), 100), value: i.id.toString(36) }));
  if (options.length) controls.push(menu(prefix + 'place:' + key, 'Place ' + side + ' this question', options));
  const other = side === 'before' ? 'after' : 'before';
  const base = prefix + 'neighbors:' + key + ':';
  const buttons = [button(prefix + 'neighbors:' + position + (other === 'before' ? 'b' : 'a') + ':' + result.location.page.toString(36), 'Place ' + other),
    button(prefix + 'last:' + key, 'Move to end')];
  buttons.push(...pageButtons(result.location.page, result.location.page + 1 < result.pages,
    (label, target) => button(base + target.toString(36), label)));
  controls.push(row(...buttons), row(button(prefix + 'resume', 'Inbox')));
  const current = await decisions.inspect(owner, item.id);
  return { content: 'Move **' + escapeMarkdown(current.title) + '** in your manual order.', components: controls };
}
