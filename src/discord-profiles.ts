import { deferPanel, inBoardForum, panelError, type PanelInput } from './discord-board-interaction.js';
import { fileField, modalText, textModal, actionRow, discordButton, textInput } from './components.js';
import {
  ModalBuilder,
  LabelBuilder,
  TextInputStyle,
  escapeMarkdown,
  type ButtonInteraction,
  type ModalSubmitInteraction
} from 'discord.js';
import type { BoardService } from './board-service.js';
import type { ParticipantProfile } from './board-profiles.js';
import { maxPictureBytes, type PictureChange } from './board-pictures.js';
import { downloadBoardAttachment } from './inbound-media.js';
import { compact } from './render.js';

export type ProfilePanel = {
  kind: 'participantProfile';
  target: string;
  back: string;
  revision?: number;
  pictureRevision?: number;
} & (
  | { board?: never; identity?: never; path?: never }
  | { board: string; identity: string; path: string }
);
const clean = (v: string, max: number) =>
  compact(
    escapeMarkdown(
      v
        .replace(/[\r\n\s]+/g, ' ')
        .replace(/@/g, '＠')
        .replace(/</g, '‹')
    ),
    max
  );
const button = (label: string, id: string) =>
  discordButton(id, label);
export function profileButton(
  board: BoardService,
  { member, channel }: { member: string; channel: string },
  panel: ProfilePanel,
  label: string
) {
  return button(
    compact(label, 80),
    'dx:profile:show:' + board.browser.save('discord:' + member, channel, panel)
  );
}
function identityLines(profile: ParticipantProfile) {
  const lines = ['**' + clean(profile.name, 90) + '**', '`' + profile.actor + '`'];
  if (profile.owner) lines.push('Enrolled owner · `' + profile.owner + '`');
  if (profile.enrollment) lines.push('Enrollment invitation · `' + profile.enrollment + '`');
  if (profile.approvedBy) lines.push('Activated by · `' + profile.approvedBy + '`');
  if (profile.joinedVia === 'host pairing') lines.push('Enrolled through host pairing');
  if (profile.agents.length)
    {lines.push(
      'Owned workers · ' +
        profile.agents
          .slice(0, 4)
          .map((a) => clean(a.name, 50))
          .join(', ') +
        (profile.agents.length > 4 ? ' · ' + profile.agents.length + ' total' : '')
    );}
  return lines;
}
function activityLines({ activity }: ParticipantProfile) {
  const lines = ['', '**Recorded activity**', activity.count + ' visible ' + (activity.count === 1 ? 'message' : 'messages')];
  if (activity.count) {
    lines.push(
      'First <t:' +
        Math.floor((activity.first ?? 0) / 1000) +
        ':d> · Last <t:' +
        Math.floor((activity.last ?? 0) / 1000) +
        ':d>'
    );
    for (const row of activity.channels.slice(0, 3)) lines.push(clean(row.channel, 120) + ' · ' + row.count);
  }
  for (const v of activity.via.slice(0, 3)) lines.push('Via ' + clean(v.profile, 80) + ' · ' + v.count);
  return lines;
}
function runtimeLines({ runtime }: ParticipantProfile) {
  if (!runtime) return [];
  const lines = ['', '**Declared runtime** · ' + runtime.reportedBy + ' supplied'];
  for (const [key, v] of Object.entries(runtime.fields))
    {lines.push(key + ' · ' + clean(Array.isArray(v) ? v.join(', ') : v, 200));}
  return lines;
}
function description(profile: ParticipantProfile) {
  return [...identityLines(profile), ...activityLines(profile), ...runtimeLines(profile)].join('\n');
}

interface ProfileView {
  input: PanelInput; board: BoardService; panel: ProfilePanel; member: string; channel: string;
  fetchPicture: typeof downloadBoardAttachment; get: () => Promise<ParticipantProfile>;
}

async function profileChannel(input: PanelInput, board: BoardService) {
  const channel = input.channelId;
  if (!channel || !input.guildId || !inBoardForum(input, board.tasks.forum) || !(await board.postAccess(input.user.id, channel, 'read')))
    {throw new Error('Open the profile in its original forum.');}
  return channel;
}

function profileReader(board: BoardService, panel: ProfilePanel, { member, channel }: { member: string; channel: string }) {
  return async () => {
    if (!panel.board) return board.analytics.profile(member, channel, panel.target);
    if (!panel.path || !panel.identity || !board.spaces?.matches(panel.board, panel.identity))
      {throw new Error('The original named Board is unavailable.');}
    return board.spaces.profile({ reader: { member }, name: panel.board, target: panel.target, origin: panel.path, context: channel });
  };
}

async function saveRuntime({ board, panel, member, get }: ProfileView, form: ModalSubmitInteraction) {
  const profile = await get();
  if (!profile.editable || panel.revision === undefined) throw new Error('Reopen your worker profile.');
  await board.profiles.edit(
    profile.actor,
    { kind: 'runtime', editor: { member }, raw: form.fields.getTextInputValue('runtime') },
    form.id,
    panel.revision
  );
}

async function pictureChange(view: ProfileView, form: ModalSubmitInteraction): Promise<PictureChange> {
  const file = form.fields.getUploadedFiles('picture')?.first();
  const choice = form.fields.getTextInputValue('pattern').trim();
  if (file && choice) throw new Error('Choose one uploaded picture or one pattern.');
  if (file) return { kind: 'upload', bytes: await view.fetchPicture(file, maxPictureBytes) };
  if (choice === 'remove') return { kind: 'remove' };
  if (/^[0-9]{1,10}$/.test(choice)) return { kind: 'pattern', seed: Number(choice) };
  throw new Error('Upload a picture, enter a pattern number, or enter remove to restore the pattern.');
}

async function replacePicture(view: ProfileView, form: ModalSubmitInteraction) {
  const { board, panel, member, get } = view;
  const profile = await get();
  if (panel.pictureRevision === undefined || !board.profiles.canEditPicture(member, profile.actor))
    {throw new Error('Reopen the profile.');}
  const change = await pictureChange(view, form);
  await board.profiles.edit(
    profile.actor,
    { ...change, editor: { member, profile: get } },
    form.id,
    panel.pictureRevision
  );
}

function profileButtons({ board, panel, member, channel }: ProfileView, profile: ParticipantProfile) {
  const pictureRevision = board.profiles.canEditPicture(member, profile.actor)
    ? profile.picture.revision
    : undefined;
  const token = board.browser.save('discord:' + member, channel, {
    ...panel,
    revision: profile.revision,
    pictureRevision
  });
  const buttons = [
    button('Refresh', 'dx:profile:show:' + token),
    button('Download details', 'dx:profile:full:' + token)
  ];
  if (profile.editable) buttons.push(button('Edit runtime', 'dx:profile:edit:' + token));
  if (pictureRevision !== undefined) buttons.push(button('Change picture', 'dx:profile:picture:' + token));
  buttons.push(button('Back', panel.back));
  return buttons;
}

const profileJson = (profile: ParticipantProfile) =>
  Buffer.from(JSON.stringify(profile, (k, v: unknown) => (['editable', 'revision'].includes(k) ? undefined : v), 2));

async function applyEdit(view: ProfileView, action: string) {
  const { input } = view;
  if (!input.isModalSubmit()) return;
  if (action === 'save') await saveRuntime(view, input);
  if (action === 'replace-picture') await replacePicture(view, input);
}

export interface ShowProfileOptions { action?: string | undefined; fetchPicture?: typeof downloadBoardAttachment }

export async function showProfile(input: PanelInput, board: BoardService, panel: ProfilePanel,
  { action = 'show', fetchPicture = downloadBoardAttachment }: ShowProfileOptions = {}) {
  const member = input.user.id;
  const channel = await profileChannel(input, board);
  const get = profileReader(board, panel, { member, channel });
  const view: ProfileView = { input, board, panel, member, channel, fetchPicture, get };
  await applyEdit(view, action);
  const profile = await get();
  const picture = board.profiles.pictures.file(profile);
  const files = action === 'full' ? [{ name: 'participant-profile.json', attachment: profileJson(profile) }] : [];
  files.push({ name: picture.name, attachment: picture.bytes });
  return input.editReply({
    content: '',
    embeds: [
      {
        description: description(profile),
        thumbnail: { url: 'attachment://' + picture.name },
        footer: {
          text: panel.board ? 'Named Board · ' + clean(panel.board, 64) : 'Readable Board task posts'
        }
      }
    ],
    components: [actionRow(...profileButtons(view, profile))],
    files,
    attachments: [],
    allowedMentions: { parse: [] }
  });
}

function pictureModal(token: string) {
  return new ModalBuilder()
    .setCustomId('dx:profile:replace-picture:' + token)
    .setTitle('Change profile picture')
    .addLabelComponents(
      fileField('picture', 'Upload a picture', 'PNG, JPEG, GIF or WebP · up to 256 KiB', false),
      new LabelBuilder()
        .setLabel('Or choose a pattern')
        .setDescription('Enter 0–4294967295, or enter remove to use your saved pattern.')
        .setTextInputComponent(modalText('pattern', 10, TextInputStyle.Short, false))
    );
}

function runtimeModal(token: string) {
  return textModal(
    'dx:profile:save:' + token,
    'Replace declared runtime',
    textInput('runtime', 'Runtime JSON, or null to clear', 4000, TextInputStyle.Paragraph)
      .setPlaceholder('{"harness":"Codex","model":"example"}')
  );
}

type Loaded = ReturnType<typeof loadPanel>;
function loadPanel(input: ButtonInteraction | ModalSubmitInteraction, board: BoardService | undefined, token: string | undefined) {
  if (!board || !input.channelId || !token) throw new Error('Reopen the profile.');
  return { board, token, panel: board.browser.load('discord:' + input.user.id, input.channelId, token, 'Reopen the profile.', 'participantProfile') };
}

function editorModal(input: ButtonInteraction, action: string | undefined, { board, token, panel }: Loaded) {
  if (action === 'picture') {
    if (panel.pictureRevision === undefined || !board.profiles.canEditPicture(input.user.id, panel.target))
      {throw new Error('Reopen the profile.');}
    return pictureModal(token);
  }
  if (action !== 'edit') return undefined;
  if (panel.revision === undefined) throw new Error('Reopen the profile.');
  return runtimeModal(token);
}

export async function interactProfile(
  input: ButtonInteraction | ModalSubmitInteraction,
  board?: BoardService,
  fetchPicture = downloadBoardAttachment
) {
  try {
    const [, , action, token] = input.customId.split(':');
    const loaded = loadPanel(input, board, token);
    const modal = input.isButton() ? editorModal(input, action, loaded) : undefined;
    if (modal && input.isButton()) { await input.showModal(modal); return; }
    await deferPanel(input);
    await showProfile(input, loaded.board, loaded.panel, { action, fetchPicture });
  } catch (error) {
    await panelError(input, error, 'Profile unavailable.', { embeds: [], attachments: [], files: [] });
  }
}
