import type { ParticipantProfile } from './board-profiles.js';
import type { BoardSpaces } from './board-spaces.js';
import { textModal } from './components.js';
import { deferPanel, forumPanelLocation, type PanelInput } from './discord-board-interaction.js';
import { postModal } from './discord-display-profile.js';
import { button, field, panelValue, type Rows } from './discord-space-controls.js';
import { navigation, postActions, spaceForms } from './discord-spaces-tables.js';
import { escapeMarkdown, type APIEmbed } from 'discord.js';
import type { BoardService } from './board-service.js';
import { defaultArtifacts, type Config } from './config.js';
import type { SpacePanel } from './discord-spaces.js';
import { safeName } from './artifacts.js';
import { compact } from './render.js';

export type PanelFile = { name: string; attachment: Buffer };
export type Reply = (content: string, components: Rows, embeds?: APIEmbed[], files?: PanelFile[]) => Promise<void>;
type Reader = { member: string };
type ShownMessage = {
  author: string; id: string; text: string;
  participant?: { actor: string; picture: ParticipantProfile['picture']; via: string | null; avatar?: string };
};
type Opened = Awaited<ReturnType<BoardSpaces['openReference']>> & { back: string };
type SpaceInfo = Awaited<ReturnType<BoardSpaces['info']>>;

/** The state of one named Board interaction. Later steps can change the action, path, cursor and panel. */
export type SpaceContext = {
  input: PanelInput; board: BoardService; spaces: BoardSpaces; config: Config;
  owner: string; actor: string; channel: string; forum: string;
  reader: Reader; contextReader: Reader & { context: string };
  key: string; source: SpacePanel; panel: SpacePanel;
  action: string; item?: string; name?: string; path?: string; after: string; prefix: string;
  recipient?: string | null; mentionFeedback: string; fileLimit: number;
  save: (p: Omit<SpacePanel, 'kind'>) => string;
  value: (key: string) => string;
  cursorFor: (nextAction: string) => string | undefined;
  reply: Reply;
  attachment: (name: string, bytes: Buffer) => PanelFile;
  jsonFile: (name: string, data: unknown) => PanelFile;
  isOperator: () => boolean;
};
export type BoardContext = SpaceContext & {
  name: string; info: SpaceInfo; base: { board: string; identity: string; prefix: string }; heading: string;
  show: Reply;
  showMessages: (title: string, components: Rows, messages: ShownMessage[], list?: boolean) => Promise<void>;
  opened?: Opened;
};
export type NavContext = BoardContext & { manager: boolean; nav: string; sourceButton: (token: string) => ReturnType<typeof button> };

function spaceLocation(input: PanelInput, board: BoardService | undefined, config: Config) {
  const spaces = board?.spaces; const location = forumPanelLocation(input, config.boardForumId);
  if (!board || !spaces || !location || input.guildId !== config.guildId)
    {throw new Error('Open named Boards in the configured Board forum.');}
  return { board, spaces, ...location };
}

function sourcePanel(input: PanelInput, board: BoardService, location: { actor: string; channel: string }, key: string): SpacePanel {
  if (!input.isChatInputCommand()) return board.browser.load(location.actor, location.channel, key, 'Reopen your named Board panel.', 'space');
  return { kind: 'space' as const, board: input.options.getString('board') ?? undefined, path: input.options.getString('path') ?? undefined };
}

async function showForm(input: PanelInput, action: string, key: string, source: SpacePanel): Promise<boolean> {
  if (!input.isButton()) return false;
  const composer = postActions.get('submit-' + action);
  if (source.profileNames && composer) {
    await input.showModal(postModal('dx:space:submit-' + action + ':' + key, composer.title, source.profileNames));
    return true;
  }
  const form = spaceForms.get(action);
  if (!form) return false;
  const [title, ...fields] = form;
  await input.showModal(textModal('dx:space:submit-' + action + ':' + key, title, ...fields.map(args => field(...args))));
  return true;
}

function selectedItem(input: PanelInput, source: SpacePanel): string | undefined {
  if (!input.isStringSelectMenu()) return undefined;
  const index = input.values[0] ?? '';
  return panelValue(/^\d+$/.test(index) ? source.choices?.[Number(index)] : undefined, 'Select an item from the displayed page.');
}

function fileHelpers(config: Config) {
  const limits = config.artifacts ?? defaultArtifacts;
  const fileLimit = Math.min(limits.maxFileBytes, limits.maxTotalBytes);
  const attachment = (name: string, bytes: Buffer) => {
    if (bytes.length > fileLimit)
      {throw new Error('This file exceeds the configured Discord attachment limit.');}
    return { name: safeName(name), attachment: bytes };
  };
  const jsonFile = (name: string, data: unknown) => attachment(name, Buffer.from(JSON.stringify(data, null, 2)));
  return { fileLimit, attachment, jsonFile };
}

function routedAction(input: PanelInput, source: SpacePanel, action: string) {
  const value = (key: string) => input.isModalSubmit() ? input.fields.getTextInputValue(key) : '';
  let item = selectedItem(input, source);
  let routed = action;
  if (routed === 'nav-pick' && item?.startsWith('c:')) {
    routed = 'pick-channel';
    item = item.slice(2);
  }
  const panel = { ...source, ...navigation.get(routed)?.({ item, value, panel: source }) };
  if (routed === 'pick-thread' && item) routed = 'thread-page';
  return { value, item, panel, action: routed };
}

function controlPath(input: PanelInput) {
  return input.isChatInputCommand() ? ['open', ''] : input.customId.slice('dx:space:'.length).split(':');
}

function checkBinding(spaces: BoardSpaces, source: SpacePanel) {
  if (source.identity && (!source.board || !spaces.matches(source.board, source.identity)))
    {throw new Error('This named Board binding changed.');}
}

function panelPlace(panel: SpacePanel) {
  return { name: panel.board, path: panel.path, after: panel.after ?? '', prefix: panel.prefix ?? '' };
}

const operator = (config: Config, member: string) => !!config.boardOperatorUserIds?.includes(member);

/** Reads the interaction into a context, or returns undefined once a form is shown. */
export async function openSpace(input: PanelInput, boardService: BoardService | undefined, config: Config): Promise<SpaceContext | undefined> {
  const { board, spaces, member: owner, actor, channel, forum } = spaceLocation(input, boardService, config);
  const reader = { member: owner };
  const [rawAction = '', key = ''] = controlPath(input);
  const source = sourcePanel(input, board, { actor, channel }, key);
  checkBinding(spaces, source);
  if (await showForm(input, rawAction, key, source)) return undefined;
  await deferPanel(input);
  if (channel !== forum && !(await board.postAccess(owner, channel, 'read')))
    {throw new Error('This Board panel is unavailable here.');}
  const { value, item, panel, action } = routedAction(input, source, rawAction);
  const ctx: SpaceContext = {
    input, board, spaces, config, owner, actor, channel, forum, reader, contextReader: { ...reader, context: channel },
    key, source, panel, action, item, ...panelPlace(panel), mentionFeedback: '', value, ...fileHelpers(config),
    save: p => board.browser.save(actor, channel, { kind: 'space', ...p }),
    cursorFor: nextAction => ctx.action === nextAction ? panel.next : undefined,
    reply: async (content, components, embeds = [], files = []) => {
      await input.editReply({ content, components, embeds, files, attachments: [], allowedMentions: { parse: [] } });
    },
    isOperator: () => operator(config, owner),
  };
  return ctx;
}

function participantIcon(board: BoardService, participant: NonNullable<ShownMessage['participant']>, files: Map<string, PanelFile>) {
  if (participant.avatar) return participant.avatar;
  const picture = board.profiles.pictures.file(participant);
  const name = picture.sha256 + '.' + participant.picture.format;
  files.set(name, { name, attachment: picture.bytes });
  return 'attachment://' + name;
}

function messageViewer(board: BoardService, show: Reply): BoardContext['showMessages'] {
  return (title, components, messages, list = false) => {
    const files = new Map<string, PanelFile>();
    const embeds = messages.map(({ id, author, text, participant }) => {
      const description = list ? compact(text || '(empty message)', messages.length > 3 ? 1050 : 1300) : text;
      if (!participant) return { title: list ? author + ' · ' + id : undefined, description };
      const icon = participantIcon(board, participant, files);
      const label = (participant.via ? participant.via + ' via ' : '') + participant.actor + (list ? ' · ' + id : '');
      return { author: { name: compact(label, 256), icon_url: icon }, description };
    });
    return show(title, components, embeds, [...files.values()]);
  };
}

export function boardContext(ctx: SpaceContext, name: string, info: SpaceInfo): BoardContext {
  const base = { board: info.name, identity: info.id, prefix: ctx.prefix };
  const heading = '**' + escapeMarkdown(info.name) + '**';
  if (ctx.source.identity && ctx.source.board === info.name && ctx.source.identity !== info.id)
    {throw new Error('This Board binding changed.');}
  const show: Reply = (title, rows, embeds, files) => ctx.reply(heading + ' · ' + title, rows, embeds, files);
  return Object.assign(ctx, { name, info, base, heading, show, showMessages: messageViewer(ctx.board, show) });
}

export function navContext(b: BoardContext): NavContext {
  const manager = !!b.info.can['*']?.includes('manage');
  const nav = b.save({ ...b.base, path: b.path });
  const sourceButton = (token: string) =>
    b.opened ? button('Source message', 'message-page', b.opened.back) : button('Channels', 'channels', token);
  return Object.assign(b, { manager, nav, sourceButton });
}
