import { threadIn, autocompleteWithin } from './discord-board-interaction.js';
import { textModal, actionRow, discordButton, pageButtons, textInput } from './components.js';
import { pageOf } from './pagination.js';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  TextInputStyle,
  type AutocompleteInteraction,
  type InteractionEditReplyOptions,
  type ModalSubmitInteraction,
  type StringSelectMenuInteraction,
  escapeMarkdown,
  type ButtonInteraction,
  type ChatInputCommandInteraction
} from 'discord.js';
import { runLimits } from './run-budgets.js';
import { ReplyConflict } from './board-reply-tip.js';
import { compact } from './render.js';
import { type Config } from './config.js';
import type { RunStart, SwarmRuns } from './swarm-runs.js';
import { workerModelChoice } from './models.js';
import { runPanel } from './discord-run-view.js';

export { runCommands } from './discord-commands.js';
function reportFiles(id: string, report: string) {
  const limit = 6 * 1024 * 1024;
  const bytes = Buffer.from(report);
  const parts: Buffer[] = [];
  for (let start = 0; start < bytes.length;) {
    let end = Math.min(start + limit, bytes.length);
    if (end < bytes.length) end = bytes.lastIndexOf(10, end - 1) + 1;
    if (end <= start) throw new Error('A review report line exceeds the attachment size limit.');
    parts.push(bytes.subarray(start, end));
    start = end;
  }
  return parts.map((attachment, i) => ({
    attachment, name: 'review-' + id + (parts.length > 1 ? '-' + (i + 1) : '') + '.txt'
  }));
}
type GuidanceTarget = { run: string; position: number; after: number; title: string; text?: string };
function guidanceModal({ run, position, after, title, text }: GuidanceTarget) {
  const field = textInput('note', 'Publish guidance in the selected task post', 1500, TextInputStyle.Paragraph);
  if (text) field.setValue(text);
  return textModal(['dx', 'run', 'note', run, position, after].join(':'), 'Guide · ' + compact(title, 37), field);
}

function runAutocompletes(input: AutocompleteInteraction, config: Config) {
  return ['diswarm', 'codex'].includes(input.commandName) && input.guildId === config.guildId &&
    !!config.boardForumId && !!threadIn(input.channel, config.boardForumId) &&
    input.options.getSubcommandGroup(false) === 'run' && ['plan', 'start', 'review'].includes(input.options.getSubcommand());
}

export async function autocompleteRun(input: AutocompleteInteraction, runs: SwarmRuns | undefined, config: Config) {
  return autocompleteWithin(input, 1800, async () => {
    if (!runs || !runAutocompletes(input, config)) return [];
    const focused = input.options.getFocused(true);
    return runs.modelChoices({ member: input.user.id, channel: input.channelId }, focused.name, focused.value, input.options.getString('model'));
  });
}

type RunInput = ChatInputCommandInteraction | ButtonInteraction | StringSelectMenuInteraction | ModalSubmitInteraction;
type SessionAccess = (member: string, channel: string, mode?: 'read' | 'write') => Promise<boolean>;
type Reply = (content: string, extra?: Pick<InteractionEditReplyOptions, 'components' | 'files'>) => Promise<unknown>;
type RunScope = {
  runs: SwarmRuns; member: string; channel: string; sessionAccess: SessionAccess; reply: Reply;
  control?: string; run?: string; offset?: string; tip?: string;
};

const hidden = { flags: MessageFlags.Ephemeral as const, allowedMentions: { parse: [] as never[] } };

function runChannel(input: RunInput, runs: SwarmRuns | undefined, config: Config) {
  const channel = input.channelId;
  if (
    !runs ||
    !channel ||
    !config.boardForumId ||
    input.guildId !== config.guildId ||
    !config.allowedUserIds.includes(input.user.id) ||
    !threadIn(input.channel, config.boardForumId)
  )
    {throw new Error('Open run controls in the original adopted forum post.');}
  return { runs, channel };
}

function requiredRun(run: string | undefined): string {
  if (!run) throw new Error('Open the run card again.');
  return run;
}

async function selectForm(input: StringSelectMenuInteraction, { runs, member, channel, control, run }: RunScope) {
  const [choice] = input.values;
  if (control === 'steer' && run && choice !== undefined && input.values.length === 1) {
    const form = runs.openSteer(member, channel, run, choice);
    const field = textInput(
      'instruction',
      'Instruction for this active worker session',
      2000,
      TextInputStyle.Paragraph
    );
    await input.showModal(
      textModal('dx:run:send-steer:' + form, 'Steer selected turn', field)
    );
    return;
  }
  if (control !== 'guide' || !run || !choice || !/^\d{1,2}$/.test(choice))
    {throw new Error('Choose a task from the run panel.');}
  const target = await runs.openGuidance(member, channel, run, Number(choice));
  await input.showModal(guidanceModal({ run, position: Number(choice), after: target.after, title: target.title }));
}

const steerOutcomes: Record<string, string> = {
  Accepted: 'Codex accepted the instruction for the selected worker turn.',
  Rejected: 'Codex rejected the instruction for the selected worker turn.',
};

async function sendSteer(input: ModalSubmitInteraction, scope: RunScope, run: string) {
  const { runs, member, channel, sessionAccess } = scope;
  const outcome = await runs.steer(
    { member, name: input.user.username, channel },
    { token: run, interaction: input.id, text: input.fields.getTextInputValue('instruction') },
    sessionAccess
  );
  await scope.reply(steerOutcomes[outcome] ?? 'Delivery is unconfirmed. Diswarm will check for acknowledgement in the original turn.');
}

function guidancePosition({ control, run, offset, tip }: RunScope) {
  if (control !== 'note' || !run || !offset || !/^\d{1,2}$/.test(offset) || !tip || !/^\d+$/.test(tip))
    {throw new Error('Open Add guidance again.');}
  return { run, offset: Number(offset), tip: Number(tip) };
}

async function sendGuidance(input: ModalSubmitInteraction, scope: RunScope) {
  const { runs, member, channel, reply } = scope;
  const { run, offset, tip } = guidancePosition(scope);
  const text = input.fields.getTextInputValue('note');
  try {
    const receipt = await runs.guide({ member, channel }, run, { position: offset, after: tip, interaction: input.id, text });
    await reply(`Guidance recorded at task entry ${receipt.seq}. Each worker reads the guidance present when it takes the task.`);
  } catch (error) {
    if (!(error instanceof ReplyConflict)) throw error;
    const saved = await runs.preserveGuidance({ member, channel }, run, offset, text);
    const retry = discordButton('dx:run:draft:' + saved.token, 'Review saved guidance', ButtonStyle.Primary);
    const current = saved.latest ? compact(escapeMarkdown(saved.latest), 600) : 'Open the task post for details.';
    await reply('The task discussion changed at entry ' + saved.after + '. Your draft is saved.\n' + current,
      { components: [actionRow(retry)] });
  }
}

async function submitForm(input: ModalSubmitInteraction, scope: RunScope) {
  await input.deferReply(hidden);
  if (scope.control === 'send-steer' && scope.run) await sendSteer(input, scope, scope.run);
  else await sendGuidance(input, scope);
}

/** Shows a form when the interaction opens one; true once it is handled. */
async function formStage(input: RunInput, scope: RunScope): Promise<boolean> {
  if (input.isStringSelectMenu()) await selectForm(input, scope);
  else if (input.isButton() && input.customId.startsWith('dx:run:draft:')) {
    const draft = await scope.runs.guidanceDraft(scope.member, scope.channel, input.customId.slice('dx:run:draft:'.length));
    await input.showModal(guidanceModal(draft));
  } else if (input.isModalSubmit()) await submitForm(input, scope);
  else return false;
  return true;
}

function joinLines(id: string, count: number) {
  if (!count) return ['**Join run**', 'You have no available invitations in this post.'];
  return ['**Join run**',
    'Accept to share the registered repository, task discussion and reviewed prerequisites with this enrollment. It can submit a patch for independent review.',
    'List accepted tasks on the host with `diswarm board run-work list ' + id + ' --credential-file PATH`.'
  ];
}

async function showInvitations({ runs, member, channel, offset, reply }: RunScope, id: string) {
  const invites = await runs.participation.invitations(member, channel, id);
  const page = pageOf(invites, 4, Number(offset) || 0);
  const rows: Array<ActionRowBuilder<ButtonBuilder>> = [];
  const lines = joinLines(id, invites.length);
  for (const i of page.items) {
    const decision = i.accepted ? 'Accepted' : 'Awaiting owner';
    lines.push(`${compact(escapeMarkdown(i.title), 75)} · ${i.author} · launcher <@${i.launcher}>`,
      'Task `' + i.task + '` · agent `' + i.agent + '` · ' + decision);
    const row = new ActionRowBuilder<ButtonBuilder>();
    const shortId = i.task.slice(0, 8);
    if (!i.accepted && i.owner === member)
      {row.addComponents(discordButton('dx:run:accept:' + i.id, 'Accept · ' + shortId, ButtonStyle.Primary));}
    row.addComponents(discordButton('dx:run:withdraw:' + i.id, 'Withdraw · ' + shortId));
    rows.push(row);
  }
  const navigation = pageButtons(page.index, page.more, (label, n) => discordButton('dx:run:join:' + id + ':' + n, label));
  if (navigation.length) rows.push(actionRow(...navigation));
  await reply(lines.join('\n'), { components: rows });
}

const commandId = (input: RunInput, run?: string) => input.isChatInputCommand() ? input.options.getString('id', true) : requiredRun(run);

/** Answers report, invite, participation and join controls; true once one is handled. */
async function participationStage(input: RunInput, scope: RunScope, action?: string): Promise<boolean> {
  const { runs, member, channel, control, run, reply } = scope;
  if (action === 'report') {
    const id = commandId(input, run);
    const report = await runs.readReview(member, channel, id);
    await reply('Review report', { components: [], files: reportFiles(id, report) });
  } else if (input.isChatInputCommand() && action === 'invite') {
    const required = (name: string) => input.options.getString(name, true);
    const invitation = await runs.invite({ member, channel }, required('id'), { task: required('task'), agent: required('agent'), request: input.id });
    await reply('Invitation ' + invitation + ' is available in **Join run** for this task.');
  } else if (control === 'accept' || control === 'withdraw') {
    await runs.participation.manage(member, channel, requiredRun(run), control === 'accept' ? 'accept' : 'revoke');
    await reply(control === 'accept' ? 'Invitation accepted. Your enrolled worker can now list this task.' : 'Invitation withdrawn.',
      { components: [] });
  } else if (action === 'join') await showInvitations(scope, commandId(input, run));
  else return false;
  return true;
}

const taskList = (input: ChatInputCommandInteraction) =>
  (input.options.getString('tasks') ?? '')
    .trim()
    .split(/[\s,]+/)
    .filter(Boolean);

async function startRun(input: ChatInputCommandInteraction, { runs, member, channel }: RunScope, mode: 'start' | 'plan' | 'review') {
  const model = input.options.getString('model');
  const effort = input.options.getString('effort');
  if (effort && !model) throw new Error('Choose a model before selecting its reasoning effort.');
  const start: RunStart = mode === 'start'
    ? { mode, tasks: taskList(input), agent: input.options.getString('agent') ?? undefined }
    : { mode };
  return runs.start({ actor: member, request: input.id, channel }, start, {
    slots: input.options.getInteger('workers') ?? undefined,
    minutes: input.options.getInteger('minutes') ?? undefined,
    limits: runLimits(input.options.getInteger('budget-tokens'), input.options.getString('budget-usd')),
    workerModel: model ? workerModelChoice(model, effort ?? undefined) : undefined
  });
}

async function commandRun(input: ChatInputCommandInteraction, scope: RunScope, action: string): Promise<string | undefined> {
  const { runs, member, channel } = scope;
  if (action === 'start' || action === 'plan' || action === 'review') return startRun(input, scope, action);
  if (action === 'status') return input.options.getString('id') ?? undefined;
  if (action !== 'area' && action !== 'add') throw new Error('Unknown run command.');
  const id = input.options.getString('id', true);
  if (action === 'area') {
    await runs.addReviewArea({ member, channel }, id, {
      request: input.id,
      path: input.options.getString('path', true),
      focus: input.options.getString('focus', true)
    });
  } else await runs.add({ member, channel }, id, { request: input.id, tasks: taskList(input) });
  return id;
}

async function controlRun({ runs, member, channel, control, run, offset }: RunScope) {
  const selected = offset ?? '0';
  if (!run || !/^\d{1,3}$/.test(selected) || !['view', 'ask', 'stop'].includes(control ?? ''))
    {throw new Error('Open the run card again.');}
  if (control === 'stop') await runs.stop(member, channel, run);
  return { id: run, page: Number(selected), confirm: control === 'ask' };
}

async function showRun(input: RunInput, scope: RunScope, action?: string) {
  const target = input.isChatInputCommand()
    ? { id: await commandRun(input, scope, action ?? ''), page: 0, confirm: false }
    : await controlRun(scope);
  const view = await scope.runs.view({ member: scope.member, channel: scope.channel }, target.id, target.page, scope.sessionAccess);
  const { content, components } = runPanel(view, target.confirm);
  await scope.reply(content, { components });
}

async function acknowledge(input: RunInput) {
  // A public card opens a personal view. Later button clicks edit that private panel.
  if (input.isButton() && input.message.flags.has(MessageFlags.Ephemeral)) await input.deferUpdate();
  else await input.deferReply(hidden);
}

export async function interactRun(
  input: RunInput,
  swarmRuns: SwarmRuns | undefined,
  config: Config,
  sessionAccess: SessionAccess
) {
  const reply: Reply = (content, extra = {}) =>
    input.editReply({ content, allowedMentions: { parse: [] }, ...extra });
  try {
    const { runs, channel } = runChannel(input, swarmRuns, config);
    const slash = input.isChatInputCommand();
    const [, , control, run, offset, tip] = slash ? [] : input.customId.split(':');
    const scope: RunScope = { runs, member: input.user.id, channel, sessionAccess, reply, control, run, offset, tip };
    if (await formStage(input, scope)) return;
    await acknowledge(input);
    const action = slash ? input.options.getSubcommand() : control;
    if (!(await participationStage(input, scope, action))) await showRun(input, scope, action);
  } catch (error) {
    const content = error instanceof Error ? error.message : String(error);
    if (input.deferred || input.replied)
      {await reply(content, { components: [] });}
    else await input.reply({ ...hidden, content });
  }
}
