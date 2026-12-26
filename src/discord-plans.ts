import { threadIn, taskControlError } from './discord-board-interaction.js';
import { textModal, actionRow, discordButton } from './components.js';
import { ButtonStyle, ChannelType, MessageFlags, TextInputBuilder, TextInputStyle,
  type ButtonInteraction, type ChatInputCommandInteraction, type ModalSubmitInteraction, type ThreadChannel } from 'discord.js';
import { planBytes } from './board-plans.js';
import type { BoardService } from './board-service.js';
import type { Task } from './board.js';
import { downloadBoardAttachment } from './inbound-media.js';
import { compact } from './render.js';

type PlanInput = ChatInputCommandInteraction | ButtonInteraction | ModalSubmitInteraction;
type RecordingTask = Task & { recordAfter: string };
interface PlanContext { board: BoardService; guild: string; channel: ThreadChannel; task: RecordingTask; actor: string; user: string }
type Steps = ReturnType<BoardService['plans']['preview']>['steps'];

const privateReply = { flags: MessageFlags.Ephemeral as const, allowedMentions: { parse: [] as never[] } };
const postLink = (guild: string, channel: string) => `https://discord.com/channels/${guild}/${channel}`;

async function checkAccess({ board, channel, task, user }: PlanContext, mode: 'read' | 'write') {
  if (!await board.postAccess(user, channel.id, mode)) throw new Error('This post is unavailable for that action');
  const current = board.tasks.inThread(channel.id);
  if (current?.id !== task.id || current.recordAfter !== task.recordAfter) throw new Error('The original post is no longer recording');
}

async function requireForum(channel: ThreadChannel, guild: string) {
  const parent = channel.parent ?? (channel.parentId ? await channel.client.channels.fetch(channel.parentId) : null);
  if (parent?.type !== ChannelType.GuildForum || parent.guildId !== guild) throw new Error('The configured forum is unavailable');
}

async function planContext(interaction: PlanInput, board: BoardService | undefined, guild: string, forum?: string): Promise<PlanContext> {
  const channel = threadIn(interaction.channel, forum);
  if (!board || channel?.guildId !== guild)
    {throw new Error('Use a post in the configured task forum');}
  await requireForum(channel, guild);
  const task = board.tasks.inThread(channel.id);
  if (!task?.recordAfter) throw new Error('Adopt this post as a task before using plan controls');
  return { board, guild, channel, task: { ...task, recordAfter: task.recordAfter }, actor: 'discord:' + interaction.user.id, user: interaction.user.id };
}

async function needsModal(ctx: PlanContext, interaction: ChatInputCommandInteraction) {
  const { task } = ctx;
  if (task.owner !== ctx.actor) throw new Error('Only the task creator can change prerequisites');
  await checkAccess(ctx, 'write');
  const field = new TextInputBuilder().setCustomId('needs').setLabel('Prerequisite task IDs, separated by spaces')
    .setStyle(TextInputStyle.Paragraph).setRequired(false);
  if (task.needs.length) field.setValue(task.needs.join('\n'));
  await interaction.showModal(textModal(
    `dx:plan:needs:${task.id}:${task.needsRevision ?? 0}:${task.recordAfter}`,
    'Change prerequisites',
    field
  ));
}

async function stepStatus({ board, guild }: PlanContext, interaction: ChatInputCommandInteraction, { id, position }: { id: string; position: number }) {
  const current = board.tasks.get(id);
  const description = `Task ${position} · ${current.state} · \`${current.id}\`
${current.text}` +
    (current.channel ? '\n' + postLink(guild, current.channel) : '') +
    (current.needs.length ? '\nNeeds ' + current.needs.join(', ') : '');
  await interaction.editReply({ content:compact(description),allowedMentions:{parse:[]},
    files:description.length > 1800 ? [{attachment:Buffer.from(description),name:'task.txt'}] : [] });
}

async function planStatus(ctx: PlanContext, interaction: ChatInputCommandInteraction) {
  const { board, guild, channel } = ctx;
  await checkAccess(ctx, 'read');
  const receipt = board.plans.receiptInPost(interaction.options.getString('key',true),channel.id);
  // A replayed command without the option can report undefined rather than null.
  const position = interaction.options.getInteger('position') ?? null;
  if (position !== null) {
    const step = receipt.tasks.find(t => t.position === position);
    if (!step) throw new Error('That position has no committed task');
    await stepStatus(ctx, interaction, { id: step.id, position });
    return;
  }
  const manifest = receipt.tasks.map(step => {
    const current = board.tasks.get(step.id);
    return { ...step,text:current.text,state:current.state,needs:current.needs,assignee:current.assignee,labels:current.labels,
      post:current.channel ? postLink(guild, current.channel) : undefined };
  });
  await interaction.editReply({ content:`${receipt.complete ? 'Applied' : 'Partially applied'} · ${manifest.length} tasks · ${receipt.owner}. Use position to inspect a task.`,
    files:[{attachment:Buffer.from(JSON.stringify(manifest,null,2)),name:'plan-receipt.json'}],allowedMentions:{parse:[]} });
}

function stepLine(step: Steps[number], i: number) {
  return `${i+1}. ${step.key ? '['+step.key+'] ' : ''}${step.text}` +
    (step.labels ? ' · '+Object.entries(step.labels).map(([k,v])=>k+'='+v).join(', ') : '') +
    (step.for ? ' · assigned to '+step.for : '') + (step.needs.length ? ' · needs '+step.needs.map(n => 'key' in n ? n.key : n.id).join(', ') : '');
}

async function planPreview(ctx: PlanContext, interaction: ChatInputCommandInteraction) {
  const { board, task, channel, actor } = ctx;
  const file = interaction.options.getAttachment('file',true);
  const bytes = await downloadBoardAttachment(file,planBytes);
  await checkAccess(ctx, 'write');
  board.checkOpen();
  const previous = interaction.options.getString('key');
  const name = previous ?? interaction.id;
  if (!/^\d{1,20}$/.test(name)) throw new Error('Use the numeric plan key from the original preview');
  const origin = {task:task.id,channel:channel.id,recordAfter:task.recordAfter};
  const document: unknown = JSON.parse(bytes.toString('utf8'));
  const {steps,version} = previous ? board.plans.replacePreview(actor,name,origin,document) : board.plans.preview(actor,name,origin,document);
  const graph = steps.map(stepLine);
  const heading = `Plan ${name} · ${steps.length} tasks owned by ${actor}. ` +
    (steps.length > 100 ? 'Each batch of 100 can be claimed as soon as it commits.' : 'All tasks will be created together.');
  const description = heading+'\n'+graph.join('\n');
  await interaction.editReply({content:compact(description), allowedMentions:{parse:[]},
    files:description.length > 1800 ? [{attachment:Buffer.from(graph.join('\n')),name:'plan-preview.txt'}] : [],
    components:[actionRow(discordButton(
      'dx:plan:apply:'+name+':'+version,
      'Apply plan',
      ButtonStyle.Primary
    ))]});
}

async function planCommand(ctx: PlanContext, interaction: ChatInputCommandInteraction) {
  const command = interaction.options.getSubcommand();
  if (command === 'needs') { await needsModal(ctx, interaction); return; }
  await interaction.deferReply(privateReply);
  if (command === 'plan-status') await planStatus(ctx, interaction);
  else await planPreview(ctx, interaction);
}

function currentNeedsForm(task: RecordingTask, [action, key, revision, boundary]: Array<string | undefined>) {
  return action === 'needs' && key === task.id && boundary === task.recordAfter && /^\d+$/.test(revision ?? '');
}

async function planControl(ctx: PlanContext, interaction: ButtonInteraction | ModalSubmitInteraction) {
  const { board, task, actor } = ctx;
  const [, ,action,key,revision,boundary] = interaction.customId.split(':');
  if (interaction.isButton() && action === 'apply' && key) {
    await interaction.deferUpdate();
    const receipt = await board.plans.applyDraft(actor,key,ctx.channel.id,revision ?? '');
    await interaction.editReply({content:`Applied plan ${key} · ${receipt.tasks.length} tasks. The receipt is available in this post.`,components:[],attachments:[]});
    return;
  }
  if (!interaction.isModalSubmit() || !currentNeedsForm(task, [action, key, revision, boundary])) throw new Error('This task control is out of date');
  await interaction.deferReply(privateReply);
  await checkAccess(ctx, 'write');
  const needs = interaction.fields.getTextInputValue('needs').trim().split(/\s+/).filter(Boolean);
  const updated = board.act(actor,interaction.id,{action:'needs',id:task.id,needs,expectedRevision:Number(revision)});
  await interaction.editReply({ content:`${updated.needs.length} prerequisites · ${updated.state}`,allowedMentions:{parse:[]} });
}

export async function interactPlan(interaction: PlanInput, board: BoardService | undefined, guild: string, forum?: string) {
  try {
    const ctx = await planContext(interaction, board, guild, forum);
    if (interaction.isChatInputCommand()) await planCommand(ctx, interaction);
    else await planControl(ctx, interaction);
  } catch (error) {
    await taskControlError(interaction, error, interaction.isButton() && interaction.deferred);
  }
}
