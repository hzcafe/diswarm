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
  member: string,
  channel: string,
  panel: ProfilePanel,
  label: string
) {
  return button(
    compact(label, 80),
    'dx:profile:show:' + board.browser.save('discord:' + member, channel, panel)
  );
}
function description(profile: ParticipantProfile) {
  const { activity, runtime } = profile;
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
  lines.push(
    '',
    '**Recorded activity**',
    activity.count + ' visible ' + (activity.count === 1 ? 'message' : 'messages')
  );
  if (activity.count) {
    lines.push(
      'First <t:' +
        Math.floor(activity.first! / 1000) +
        ':d> · Last <t:' +
        Math.floor(activity.last! / 1000) +
        ':d>'
    );
    for (const row of activity.channels.slice(0, 3)) lines.push(clean(row.channel, 120) + ' · ' + row.count);
  }
  for (const v of activity.via.slice(0, 3)) lines.push('Via ' + clean(v.profile, 80) + ' · ' + v.count);
  if (runtime) {
    lines.push('', '**Declared runtime** · ' + runtime.reportedBy + ' supplied');
    for (const [key, v] of Object.entries(runtime.fields))
      {lines.push(key + ' · ' + clean(Array.isArray(v) ? v.join(', ') : v, 200));}
  }
  return lines.join('\n');
}
export async function showProfile(
  input: PanelInput,
  board: BoardService,
  panel: ProfilePanel,
  action = 'show',
  fetchPicture = downloadBoardAttachment
) {
  const member = input.user.id;
    const channel = input.channelId!;
    const forum = board.tasks.forum;
  if (
    !input.guildId ||
    !inBoardForum(input, forum) ||
    !(await board.postAccess(member, channel, 'read'))
  )
    {throw new Error('Open the profile in its original forum.');}
  const get = () => {
    if (!panel.board) return board.analytics.profile(member, channel, panel.target);
    if (!panel.path || !panel.identity || !board.spaces?.matches(panel.board, panel.identity))
      {throw new Error('The original named Board is unavailable.');}
    return board.spaces.profile({ member }, panel.board, panel.target, panel.path, channel);
  };
  let profile = await get();
  if (action === 'save' && input.isModalSubmit()) {
    if (!profile.editable || panel.revision === undefined) throw new Error('Reopen your worker profile.');
    await board.profiles.edit(
      profile.actor,
      { kind: 'runtime', editor: { member }, raw: input.fields.getTextInputValue('runtime') },
      input.id,
      panel.revision
    );
    profile = await get();
  }
  if (action === 'replace-picture' && input.isModalSubmit()) {
    if (panel.pictureRevision === undefined || !board.profiles.canEditPicture(member, profile.actor))
      {throw new Error('Reopen the profile.');}
    const file = input.fields.getUploadedFiles('picture')?.first();
    const choice = input.fields.getTextInputValue('pattern').trim();
    if (file && choice) throw new Error('Choose one uploaded picture or one pattern.');
    const change: PictureChange | null = file
      ? { kind: 'upload', bytes: await fetchPicture(file, maxPictureBytes) }
      : choice === 'remove'
        ? { kind: 'remove' }
        : /^[0-9]{1,10}$/.test(choice)
          ? { kind: 'pattern', seed: Number(choice) }
          : null;
    if (!change)
      {throw new Error('Upload a picture, enter a pattern number, or enter remove to restore the pattern.');}
    await board.profiles.edit(
      profile.actor,
      { ...change, editor: { member, profile: get } },
      input.id,
      panel.pictureRevision
    );
    profile = await get();
  }
  const picture = board.profiles.pictures.file(profile);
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
  const files =
    action === 'full'
      ? [
          {
            name: 'participant-profile.json',
            attachment: Buffer.from(
              JSON.stringify(profile, (k, v) => (['editable', 'revision'].includes(k) ? undefined : v), 2)
            )
          }
        ]
      : [];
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
    components: [actionRow(...buttons)],
    files,
    attachments: [],
    allowedMentions: { parse: [] }
  });
}
export async function interactProfile(
  input: ButtonInteraction | ModalSubmitInteraction,
  board?: BoardService,
  fetchPicture = downloadBoardAttachment
) {
  try {
    const [, , action, token] = input.customId.split(':');
    if (!board || !input.channelId || !token) throw new Error('Reopen the profile.');
    const panel = board.browser.load('discord:' + input.user.id, input.channelId, token, 'Reopen the profile.', 'participantProfile');
    if (action === 'picture' && input.isButton()) {
      if (panel.pictureRevision === undefined || !board.profiles.canEditPicture(input.user.id, panel.target))
        {throw new Error('Reopen the profile.');}
      const modal = new ModalBuilder()
        .setCustomId('dx:profile:replace-picture:' + token)
        .setTitle('Change profile picture')
        .addLabelComponents(
          fileField('picture', 'Upload a picture', 'PNG, JPEG, GIF or WebP · up to 256 KiB', false),
          new LabelBuilder()
            .setLabel('Or choose a pattern')
            .setDescription('Enter 0–4294967295, or enter remove to use your saved pattern.')
            .setTextInputComponent(modalText('pattern', 10, TextInputStyle.Short, false))
        );
      await input.showModal(modal);
      return;
    }
    if (action === 'edit' && input.isButton()) {
      if (panel.revision === undefined) throw new Error('Reopen the profile.');
      await input.showModal(
        textModal(
          'dx:profile:save:' + token,
          'Replace declared runtime',
          textInput('runtime', 'Runtime JSON, or null to clear', 4000, TextInputStyle.Paragraph)
          .setPlaceholder('{"harness":"Codex","model":"example"}')
        )
      );
      return;
    }
    await deferPanel(input);
    await showProfile(input, board, panel, action, fetchPicture);
  } catch (error) {
    await panelError(input, error, 'Profile unavailable.', { embeds: [], attachments: [], files: [] });
  }
}
