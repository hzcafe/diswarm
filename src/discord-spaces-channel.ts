import { button, buttonsFor, row, choiceMenu, channelLabel, type Rows } from './discord-space-controls.js';
import { escapeMarkdown } from 'discord.js';
import type { BoardSpaces } from './board-spaces.js';
import type { SpacePanel } from './discord-spaces.js';
import { compact } from './render.js';
import { channelBack, channelViews, messageOption, threadCounts } from './discord-spaces-tables.js';
import type { NavContext, PanelFile } from './discord-spaces-context.js';
import { showMessagePage } from './discord-spaces-message.js';

export type ChannelContext = NavContext & {
  path: string;
  rights: Awaited<ReturnType<BoardSpaces['explain']>>;
  canPost: boolean;
  saveChannel: (state: Omit<SpacePanel, 'kind' | 'path' | keyof NavContext['base']>) => string;
  composeButton: (message?: string) => Promise<ReturnType<typeof button>>;
  showFile: (title: string, file: PanelFile) => Promise<void>;
};
type Stage = (c: ChannelContext) => Promise<boolean>;

async function channelContext(n: NavContext, path: string): Promise<ChannelContext> {
  const rights = n.opened?.rights ?? await n.spaces.explain(n.reader, n.name, path);
  const saveChannel: ChannelContext['saveChannel'] = state => n.save({ ...n.base, path, ...state });
  const canPost = !rights.archived && rights.can.includes('post');
  const composeButton = async (message?: string) => {
    const profileNames = (await n.spaces.composerProfiles(n.contextReader, n.name, path)).slice(0, 23);
    return message === undefined
      ? button('Write', 'write', saveChannel({ profileNames }))
      : button('Reply to #' + message, 'write-reply', saveChannel({ message, profileNames }));
  };
  const back = channelBack(n.nav);
  const showFile = (title: string, file: PanelFile) => n.show(title, [back], [], [file]);
  return Object.assign(n, { path, rights, saveChannel, canPost, composeButton, showFile });
}

const channelViewStage: Stage = async c => {
  const channelView = channelViews.get(c.action);
  if (!channelView) return false;
  await channelView({
    spaces: c.spaces, channel: { reader: c.reader, name: c.name, path: c.path }, contextReader: c.contextReader, rights: c.rights, manager: c.manager,
    panel: c.panel, item: c.item, value: c.value, cursorFor: c.cursorFor,
    request: c.input.id, key: c.key, nav: c.nav, save: c.saveChannel, jsonFile: c.jsonFile,
    show: c.show
  });
  return true;
};

const previewExportStage: Stage = async c => {
  if (c.action !== 'preview-export') return false;
  const { path } = c;
  const report = await c.spaces.previewExport(c.reader, c.name, path);
  const token = c.saveChannel({ exportConfirmation: report.expected });
  const { messages, reactions, authors, attachments, storageFiles, document } = report.counts;
  const summary = [
    `${messages} messages`, `${reactions} reactions`, `${authors} authors`,
    `${attachments + storageFiles} files`, `${document} channel documents`
  ].join(' · ');
  await c.show(
    `Export ${escapeMarkdown(path)}\n${summary}. The ZIP contains this shared channel’s history. Anyone with a copy can read it.` +
      (report.unavailableUploadDates ? `\n${report.unavailableUploadDates} older files use the first visible post date and an unknown uploader.` : ''),
    [row(button('Download ZIP', 'download-export', token), button('Channel', 'latest', c.nav))]
  );
  return true;
};

const downloadExportStage: Stage = async c => {
  const confirmation = c.panel.exportConfirmation;
  if (c.action !== 'download-export' || !confirmation) return false;
  const response = await c.spaces.exportResponse({ reader: c.reader, name: c.name, path: c.path, confirmation, post: c.channel });
  if (Number(response.headers.get('content-length')) > c.fileLimit) {
    await response.body?.cancel();
    throw new Error(
      'This ZIP exceeds the Discord upload limit. Use diswarm board space preview-export, then space export-history with your operator credential and --output PATH.'
    );
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  await c.showFile(escapeMarkdown(c.path), c.attachment('channel-history.zip', bytes));
  return true;
};

const fileStage: Stage = async c => {
  const message = c.panel.message;
  if (c.action !== 'file' || !message || !c.item) return false;
  const file = await c.spaces.download({ reader: c.reader, name: c.name, path: c.path, messageId: message, fileId: c.item, post: c.channel, limit: c.fileLimit });
  await c.showFile('Message ' + message, c.attachment(file.name, file.bytes));
  return true;
};

const blocksStage: Stage = async c => {
  const message = c.panel.message;
  if (c.action !== 'blocks' || !message) return false;
  const m = await c.spaces.message({ reader: c.reader, name: c.name, path: c.path, id: message });
  if (!m.blocks.length) throw new Error('This message has no structured data.');
  await c.showFile('Message ' + m.id, c.jsonFile('message-' + m.id + '.json', m.blocks));
  return true;
};

const threadStage: Stage = async c => {
  const focus = c.panel.message;
  const { action } = c;
  if (!['thread-page', 'thread-next', 'thread-latest'].includes(action) || !focus) return false;
  const thread = await c.spaces.thread({ reader: c.contextReader, name: c.name, path: c.path, selected: focus,
    after: action === 'thread-latest' ? 'latest' : c.cursorFor('thread-next') });
  const records = [thread.root, ...thread.items];
  const available = records.filter((m) => !m.deleted);
  const { token: current, rows: controls } = choiceMenu('Open a thread message', 'pick-message',
    available.map(m => ({ id: m.id, label: '#' + m.id + ' · ' + compact(m.text || m.author, 80) })),
    { state: { message: focus }, save: c.saveChannel, next: thread.next });
  const navButtons = [button('Channel', 'latest', c.nav)];
  if (thread.parent)
    {navButtons.push(button('Parent message', 'message-page', c.saveChannel({ message: thread.parent })));}
  navButtons.push(...buttonsFor(current, ['First replies', 'thread-page', action !== 'thread-page'],
    ['More replies', 'thread-next', !!thread.next], ['Latest replies', 'thread-latest', !!thread.next]));
  controls.push(row(...navButtons));
  if (!thread.imported && !thread.removed && c.canPost) controls.push(row(await c.composeButton(focus)));
  const selected = focus === thread.root.id ? '' : ' · Selected #' + focus;
  await c.showMessages(`Thread #${thread.root.id} · ${threadCounts(thread)}${selected}`, controls, records, true);
  return true;
};

const messageStage: Stage = async c => {
  const message = c.panel.message;
  if (!message || !['archive-doc', 'pick-message', 'message-page'].includes(c.action)) return false;
  await showMessagePage(c, message);
  return true;
};

const channelStages: Stage[] = [channelViewStage, previewExportStage, downloadExportStage, fileStage, blocksStage, threadStage, messageStage];

type History = Awaited<ReturnType<BoardSpaces['history']>>;

async function historyRows(c: ChannelContext, history: History): Promise<Rows> {
  const { rights, manager, after } = c;
  const { token, rows } = choiceMenu('Open a message', 'pick-message',
    history.items.map(messageOption),
    { state: { after }, save: c.saveChannel, next: history.next });
  const manageChannel = rights.can.includes('manage'); const manageBoth = manager && manageChannel;
  const navs = [
    c.sourceButton(token),
    ...buttonsFor(token, ['Access', 'access'], ['Schedules', 'schedules'], ['Integrations', 'integrations', manageBoth])
  ];
  if (c.canPost) navs.push(await c.composeButton());
  rows.push(row(...navs));
  rows.push(row(...buttonsFor(token, ['Channel info', 'channel-info'], ['Organize channel', 'nav-organize'],
    ['Mention someone', 'recipients', c.canPost], ['Posting rules', 'rules', manageChannel], ['Watchers', 'watchers', manageChannel])));
  const operator = c.isOperator(); const transferHistory = operator && manageBoth;
  const archiveActions = buttonsFor(token, ['Channel analytics', 'analytics-7-summary', operator],
    ['Import history', 'prepare-import', transferHistory && !rights.archived], ['Export history', 'preview-export', transferHistory],
    ['Search archive', 'search-archive', !!history.archive], ['Channel document', 'archive-doc', !!history.document]);
  if (archiveActions.length) rows.push(row(...archiveActions));
  if (history.items.length || after) {
    const pages = [button('Latest', 'latest', token), button('From beginning', 'first', token), button('Threads','threads',token)];
    if (history.next) pages.push(button('Next messages', 'next', token));
    rows.push(row(...pages));
  }
  return rows;
}

async function historyView(c: ChannelContext) {
  const history = c.opened?.kind === 'channel' ? c.opened.history : await c.spaces.history({ reader: c.reader, name: c.name, path: c.path, after: c.after });
  const rows = await historyRows(c, history);
  await c.showMessages(
    channelLabel(c.path) + (c.rights.archived ? ' · Archived' : '') + (history.items.length ? '' : '\nNo messages on this page.') + c.mentionFeedback,
    rows,
    history.items,
    true
  );
}

export async function showChannel(n: NavContext, path: string) {
  const c = await channelContext(n, path);
  for (const stage of channelStages) if (await stage(c)) return;
  await historyView(c);
}
