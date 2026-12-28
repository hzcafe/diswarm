import { profileActor } from './board-profiles.js';
import { checked } from './validation.js';
import { submittedProfile } from './discord-display-profile.js';
import { showProfile } from './discord-profiles.js';
import { recipientActions, recipientPanel } from './discord-mention-picker.js';
import { button, buttonsFor, row, selectRows, choiceMenu, panelValue, channelButton } from './discord-space-controls.js';
import { StaleChannelLayout } from './board-channel-groups.js';
import { personalChannelPanel } from './discord-channel-groups.js';
import { analyticsPanel, analyticsView } from './discord-analytics.js';
import { type ButtonBuilder, escapeMarkdown } from 'discord.js';
import type { BoardSpaces } from './board-spaces.js';
import { spaceSettings } from './discord-space-settings.js';
import { compact, countLabel } from './render.js';
import { mentionChoice, postActions, referenceLabel, unreadActions } from './discord-spaces-tables.js';
import { boardContext, navContext, type BoardContext, type NavContext, type SpaceContext } from './discord-spaces-context.js';
import { showChannel } from './discord-spaces-channel.js';

type UnreadView = Awaited<ReturnType<BoardSpaces['unread']>>;
type UnreadPage = { view: UnreadView; token: string; title: string; mark: (scope: string, ...buttons: ButtonBuilder[]) => ReturnType<typeof row> };

async function boardList(ctx: SpaceContext) {
  if (ctx.path) throw new Error('Supply the Board name with a channel path.');
  const { spaces, reader, after, save } = ctx;
  const list = await spaces.list(reader, after);
  const choices = list.items.map((b) => b.name);
  const token = save({ choices, after, next: list.next ?? undefined });
  const rows = selectRows('Choose a Board', 'pick-board', token, choices);
  rows.push(row(...buttonsFor(token, ['Refresh', 'open'], ['More Boards', 'next', !!list.next],
    ['First page', 'boards', !!after], ['Create Board', 'create', ctx.isOperator()])));
  const unavailable = list.unavailableOwned.length
    ? '\nCheck the storage for ' + list.unavailableOwned.map((s) => escapeMarkdown(s)).join(', ') + '.'
    : '';
  await ctx.reply((choices.length ? '**Named Boards**' : 'No accessible named Boards on this page.') + unavailable, rows);
}

function threadStatus(subscription: UnreadView['subscription']) {
  if (subscription?.following) return 'Following';
  return subscription?.mode === 'mute' ? 'Muted' : 'Not following';
}

async function unreadThread(b: BoardContext, { view, token, title, mark }: UnreadPage) {
  const following = view.subscription?.following;
  const follow = buttonsFor(token, ['Mute thread', 'mute-thread', !!following],
    ['Follow thread', 'follow-thread', !!view.subscription && !following]);
  const back = [button('Open message', 'message-page', token), button('Channel unread', 'unread', b.save({ ...b.base, path: b.path }))];
  const first = view.items[0];
  if (first) back.push(button('Open first unread reply', 'message-page', b.save({ ...b.base, path: b.path, message: first.first })));
  await b.reply(title + `Thread #${view.root}\n${countLabel(view.forMe, 'reply', 'replies')} for me · ${threadStatus(view.subscription)}`, [mark('thread', ...follow), row(...back)]);
}

async function unreadChannels(b: BoardContext, { view, token, title, mark }: UnreadPage) {
  const path = b.path;
  const rows = path
    ? selectRows('Open an unread thread', 'read-thread', token, view.items.map(v => `Thread #${v.key} · ${v.forMe} for me`))
    : selectRows('Open a channel with unread messages', 'read-channel', token, view.items.map(v => `${v.key} · ${v.unread} new · ${v.forMe} for me`));
  rows.push(mark(path ? 'channel' : 'all'), path
    ? row(channelButton(token), button('Board unread', 'unread', b.save(b.base))) : row(button('Channels', 'channels', token)));
  await b.reply(title + `Unread\n${countLabel(view.unread, 'new post')} · ${view.forMe} for me · ${countLabel(view.threads, 'thread')}`, rows);
}

async function unreadView(b: BoardContext) {
  const { spaces, reader, name, path, panel, action } = b;
  const message = panel.message;
  if (action === 'mark-read') {
    await spaces.markRead(reader, name, panelValue(panel.readReceipt, 'Reopen the unread view.'));
  }
  if (['follow-thread', 'mute-thread'].includes(action) && path && message)
    {await spaces.followThread({ reader, name, path, message, follow: action === 'follow-thread' });}
  const view = await spaces.unread({ reader, name, path, message, after: b.cursorFor('more-unread') });
  const token = b.save({ ...b.base, path, message, choices: view.items.map(v => v.key), next: view.next ?? undefined, readReceipt: view.receipt });
  const pages = buttonsFor(token, ['More', 'more-unread', !!view.next], ['First page', 'unread', action === 'more-unread']);
  const mark = (scope: string, ...buttons: ButtonBuilder[]) => row(button('Mark ' + scope + ' read', 'mark-read', token), ...buttons, ...pages);
  const title = b.heading + (path ? ' · ' + escapeMarkdown(compact(path, 220)) : '') + ' · ';
  const page = { view, token, title, mark };
  return message ? unreadThread(b, page) : unreadChannels(b, page);
}

async function mentionsView(b: BoardContext) {
  const { path } = b;
  const notices = await b.spaces.mentions({ reader: b.reader, name: b.name, path, cursor: b.cursorFor('older-mentions') });
  const items = notices.items.map(m => {
    const status = m.seen ? 'Read' : 'New';
    const label = status + ' · ' + m.path + ' #' + m.message + ' · ' + m.excerpt;
    const reason = m.reason === 'direct' ? 'Direct' : '@' + m.reason;
    const line = [status, escapeMarkdown(compact(m.path, 36)) + ' #' + m.message, reason,
      escapeMarkdown(compact(m.excerpt.replace(/\s+/g, ' '), 48))].join(' · ');
    return { id: JSON.stringify([m.path, m.message, m.version]), label, line };
  });
  const { token, rows } = choiceMenu('Open a mention', 'pick-mention', items, { state: { ...b.base, path }, save: b.save, next: notices.next });
  const back = path ? button('Channel', 'latest', token) : button('Channels', 'channels', token);
  rows.push(row(button('Refresh', 'my-mentions', token), back, ...buttonsFor(token, ['Older mentions', 'older-mentions', !!notices.next])));
  const title = b.heading + ' · My mentions' + (path ? ' · ' + escapeMarkdown(compact(path, 120)) : '');
  await b.reply(compact(title + '\n' + (items.map(i => i.line).join('\n') || 'No mentions to show.'), 1950), rows);
}

async function openPickedMention(b: BoardContext) {
  if (b.action !== 'pick-mention' || !b.item) return;
  const [target, id, version] = checked(mentionChoice, JSON.parse(b.item), 'Reopen My mentions.');
  await b.spaces.openMention({ reader: b.reader, name: b.name, path: target, id, version });
  b.path = target;
  b.panel.message = id;
  b.action = 'message-page';
}

type SourceState = BoardContext['base'] & { path: string; message: string; page?: number; filePage?: number };

async function referencesView(b: BoardContext, state: SourceState) {
  const refs = await b.spaces.references({ reader: b.reader, name: b.name, path: state.path, id: state.message, after: b.cursorFor('next-references') });
  const { token, rows } = choiceMenu('Open a linked destination', 'pick-reference',
    refs.items.map(r => ({ id: r.key, label: referenceLabel(r) })), { state, save: b.save, next: refs.next });
  rows.push(row(...buttonsFor(b.save(state), ['Source message', 'message-page'], ['First links', 'references', b.action === 'next-references']),
    ...buttonsFor(token, ['More links', 'next-references', !!refs.next])));
  await b.show(refs.items.length ? 'Links in message ' + state.message : 'No available links in this message.', rows);
}

async function openReference(b: BoardContext, state: SourceState) {
  const link = panelValue(b.action === 'pick-reference' ? b.item : b.panel.reference, 'Reopen the source message.');
  const target = await b.spaces.openReference({ reader: b.reader, name: b.name, path: state.path, id: state.message, key: link });
  b.opened = { ...target, back: b.save(state) };
  b.path = target.path;
  b.after = '';
  b.panel.page = b.panel.filePage = 0;
  if (target.kind === 'message') {
    b.panel.message = target.message.id;
    b.action = 'message-page';
  } else b.action = 'latest';
}

/** Shows the links of a message, or follows one; true once a reply is sent. */
async function referenceStage(b: BoardContext): Promise<boolean> {
  const { path, panel } = b;
  if (!path || !panel.message) return false;
  const state = { ...b.base, path, message: panel.message, page: panel.page, filePage: panel.filePage };
  if (b.action === 'references' || b.action === 'next-references') {
    await referencesView(b, state);
    return true;
  }
  if (b.action === 'open-reference' || b.action === 'pick-reference') await openReference(b, state);
  return false;
}

type Stage = (n: NavContext) => Promise<boolean>;

const settingsStage: Stage = async n => {
  const settings = spaceSettings.get(n.action);
  if (!settings) return false;
  await settings({
    spaces: n.spaces, board: { reader: n.reader, name: n.name }, manager: n.manager, panel: n.panel, item: n.item, value: n.value, key: n.key, nav: n.nav,
    save: state => n.save({ ...n.base, ...state }), jsonFile: n.jsonFile, show: n.show
  });
  return true;
};

const memberProfileStage: Stage = async n => {
  if (n.action !== 'member-profile' || !n.path || !n.item || !profileActor(n.item)) return false;
  await showProfile(n.input, n.board, { kind: 'participantProfile', target: n.item, board: n.name, identity: n.info.id, path: n.path, back: 'dx:space:members:' + n.nav });
  return true;
};

const personalNavStage: Stage = async n => {
  if (!n.action.startsWith('nav-') && !n.action.startsWith('submit-nav-')) return false;
  try {
    const view = await personalChannelPanel({
      spaces: n.spaces, member: n.owner, board: n.name, heading: n.heading, action: n.action, panel: n.panel, item: n.item, request: n.input.id,
      name: n.value('name'), save: data => n.save({ ...n.base, ...data })
    });
    await n.reply(view.content, view.rows);
  } catch (error) {
    if (!(error instanceof StaleChannelLayout)) throw error;
    await n.reply(error.message, [row(button('My channels', 'nav-home', n.nav))]);
  }
  return true;
};

const analyticsStage: Stage = async n => {
  if (!n.action.startsWith('analytics-')) return false;
  const { path, name, nav } = n;
  const view = analyticsView(n.action);
  const report = await n.spaces.analytics({ member: n.owner, name, path: path || undefined, from: view.from, to: view.to });
  const scope = (path ? 'Named channel ' + escapeMarkdown(path) : 'Readable channels on ' + escapeMarkdown(name)) +
    (report.coverage.archivedMessagesWithoutMentionRecords ? ' · Imported messages lack recorded mentions.' : '') +
    (report.coverage.uploadsUsingPublicationTime ? ' · Some upload times use the first visible publication.' : '');
  const { content, components } = analyticsPanel(view, report, {
    scope, button: (id, label) => button(label, id, nav), back: button('Back', path ? 'latest' : 'channels', nav)
  });
  await n.reply(content, components);
  return true;
};

const submitChannelStage: Stage = async n => {
  if (n.action !== 'submit-channel') return false;
  const audience = n.value('audience').trim().toLowerCase();
  if (!['inherited', 'private'].includes(audience))
    {throw new Error('Enter inherited or private for the channel audience.');}
  n.path = (await n.spaces.channel({ reader: n.reader, name: n.name, path: n.value('path').trim(), privateChannel: audience === 'private', request: n.input.id })).channel;
  n.after = '';
  return false;
};

const recipientStage: Stage = async n => {
  const pick = recipientActions.get(n.recipient ? 'pick-recipient' : n.action);
  const path = n.path;
  if (!pick || !path) return false;
  const request = pick(n.panel, n.recipient ?? n.item, n.value);
  const view = await recipientPanel(n.spaces, { reader: n.reader, name: n.name, path }, request, state => n.save({ board: n.name, identity: n.info.id, path, ...state }));
  await n.reply(view.content, view.rows);
  return true;
};

const postStage: Stage = async n => {
  const { input, panel, path } = n;
  const command = path ? postActions.get(n.action)?.command(path, panel, n.value, input) : undefined;
  if (!command) return false;
  const profile = input.isModalSubmit() ? submittedProfile(input, panel.profileNames) : undefined;
  const sent = await n.spaces.postCommand({ reader: n.contextReader, name: n.name, request: input.id, command, as: profile });
  if (command[0] !== 'post') {
    panel.message = sent.id;
    n.action = 'message-page';
    return false;
  }
  if (sent.unresolved?.length) {
    const names = compact(sent.unresolved.map(name => escapeMarkdown(name)).join(', '), 200);
    n.mentionFeedback = '\nNo recipient resolved for ' + names + '. Use **Mention someone** to choose an account.';
  }
  n.after = '';
  return false;
};

const boardStages: Stage[] = [settingsStage, memberProfileStage, personalNavStage, analyticsStage, submitChannelStage, recipientStage, postStage];

async function channelList(n: NavContext) {
  const { after, prefix, info } = n;
  const list = await n.spaces.channels(n.reader, n.name, prefix, after);
  const { token, rows } = choiceMenu('Choose a channel', 'pick-channel',
    list.items.map(id => ({ id, label: list.archived.includes(id) ? 'Archived · ' + id : id })),
    { state: { ...n.base, after }, save: n.save, next: list.next });
  const navs = buttonsFor(token, ['Boards', 'boards'], ['Filter', 'filter'], ['Schemas', 'schemas'],
    ['More channels', 'next', !!list.next], ['First page', 'channels', !!after]);
  const controls = buttonsFor(token, ['My channels', 'nav-home'], ['My mentions', 'my-mentions'],
    ['Create channel', 'channel', Object.values(info.can).some(c => c.includes('post'))],
    ['Board analytics', 'analytics-7-summary', n.isOperator()], ['Manage grants', 'grants', n.manager]);
  rows.push(row(...navs), row(...controls), row(button('Unread', 'unread', token)));
  const title = 'Channels' + (prefix ? ' matching `' + prefix + '`' : '');
  await n.show(title + (list.items.length ? '' : '\nNo readable channels on this page.'), rows);
}

async function createBoard(ctx: SpaceContext) {
  if (ctx.action !== 'submit-create') return;
  ctx.name = (await ctx.spaces.create(ctx.reader, ctx.value('name'))).name;
  ctx.path = undefined;
}

function readRecipient(ctx: SpaceContext) {
  const { input } = ctx;
  ctx.recipient = input.isChatInputCommand() ? input.options.getString('recipient') : undefined;
  if (ctx.recipient && (!ctx.name || !ctx.path)) throw new Error('Choose the Board and channel for this recipient.');
}

export async function showSpace(ctx: SpaceContext) {
  const { spaces, reader } = ctx;
  await createBoard(ctx);
  readRecipient(ctx);
  if (!ctx.name) return boardList(ctx);
  const b = boardContext(ctx, ctx.name, await spaces.info(reader, ctx.name));
  if (unreadActions.has(b.action)) return unreadView(b);
  if (['my-mentions', 'older-mentions'].includes(b.action)) return mentionsView(b);
  await openPickedMention(b);
  if (await referenceStage(b)) return undefined;
  const n = navContext(b);
  for (const stage of boardStages) if (await stage(n)) return undefined;
  return n.path ? showChannel(n, n.path) : channelList(n);
}
