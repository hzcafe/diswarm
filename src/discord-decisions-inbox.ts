import type { PanelInput } from './discord-board-interaction.js';
import { pageButtons, discordButton as button, actionRow as row } from './components.js';
import {
  ComponentType, escapeMarkdown, type ButtonInteraction, type ChatInputCommandInteraction, type InteractionEditReplyOptions,
  type ModalSubmitInteraction, type StringSelectMenuInteraction
} from 'discord.js';
import { DecisionUnavailable, StaleDecision, defaultInbox, inboxFilters, type InboxLocation, type BoardDecisions } from './board-decisions.js';
import { presenceListId } from './discord-presence.js';
import { compact } from './render.js';
import { detail, evidencePages, listing, movePicker, parseLocation, type View } from './discord-decisions-view.js';

type Response = InteractionEditReplyOptions;
export interface InboxArgs { action?: string | undefined; param?: string | undefined; ver?: string | undefined; selected?: string | undefined; cursor?: string | undefined }
export interface InboxRequest { interaction: PanelInput; decisions: BoardDecisions; prefix: string; args: InboxArgs }
type Handler<T> = (request: InboxRequest, interaction: T) => Promise<Response> | Response;
type CommandOptions = ChatInputCommandInteraction['options'];

const unavailable = () => new Error('Reopen the Inbox for current controls.');
const owner = (request: InboxRequest) => request.interaction.user.id;
const base36 = (value: string | undefined) => parseInt(value ?? '', 36);
const id = (request: InboxRequest) => Number(request.args.param);
const version = (request: InboxRequest) => Number(request.args.ver);
const list = (request: InboxRequest, location: InboxLocation) => listing(request.decisions, owner(request), request.prefix, location);

function required(value: string | null) {
  if (!value) throw unavailable();
  return value;
}
function show(request: InboxRequest, item: View, location = request.decisions.saved(owner(request)).location) {
  return detail({ prefix: request.prefix, item, guild: required(request.interaction.guildId), location });
}
function rotate(request: InboxRequest, credential: string, activate: boolean): Response {
  const grant = request.decisions.rotation(owner(request), credential, activate);
  const who = escapeMarkdown(grant.name) + ' (`' + grant.agent + '`)';
  return grant.applied ? { content: 'Credential rotation recorded for ' + who + '.', components: [] } :
    {
      content: 'Replace the credential for ' + who + '? Its current key will stop working. Its grants and questions stay with this agent.',
      components: [row(button(request.prefix + 'activate:' + credential, 'Replace credential'))]
    };
}
async function place(request: InboxRequest, neighbor: number | null) {
  const { decisions, args } = request;
  const question = base36(args.param);
  await decisions.move(owner(request), { id: question, neighbor, side: neighbor === null || args.selected === 'a' ? 'after' : 'before', version: base36(args.ver) }, request.interaction.id);
  const moved = await decisions.inspect(owner(request), question);
  return list(request, { ...defaultInbox, filter: moved.state === 'open' ? 'open' : 'archived' });
}
const filterNamed = (name: string | null | undefined) => inboxFilters.find(filter => filter === name);

async function linkAgent(request: InboxRequest, options: CommandOptions): Promise<Response> {
  const { decisions, prefix } = request;
  const grant = await decisions.link(owner(request), options.getString('agent', true), required(request.interaction.channelId), request.interaction.id);
  const access = decisions.delegateControl(owner(request), grant.channel, grant.grantId);
  return { content: 'Linked ' + escapeMarkdown(grant.name) + ' to <#' + grant.channel + '>. Grant ID `' + grant.grantId + '`.\n' +
    (access.enabled ? 'This agent can manage your other agents’ questions from this post when it can read every source.' :
      'This agent can manage its own questions. You can also allow it to read, close, restore and reorder your other agents’ questions from this post when it can read every source.'),
  components: [row(button(prefix + 'delegate:' + access.token, access.enabled ? 'Remove Inbox delegation' : 'Allow Inbox delegation'))] };
}

async function agents(request: InboxRequest, options: CommandOptions): Promise<Response> {
  const found = await request.decisions.grants(owner(request), options.getInteger('after') ?? 0);
  const lines = found.slice(0, 10).map(g => compact(escapeMarkdown(g.name), 64) + (g.channel ? ' · <#' + g.channel + '>' : ' · destination unavailable') + (g.delegatesInbox ? ' · Inbox delegation enabled' : '') + '\nGrant `' + g.grantId + '` · Agent `' + g.agent + '`');
  const next = found[9];
  if (found.length > 10 && next) lines.push('Continue with `/diswarm board agents after:' + next.cursor + '`.');
  return { content: lines.join('\n') || 'You have no grants on this page.', components: [row(button(presenceListId(owner(request)), 'Agent presence'))] };
}

type Preferences = ReturnType<BoardDecisions['notices']['preferences']>;
const hour = (value: number | null) => String(value).padStart(2, '0');
function noticeSummary(p: Preferences) {
  if (!p.minutes) return 'Private Inbox DMs are off.';
  return 'Private Inbox DM digest · ' + p.minutes + ' min.' +
    (p.quietStart === null ? '' : ' Quiet hours ' + hour(p.quietStart) + ':00–' + hour(p.quietEnd) + ':00 UTC.') +
    (p.blocked ? ' Discord declined the last DM. Enable DMs and set the interval again to resume.' : ' Only a reminder and forum link are sent.');
}

function notices(request: InboxRequest, options: CommandOptions): Response {
  const { notices: settings } = request.decisions;
  let p = settings.preferences(owner(request));
  const minutes = options.getInteger('minutes');
  const start = options.getInteger('quiet-start'); const end = options.getInteger('quiet-end');
  const clear = options.getBoolean('clear-quiet');
  const hours = start !== null || end !== null;
  if (clear && hours) throw new Error('Choose quiet hours or clear the existing window.');
  const editHours = hours || clear;
  if (editHours || minutes !== null)
    {p = settings.configure(owner(request), minutes ?? p.minutes, editHours ? start : p.quietStart, editHours ? end : p.quietEnd);}
  return { content: noticeSummary(p) };
}

async function inbox(request: InboxRequest, options: CommandOptions): Promise<Response> {
  const { decisions, args } = request;
  const saved = decisions.saved(owner(request));
  const filter = filterNamed(options.getString('view'));
  if (filter) return list(request, { ...saved.location, filter, page: 0, afterId: 0 });
  if (args.action === 'inbox' && saved.selected) {
    const item = await reopen(request, saved.selected);
    if (item && (item.state !== 'open') === (saved.location.filter === 'archived')) return show(request, item, saved.location);
  }
  return list(request, saved.location);
}
async function reopen(request: InboxRequest, selected: number) {
  try {
    return await request.decisions.inspect(owner(request), selected);
  } catch (error) {
    if (!(error instanceof DecisionUnavailable)) throw error;
    return undefined;
  }
}

const commands: Record<string, Handler<CommandOptions>> = {
  'link-agent': linkAgent, agents, notices, inbox, resume: inbox,
  revoke: (request, options) => {
    request.decisions.revoke(owner(request), options.getString('grant', true));
    return { content: 'Agent grant revoked.' };
  },
  rotate: (request, options) => rotate(request, options.getString('request', true), false)
};

async function evidence(request: InboxRequest): Promise<Response> {
  const { decisions, prefix, args } = request;
  const item = await decisions.inspect(owner(request), id(request));
  if (item.version !== version(request)) throw new Error('This question changed. Reopen it to review the current evidence.');
  const pages = evidencePages(item, required(request.interaction.guildId));
  const page = Number(args.selected); const key = prefix + 'evidence:' + id(request) + ':' + version(request) + ':';
  const text = pages[page];
  if (!text) throw new Error('This evidence page is unavailable.');
  const buttons = [button(prefix + 'question:' + id(request), 'Question')];
  buttons.push(...pageButtons(page, page + 1 < pages.length, (label, n) => button(key + n, label + ' evidence')));
  return { content: '**' + escapeMarkdown(item.title) + '**', embeds: [{ title: 'Evidence · ' + (page + 1) + '/' + pages.length, description: text }],
    components: [row(...buttons)] };
}

async function markRead(request: InboxRequest, interaction: ButtonInteraction) {
  const { prefix, args } = request;
  const pick = interaction.message.components.flatMap(part => {
    const data = part.toJSON();
    return data.type === ComponentType.ActionRow ? data.components : [];
  }).find(c => c.type === ComponentType.StringSelect && c.custom_id === prefix + 'open:' + args.param);
  if (pick?.type !== ComponentType.StringSelect) throw new Error('Reopen the page to mark its questions read.');
  await request.decisions.markRead(owner(request), pick.options.map(o => Number(o.value)));
  return list(request, parseLocation(args.param ?? ''));
}

async function neighbors(request: InboxRequest) {
  const { decisions, prefix, args } = request;
  const item = await decisions.inspect(owner(request), base36(args.param));
  return movePicker(decisions, { owner: owner(request), prefix, item, side: args.selected === 'a' ? 'after' : 'before', page: base36(args.cursor), expected: base36(args.ver) });
}

async function change(request: InboxRequest, action: 'dismissed' | 'done' | 'restore') {
  return show(request, await request.decisions.change(owner(request), { id: id(request), version: version(request), action }, request.interaction.id));
}

const buttons: Record<string, Handler<ButtonInteraction>> = {
  activate: request => rotate(request, request.args.param ?? '', true),
  last: request => place(request, null),
  delegate: async (request, interaction) => {
    const enabled = await request.decisions.confirmDelegation(owner(request), required(interaction.channelId), request.args.param ?? '');
    return { content: enabled ? 'Inbox delegation is enabled for this agent in this post. Only you can answer.' : 'Inbox delegation is off for this agent in this post.', components: [] };
  },
  evidence, read: markRead, neighbors,
  arrange: async request => movePicker(request.decisions, { owner: owner(request), prefix: request.prefix, item: await request.decisions.inspect(owner(request), id(request)), side: 'before', page: 0 }),
  question: async request => show(request, await request.decisions.open(owner(request), id(request))),
  retry: async request => show(request, await request.decisions.retryDelivery(owner(request), id(request))),
  dismissed: request => change(request, 'dismissed'),
  done: request => change(request, 'done'),
  restore: request => change(request, 'restore')
};

const selects: Record<string, Handler<string | undefined>> = {
  place: (request, choice) => place(request, base36(choice)),
  sort: (request, choice) => list(request, parseLocation(choice ?? '')),
  open: async (request, choice) => {
    const { decisions, args } = request;
    const location = args.param ? parseLocation(args.param) : decisions.saved(owner(request)).location;
    const item = await decisions.open(owner(request), Number(choice));
    decisions.remember(owner(request), location, item.id);
    return show(request, item, location);
  }
};

function answerSelection(modern: boolean, selected: string | undefined) {
  if (modern && !/^(-|[a-t]{1,20})$/.test(selected ?? '')) throw new Error('Invalid answer selection.');
  if (modern) return selected === '-' ? [] : Array.from(selected ?? '', c => c.charCodeAt(0) - 97);
  return selected === 'text' ? [] : [Number(selected)];
}

async function answer(request: InboxRequest, interaction: ModalSubmitInteraction): Promise<Response> {
  const { decisions, prefix, args } = request;
  const modern = args.action === 'ans';
  const selection = answerSelection(modern, args.selected);
  const question = modern ? base36(args.param) : id(request);
  const note = interaction.fields.getTextInputValue('note');
  let result;
  try { result = await decisions.answer(owner(request), question, { version: modern ? base36(args.ver) : version(request), selection, note }, interaction.id); }
  catch (error) {
    if (!(error instanceof StaleDecision)) throw error;
    const fresh = show(request, await decisions.preserveDraft(owner(request), question, note));
    return { ...fresh, content: 'This question changed. Review the current choices.\n' + fresh.content };
  }
  return {
    content: (result.destination === 'chat' ? 'Recorded in private agent chat at message ' : 'Recorded in task history at entry ') + result.entry + '.\n' + escapeMarkdown(compact(result.text, 700)),
    components: [row(button(prefix + 'resume', 'Inbox'))]
  };
}

function handle<T>(table: Record<string, Handler<T>>, request: InboxRequest, input: T) {
  const { action } = request.args;
  const handler = action !== undefined && Object.hasOwn(table, action) ? table[action] : undefined;
  if (!handler) throw unavailable();
  return handler(request, input);
}

function selectChoice(interaction: StringSelectMenuInteraction) {
  const [choice] = interaction.values;
  return choice;
}

// Older cards have an ID cursor in the original ascending list.
function legacyPage(request: InboxRequest) {
  const filter = filterNamed(request.args.param);
  if (!filter) throw new Error('This Inbox page is unavailable.');
  return list(request, { ...defaultInbox, filter, sort: 'latest', afterId: version(request) });
}

export async function inboxResponse(request: InboxRequest): Promise<Response> {
  const { interaction, args } = request;
  if (args.action === 'browse') return list(request, parseLocation(args.param ?? ''));
  if (args.action === 'page') return legacyPage(request);
  if (interaction.isChatInputCommand()) return handle(commands, request, interaction.options);
  if (args.action === 'resume') return list(request, request.decisions.saved(owner(request)).location);
  return componentResponse(request);
}

function componentResponse(request: InboxRequest) {
  const { interaction, args } = request;
  if (interaction.isButton()) return handle(buttons, request, interaction);
  if (interaction.isStringSelectMenu()) return handle(selects, request, selectChoice(interaction));
  if (interaction.isModalSubmit() && (args.action === 'ans' || args.action === 'submit')) return answer(request, interaction);
  throw unavailable();
}
