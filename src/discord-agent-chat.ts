import { threadIn, deferPanel, panelError, type PanelInput } from './discord-board-interaction.js';
import { selectRow, textModal, actionRow, discordButton, textInput, type ControlRows } from './components.js';
import { TextInputStyle, escapeMarkdown, type ButtonInteraction } from 'discord.js';
import { maxChatLength, type ChatPanel } from './board-chats.js';
import type { BoardService } from './board-service.js';

const button = (label: string, custom: string) => discordButton('dx:chat:' + custom, label);
const chatForms = new Map([
  ['draft', { label: 'Private draft · clear to discard', title: 'Draft for ', submit: 'save', required: false }],
  ['write', { label: 'Message', title: 'Message ', submit: 'send', required: true }]
]);
type ChatForm = NonNullable<ReturnType<typeof chatForms.get>>;
type Page = Awaited<ReturnType<BoardService['chats']['memberPage']>>;
interface ChatContext {
  input: PanelInput; board: BoardService; owner: string; channel: string; forum: string; actor: string;
  inTaskPost: boolean; action: string; key: string;
}
interface Position { before?: number | undefined; generation?: number | undefined }
const base = { allowedMentions: { parse: [] }, embeds: [] };
const latest = Number.MAX_SAFE_INTEGER;

// Modals replayed without the field payload report no body.
const submitted = (value: string | undefined) => (value ?? '').slice(0, maxChatLength);

export async function interactAgentChat(input: PanelInput, board: BoardService | undefined) {
  let ownInput = '';
  try {
    if (input.isModalSubmit() && /^dx:chat:(send|save):/.test(input.customId))
      {ownInput = submitted(input.fields.getTextInputValue('body'));}
    await respond(chatContext(input, board));
  } catch (e) {
    await panelError(input, e, 'Agent chat is unavailable.', {
      embeds: ownInput ? [{ title: 'Your unsent text', description: ownInput }] : []
    });
  }
}

function chatPlace(input: PanelInput, board: BoardService | undefined) {
  const channel = input.channelId;
  const forum = board?.tasks.forum;
  if (!board || !channel || !forum || !input.guildId) throw new Error('This Board conversation is unavailable here.');
  return { board, channel, forum };
}

function chatContext(input: PanelInput, given: BoardService | undefined): ChatContext {
  const owner = input.user.id;
  const { board, channel, forum } = chatPlace(input, given);
  const custom = input.isChatInputCommand() ? '' : input.customId.slice('dx:chat:'.length);
  const inTaskPost = Boolean(threadIn(input.channel, forum));
  if (input.isChatInputCommand() && channel !== forum && !inTaskPost)
    {throw new Error('Use this command in the Board forum, or open Chat with agent from your private Inbox.');}
  const [action = '', key = ''] = custom.split(':');
  return { input, board, owner, channel, forum, actor: 'discord:' + owner, inTaskPost, action, key };
}

// An Inbox can open anywhere in the configured guild. The chat itself belongs to the Board forum.
async function checkLocation({ board, owner, channel, inTaskPost }: ChatContext) {
  if (inTaskPost && !(await board.postAccess(owner, channel, 'read'))) throw new Error('This Board conversation is unavailable here.');
}
const load = ({ board, actor, channel, key }: ChatContext) =>
  board.browser.load(actor, channel, key, 'Open the conversation again.', 'chat');
const inForum = ({ board, channel, forum, inTaskPost }: ChatContext) => Boolean(board.directMessages) && (channel === forum || inTaskPost);

async function respond(ctx: ChatContext) {
  const { input, action } = ctx;
  const form = chatForms.get(action);
  if (form && input.isButton()) { await showForm(ctx, input, form); return; }
  await deferPanel(input, action === 'open' || action === 'activity');
  await checkLocation(ctx);
  const { agent, ...position } = await chosenAgent(ctx);
  if (agent) await conversation(ctx, agent, position);
  else await agentList(ctx);
}

async function showForm(ctx: ChatContext, input: ButtonInteraction, form: ChatForm) {
  const panel = load(ctx);
  const field = textInput('body', form.label, maxChatLength, TextInputStyle.Paragraph).setRequired(form.required);
  await checkLocation(ctx);
  const saved = await ctx.board.chats.draft(ctx.owner, panel.agent, { generation: panel.generation, expected: panel.draftVersion });
  if (saved.body) field.setValue(saved.body);
  const title = (form.title + panel.name).slice(0, 34) + ' · ' + panel.agent.slice(0, 6);
  await input.showModal(textModal('dx:chat:' + form.submit + ':' + ctx.key, title, field));
}

async function chosenAgent(ctx: ChatContext): Promise<Position & { agent: string | null | undefined }> {
  const { input, action, key } = ctx;
  if (input.isChatInputCommand()) return { agent: input.options.getString('agent') };
  if (action === 'choose' && input.isStringSelectMenu()) return { agent: input.values[0] };
  if (action === 'open' && input.isButton()) return { agent: key };
  if (['', 'list', 'unread', 'activity'].includes(action)) return { agent: null };
  const panel = load(ctx);
  return { agent: panel.agent, ...await panelAction(ctx, panel) };
}

async function submitForm(ctx: ChatContext, panel: ChatPanel): Promise<Position> {
  const { input, action, board, owner } = ctx;
  if (!input.isModalSubmit()) throw new Error('Open the conversation again.');
  const body = input.fields.getTextInputValue('body');
  if (action === 'save') {
    await board.chats.draft(owner, panel.agent, { generation: panel.generation, expected: panel.draftVersion, body });
    return {};
  }
  await board.chats.send({ member: owner }, panel.agent, { generation: panel.generation, request: input.id, body, draftVersion: panel.draftVersion });
  return { before: latest };
}

async function panelAction(ctx: ChatContext, panel: ChatPanel): Promise<Position> {
  const { action, board, owner, input } = ctx;
  if (action === 'older' && panel.older !== null) return { before: panel.older, generation: panel.generation };
  if (action === 'latest') return { before: latest, generation: panel.generation };
  if (action === 'read') await board.chats.mark({ member: owner }, panel.agent, panel.generation, panel.shown);
  else if (action === 'enable' || action === 'disable')
    {await board.chats.toggle(owner, panel.agent, { expected: panel.generation, enabled: action === 'enable', request: input.id });}
  else if (action === 'save' || action === 'send') return submitForm(ctx, panel);
  else if (action !== 'refresh') throw new Error('Open the conversation again.');
  return {};
}

function chatSummary(a: { unread: number; enabled: number | boolean }) {
  if (a.unread) return a.unread + ' unread';
  return a.enabled ? 'Chat enabled' : 'Chat off';
}

async function agentList(ctx: ChatContext) {
  const { action, key, board, owner, input } = ctx;
  const after = action === 'activity' ? 0 : Number(key);
  const unreadOnly = action === 'unread' || (action === 'activity' && key === 'unread');
  const list = await board.chats.list(owner, after, unreadOnly);
  const components: ControlRows = [];
  if (list.items.length)
    {components.push(selectRow('dx:chat:choose', 'Choose your agent', list.items.map(a => ({
      label: a.name,
      description: a.agent + ' · ' + chatSummary(a),
      value: a.agent
    }))));}
  components.push(listNav(ctx, { after, unreadOnly, next: list.next }));
  const heading = unreadOnly ? '**Unread agent chats**' : '**My agent chats**';
  const empty = unreadOnly ? 'No unread agent chats.' : 'No enrolled agents on this page.';
  await input.editReply({ ...base, content: list.items.length ? heading : empty, components });
}

function listNav(ctx: ChatContext, { after, unreadOnly, next }: { after: number; unreadOnly: boolean; next: number | null }) {
  const firstLabel = after ? 'First page' : 'Refresh';
  const nav = actionRow(button(unreadOnly ? 'All agents' : firstLabel, 'list:0'));
  if (next !== null) nav.addComponents(button('More agents', (unreadOnly ? 'unread:' : 'list:') + next));
  if (inForum(ctx)) nav.addComponents(discordButton('dx:dm:list:' + ctx.board.browser.save(ctx.actor, ctx.channel, { kind: 'dm' }), 'Board DMs'));
  return nav;
}

function conversationRows(ctx: ChatContext, page: Page, { agent, token, shown }: { agent: string; token: string; shown: number[] }) {
  const nav = actionRow(
    button('My agents', 'list:0'),
    button('Refresh', 'refresh:' + token)
  );
  if (page.before !== null) nav.addComponents(button('Latest messages', 'latest:' + token));
  if (page.more) nav.addComponents(button('Older messages', 'older:' + token));
  if (shown.length) nav.addComponents(button('Mark page read', 'read:' + token));
  const actions = page.enabled
    ? actionRow(button('Write a message', 'write:' + token), button('Turn off agent access', 'disable:' + token))
    : actionRow(button(page.generation ? 'Restore agent access' : 'Enable chat', 'enable:' + token));
  actions.addComponents(button(page.hasDraft ? 'Edit saved draft' : 'Save a draft', 'draft:' + token));
  if (inForum(ctx)) {
    actions.addComponents(discordButton(
      'dx:dm:settings:' + ctx.board.browser.save(ctx.actor, ctx.channel, { kind: 'dm', agent }),
      'Peer messaging settings'
    ));
  }
  return [nav, actions];
}

function accessPolicy(page: Page) {
  if (page.enabled) return 'Readers on this Board are you and this agent.';
  return page.generation ? 'Agent access is off. Restoring access shares this conversation’s history with this agent.'
    : 'Enable this conversation to exchange private messages with this agent.';
}

async function conversation(ctx: ChatContext, agent: string, { before, generation }: Position) {
  const { board, owner, actor, channel, input } = ctx;
  const page = await board.chats.memberPage(owner, agent, before, generation);
  const shown = page.items.filter(item => item.author !== actor && !item.seen).map(item => item.position);
  const token = board.browser.save(actor, channel, {
    kind: 'chat',
    agent,
    name: page.name,
    generation: page.generation,
    draftVersion: page.draftVersion,
    older: page.more ? page.next : null,
    shown
  });
  await input.editReply({
    ...base,
    content: [`**Chat with ${escapeMarkdown(page.name)}** · ${page.unread} unread`, 'Agent `' + agent + '`', accessPolicy(page),
      '-# Stored on the Diswarm host. Chat messages stay out of the task post.'].join('\n'),
    embeds: page.items.map(({ author, body, position, replyTo }) => ({
      author: { name: author === actor ? 'You' : page.name }, description: body,
      footer: { text: 'Message ' + position + (replyTo ? ' · Reply to ' + replyTo : '') + (shown.includes(position) ? ' · Unread' : '') }
    })),
    components: conversationRows(ctx, page, { agent, token, shown })
  });
}
