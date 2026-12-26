import { deferPanel, forumPanelLocation, panelError, type PanelInput } from './discord-board-interaction.js';
import { discordButton, indexedSelect, textModal } from './components.js';
import type { BoardService } from './board-service.js';
import type { BoardDirectMessages, DMPanel } from './board-direct-messages.js';
import { field, row, type Rows } from './discord-space-controls.js';
import { downloadBoardAttachment } from './inbound-media.js';
import { compact } from './render.js';
import type { Attachment, ButtonInteraction, ChatInputCommandInteraction } from 'discord.js';

const control = (label: string, action: string, key: string) =>
  discordButton('dx:dm:' + action + ':' + key, label);
const pick = (label: string, action: string, key: string, labels: string[]) =>
  indexedSelect('dx:dm:' + action + ':' + key, label, labels);
const showActor = (a: string) => (a.startsWith('discord:') ? '<@' + a.slice(8) + '>' : '`' + a + '`');
const unavailable = 'This Board conversation is unavailable.';

type PanelState = Omit<DMPanel, 'kind'>;
type Embeds = Array<{ description: string; footer?: { text: string } }>;
type Conversation = Awaited<ReturnType<BoardDirectMessages['view']>>;
interface DMContext {
  input: PanelInput; board: BoardService; d: BoardDirectMessages; fetchFile: typeof downloadBoardAttachment;
  channel: string; member: string; actor: string; forum: string; reader: { member: string };
  action: string | undefined; key: string | undefined; panel: DMPanel; state: { unsent: string };
  audience?: { id: string; version: string };
}

export async function interactDirectMessages(
  input: PanelInput,
  board: BoardService | undefined,
  fetchFile = downloadBoardAttachment
) {
  const state = { unsent: '' };
  try {
    if (input.isModalSubmit()) state.unsent = input.fields.getTextInputValue('body');
    await respond(dmContext(input, board, fetchFile, state));
  } catch (e) {
    await panelError(input, e, unavailable, {
      attachments: [], embeds: state.unsent ? [{ title: 'Your unsent text', description: state.unsent.slice(0, 1800) }] : []
    });
  }
}

function dmLocation(input: PanelInput, board: BoardService | undefined) {
  const d = board?.directMessages; const location = forumPanelLocation(input, board?.tasks.forum);
  if (!board || !d || !location || !input.guildId) throw new Error('Open direct messages in the Board forum or one of its posts.');
  return { board, d, location };
}

function dmContext(input: PanelInput, given: BoardService | undefined, fetchFile: typeof downloadBoardAttachment, state: DMContext['state']): DMContext {
  const { board, d, location } = dmLocation(input, given);
  const [action, key] = input.isChatInputCommand() ? ['list', ''] : input.customId.slice('dx:dm:'.length).split(':');
  const panel: DMPanel = input.isChatInputCommand() ? { kind: 'dm' }
    : board.browser.load(location.actor, location.channel, key ?? '', 'Reopen Board direct messages.', 'dm');
  return { input, board, d, fetchFile, ...location, reader: { member: location.member }, action, key, panel, state };
}

async function allowed({ board, member, forum, channel }: DMContext) {
  if (!(await board.postAccess(member, forum, 'read')) || (channel !== forum && !(await board.postAccess(member, channel, 'read'))))
    {throw new Error(unavailable);}
}
const save = (ctx: DMContext, v: PanelState) => ctx.board.browser.save(ctx.actor, ctx.channel, { kind: 'dm', ...v });
const button = (ctx: DMContext, label: string, act: string, p: PanelState) => control(label, act, save(ctx, p));
async function reply(ctx: DMContext, content: string, components: Rows, embeds: Embeds = []) {
  await allowed(ctx);
  if (ctx.audience) await ctx.d.verify(ctx.reader, ctx.audience.id, ctx.audience.version);
  await ctx.input.editReply({ content, components, embeds, attachments: [], allowedMentions: { parse: [] } });
}

async function respond(ctx: DMContext) {
  const { input, panel, action } = ctx;
  if (action === 'write' && input.isButton() && panel.id) { await showWriter(ctx, input, panel.id); return; }
  await deferPanel(input);
  await allowed(ctx);
  await deferred(ctx);
}

async function showWriter(ctx: DMContext, input: ButtonInteraction, id: string) {
  await allowed(ctx);
  const current = await ctx.d.view(ctx.reader, id);
  if (!current.participant || current.version !== ctx.panel.version || !(await ctx.board.postAccess(ctx.member, ctx.forum, 'write')))
    {throw new Error('Reopen the conversation to check its current audience.');}
  await input.showModal(
    textModal('dx:dm:send:' + ctx.key, 'Write a Board message',
      field('body', 'Message', 1800, { long: true }),
      field('reply', 'Reply to message number (optional)', 15, { required: false }))
  );
}

function selectedChoice({ input, panel }: DMContext) {
  if (!input.isStringSelectMenu()) return undefined;
  const selected = panel.choices?.[Number(input.values[0])];
  if (!selected) throw new Error('Select an entry from the displayed page.');
  return selected;
}

// Interactions replayed without a gateway payload can lack the attachment accessor.
function attachmentOption(options: { getAttachment?: ChatInputCommandInteraction['options']['getAttachment'] }) {
  return options.getAttachment?.('file') ?? undefined;
}

function dmRequest({ input, panel, action }: DMContext, selected: string | undefined) {
  if (!input.isChatInputCommand()) return { manage: panel.agent, target: action === 'pick-contact' ? selected : undefined, file: undefined };
  const { options } = input;
  return { manage: options.getString('agent-access'), target: options.getString('with'), file: attachmentOption(options) };
}

async function deferred(ctx: DMContext) {
  const selected = selectedChoice(ctx);
  const { manage, target, file } = dmRequest(ctx, selected);
  if (file && !target) throw new Error('Choose the recipient in the with option to preview this file.');
  if (manage && target) throw new Error('Choose either a recipient or agent settings.');
  if (manage) { await managePermission(ctx, manage); return; }
  const id = target ? await openTarget(ctx, target, file) : ctx.action === 'pick-pair' ? selected : ctx.panel.id;
  if (id === null) return;
  if (id) await conversation(ctx, id, file);
  else await conversations(ctx);
}

async function managePermission(ctx: DMContext, manage: string) {
  const { action, panel, input } = ctx;
  const change = action === 'enable' || action === 'disable';
  const status = await ctx.d.permission(ctx.member, manage,
    change ? { expected: required(panel.consent), enabled: action === 'enable', request: input.id } : undefined);
  await reply(ctx,
    '**Agent peer messaging** · `' + manage + '`\n' + (status.enabled ? 'Enabled' : 'Off') +
      '\nWhen enabled, this agent can message Board members and other enabled agents. Its owner, current Board operators and their designated read-only observers can read those conversations. Turning access back on restores their history.',
    [row(
      button(ctx, status.enabled ? 'Turn off peer messaging' : 'Enable peer messaging', status.enabled ? 'disable' : 'enable',
        { agent: manage, consent: status.version }),
      button(ctx, 'My conversations', 'list', {})
    )]);
}

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('Reopen Board direct messages.');
  return value;
}

/** Resolves the conversation to show, or null after pointing the member at an existing agent chat. */
async function openTarget(ctx: DMContext, target: string, file: Attachment | undefined) {
  const opened = await ctx.d.open(ctx.reader, /^\d{15,20}$/.test(target) ? 'discord:' + target : target);
  if (opened.kind !== 'owner-chat') return opened.id;
  if (file) throw new Error('This pair uses your existing agent chat. Direct-message uploads apply to peer conversations.');
  await reply(ctx, 'Your existing agent conversation contains this pair’s history and access settings.', [
    row(discordButton('dx:chat:open:' + opened.agent, 'Open agent chat'))
  ]);
  return null;
}

async function sendFileMessage(ctx: DMContext, id: string, position: number) {
  const f = await ctx.d.download(ctx.reader, id, position);
  await allowed(ctx);
  await ctx.d.verify(ctx.reader, id, required(ctx.panel.version));
  await ctx.input.editReply({
    content: '**Board DM attachment** · #' + position,
    files: [{ name: f.name, attachment: f.bytes }],
    attachments: [],
    embeds: [],
    components: [row(button(ctx, 'Conversation', 'view', { id }))],
    allowedMentions: { parse: [] }
  });
}

const trimmed = (value: string | undefined) => value?.trim();

async function applyAction(ctx: DMContext, id: string) {
  const { action, panel, input, d, reader } = ctx;
  if (action === 'send' && input.isModalSubmit()) {
    // A modal from an older client can omit the optional reply field.
    const pos = trimmed(input.fields.getTextInputValue('reply'));
    await d.send(reader, { id, version: required(panel.version) }, { request: input.id, body: ctx.state.unsent, replyTo: pos ? Number(pos) : undefined });
    ctx.state.unsent = '';
  } else if (action === 'seen') await d.mark(reader, id, required(panel.version), required(panel.head));
}

async function conversation(ctx: DMContext, id: string, file: Attachment | undefined) {
  const { action, panel } = ctx;
  if (action === 'share-file' && panel.upload) {
    await ctx.d.sharePreview(ctx.member, { id, version: required(panel.version) }, { token: required(ctx.key), upload: panel.upload }, ctx.fetchFile);
  }
  if (action === 'file' && panel.file) { await sendFileMessage(ctx, id, panel.file); return; }
  await applyAction(ctx, id);
  const v = await ctx.d.view(ctx.reader, id, { before: action === 'older' ? panel.older : undefined });
  const audience = { id, version: v.version };
  ctx.audience = audience;
  const token = save(ctx, { ...audience, head: v.head, older: v.older ?? undefined });
  const rows = [row(...await conversationNav(ctx, v, token))];
  const downloads = v.items.filter(m => m.file).map(m =>
    button(ctx, compact('File #' + m.position + ' · ' + m.file, 80), 'file', { ...audience, file: m.position }));
  if (downloads.length) rows.push(row(...downloads));
  if (file) rows.push(row(shareButton(ctx, file)));
  await conversationReply(ctx, v, token, rows);
}

async function conversationNav(ctx: DMContext, v: Conversation, token: string) {
  const nav = [button(ctx, 'Conversations', 'list', {}), control('Latest', 'view', token)];
  if (v.older) nav.push(control('Older messages', 'older', token));
  if (v.participant && v.unread && v.head) nav.push(control('Mark through this page', 'seen', token));
  if (v.participant && (await ctx.board.postAccess(ctx.member, ctx.forum, 'write'))) nav.push(control('Write', 'write', token));
  return nav;
}

function shareButton(ctx: DMContext, file: Attachment) {
  if (!ctx.d.fileLimit || file.size > ctx.d.fileLimit)
    {throw new Error('File sharing is disabled or this file exceeds the configured size limit.');}
  const { name, url, contentType, size } = file;
  return button(ctx, compact('Share ' + name, 80), 'share-file', { ...ctx.audience, upload: { name, url, contentType, size } });
}

async function conversationReply(ctx: DMContext, v: Conversation, token: string, rows: Rows) {
  const observers = v.readers.filter(person => !v.writers.includes(person));
  const heading = '**Board DM** · ' + v.writers.map(showActor).join(' and ') +
    '\nThe two participants can write. Agent owners, current Board operators and their designated read-only observers can also read the history.';
  const summary = heading + (observers.length ? '\nAdditional readers · ' + observers.map(showActor).join(', ') : '') +
    (v.participant ? '\n' + v.unread + ' unread' : '\nRead-only observer');
  const embeds = v.items.map(m => ({
    description: m.body || m.file || '(empty)',
    footer: { text: m.author + ' · #' + m.position + (m.replyTo ? ' · Reply to #' + m.replyTo : '') }
  }));
  // Discord caps message content at 2000 characters. A long reader list moves to its own paged view.
  if (summary.length <= 1900) { await reply(ctx, summary, rows, embeds); return; }
  if (ctx.action === 'audience') { await readers(ctx, v, token); return; }
  rows.push(row(button(ctx, 'View all readers', 'audience', { id: ctx.audience?.id, head: 0 })));
  await reply(ctx, heading, rows, embeds);
}

async function readers(ctx: DMContext, v: Conversation, token: string) {
  const start = ctx.panel.head ?? 0; const next = start + 12;
  const buttons = [control('Conversation', 'view', token)];
  if (next < v.readers.length) buttons.push(button(ctx, 'More readers', 'audience', { id: ctx.audience?.id, head: next }));
  await reply(ctx, '**Readers**\n' + v.readers.slice(start, next).map(showActor).join('\n'), [row(...buttons)]);
}

async function contacts(ctx: DMContext, after: string | undefined) {
  const list = await ctx.d.contacts(ctx.reader, after);
  const token = save(ctx, { choices: list.items, after: list.next ?? undefined });
  const rows: Rows = [];
  if (list.items.length) rows.push(pick('Choose a recipient', 'pick-contact', token, list.labels));
  const buttons = [button(ctx, 'My conversations', 'list', {})];
  if (list.next) buttons.push(control('More recipients', 'more-contacts', token));
  rows.push(row(...buttons));
  await reply(ctx, '**Start a Board DM** · Choose a participant to review the audience.', rows);
}

const pairLabel = (ctx: DMContext, v: { writers: string[]; unread: number }) =>
  v.writers.filter(a => a !== ctx.actor).join(' and ') + (v.unread ? ' · ' + v.unread + ' unread' : '');

async function conversations(ctx: DMContext) {
  const { action, panel } = ctx;
  const after = action === 'more' || action === 'more-contacts' ? panel.after : undefined;
  if (action === 'contacts' || action === 'more-contacts') { await contacts(ctx, after); return; }
  await pairs(ctx, action === 'observed' || (action === 'more' && panel.observed === true), after);
}

async function pairs(ctx: DMContext, observed: boolean, after: string | undefined) {
  const list = await ctx.d.list(ctx.reader, observed, after);
  const token = save(ctx, { choices: list.items.map(v => v.id), after: list.next ?? undefined, observed });
  const rows: Rows = [];
  if (list.items.length) rows.push(pick('Open conversation', 'pick-pair', token, list.items.map(v => pairLabel(ctx, v))));
  const buttons = [
    button(ctx, 'Start conversation', 'contacts', {}),
    button(ctx, observed ? 'My conversations' : 'Observed conversations', observed ? 'list' : 'observed', {})
  ];
  if (list.next) buttons.push(control('More conversations', 'more', token));
  rows.push(row(...buttons));
  await reply(ctx, observed ? '**Conversations I can observe**' : '**My Board DMs**', rows);
}
