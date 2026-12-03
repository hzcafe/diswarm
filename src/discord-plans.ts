import { ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, MessageFlags, ModalBuilder, TextInputBuilder, TextInputStyle,
  type ButtonInteraction, type ChatInputCommandInteraction, type ModalSubmitInteraction } from 'discord.js';
import { planBytes } from './board-plans.js';
import type { BoardService } from './board-service.js';
import { downloadBoardAttachment } from './inbound-media.js';
import { compact } from './render.js';

export async function interactPlan(interaction: ChatInputCommandInteraction | ButtonInteraction | ModalSubmitInteraction,
  board: BoardService | undefined, guild: string, forum?: string) {
  const channel = interaction.channel;
  const privateReply = { flags: MessageFlags.Ephemeral as const, allowedMentions: { parse: [] as never[] } };
  const actor = 'discord:' + interaction.user.id;
  try {
    if (!board || !channel?.isThread() || channel.parentId !== forum || channel.guildId !== guild)
      throw new Error('Use a post in the configured task forum');
    const parent = channel.parent ?? await channel.client.channels.fetch(channel.parentId!);
    if (parent?.type !== ChannelType.GuildForum || parent.guildId !== guild) throw new Error('The configured forum is unavailable');
    const task = board.tasks.inThread(channel.id);
    if (!task?.recordAfter) throw new Error('Adopt this post as a task before using plan controls');
    const checkAccess = async (mode: 'read' | 'write') => {
      if (!await board.postAccess(interaction.user.id,channel.id,mode)) throw new Error('This post is unavailable for that action');
      const current = board.tasks.inThread(channel.id);
      if (current?.id !== task.id || current.recordAfter !== task.recordAfter) throw new Error('The original post is no longer recording');
    };
    if (interaction.isChatInputCommand()) {
      const command = interaction.options.getSubcommand();
      if (command === 'needs') {
        if (task.owner !== actor) throw new Error('Only the task creator can change prerequisites');
        await checkAccess('write');
        const field = new TextInputBuilder().setCustomId('needs').setLabel('Prerequisite task IDs, separated by spaces')
          .setStyle(TextInputStyle.Paragraph).setRequired(false);
        if (task.needs.length) field.setValue(task.needs.join('\n'));
        await interaction.showModal(new ModalBuilder().setTitle('Change prerequisites')
          .setCustomId(`dx:plan:needs:${task.id}:${task.needsRevision ?? 0}:${task.recordAfter}`)
          .addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(field)));
        return;
      }
      await interaction.deferReply(privateReply);
      if (command === 'plan-status') {
        await checkAccess('read');
        const name = interaction.options.getString('key',true);
        const receipt = board.plans.receiptInPost(name,channel.id);
        const position = interaction.options.getInteger('position');
        if (position !== null && position !== undefined) {
          const step = receipt.tasks.find(t => t.position === position);
          if (!step) throw new Error('That position has no committed task');
          const current = board.tasks.get(step.id);
          const description = `Task ${position} · ${current.state} · \`${current.id}\`
${current.text}` +
            (current.channel ? `
https://discord.com/channels/${guild}/${current.channel}` : '') +
            (current.needs.length ? '\nNeeds ' + current.needs.join(', ') : '');
          await interaction.editReply({ content:compact(description),allowedMentions:{parse:[]},
            files:description.length > 1800 ? [{attachment:Buffer.from(description),name:'task.txt'}] : [] });
        } else {
          const manifest = receipt.tasks.map(step => {
            const current = board.tasks.get(step.id);
            return { ...step,text:current.text,state:current.state,needs:current.needs,assignee:current.assignee,labels:current.labels,
              post:current.channel ? `https://discord.com/channels/${guild}/${current.channel}` : undefined };
          });
          await interaction.editReply({ content:`${receipt.complete ? 'Applied' : 'Partially applied'} · ${manifest.length} tasks · ${receipt.owner}. Use position to inspect a task.`,
            files:[{attachment:Buffer.from(JSON.stringify(manifest,null,2)),name:'plan-receipt.json'}],allowedMentions:{parse:[]} });
        }
        return;
      }
      const file = interaction.options.getAttachment('file',true);
      const bytes = await downloadBoardAttachment(file,planBytes);
      await checkAccess('write');
      board.checkOpen();
      const previous = interaction.options.getString('key');
      const name = previous ?? interaction.id;
      if (!/^\d{1,20}$/.test(name)) throw new Error('Use the numeric plan key from the original preview');
      const {steps,version} = board.plans.preview(actor,name,{task:task.id,channel:channel.id,recordAfter:task.recordAfter},JSON.parse(bytes.toString('utf8')),Boolean(previous));
      const graph = steps.map((step,i) => `${i+1}. ${step.key ? '['+step.key+'] ' : ''}${step.text}` +
        (step.labels ? ' · '+Object.entries(step.labels).map(([k,v])=>k+'='+v).join(', ') : '') +
        (step.for ? ' · assigned to '+step.for : '') + (step.needs.length ? ' · needs '+step.needs.map(n => 'key' in n ? n.key : n.id).join(', ') : ''));
      const heading = `Plan ${name} · ${steps.length} tasks owned by ${actor}. ` +
        (steps.length > 100 ? 'Each batch of 100 can be claimed as soon as it commits.' : 'All tasks will be created together.');
      const description = heading+'\n'+graph.join('\n');
      await interaction.editReply({content:compact(description), allowedMentions:{parse:[]},
        files:description.length > 1800 ? [{attachment:Buffer.from(graph.join('\n')),name:'plan-preview.txt'}] : [],
        components:[new ActionRowBuilder<ButtonBuilder>().addComponents(new ButtonBuilder().setCustomId('dx:plan:apply:'+name+':'+version)
          .setLabel('Apply plan').setStyle(ButtonStyle.Primary))]});
      return;
    }
    const [, ,action,key,revision,boundary] = interaction.customId.split(':');
    if (interaction.isButton() && action === 'apply' && key) {
      await interaction.deferUpdate();
      const receipt = await board.plans.applyDraft(actor,key,channel.id,revision ?? '');
      await interaction.editReply({content:`Applied plan ${key} · ${receipt.tasks.length} tasks. The receipt is available in this post.`,components:[],attachments:[]});
      return;
    }
    if (!interaction.isModalSubmit() || action !== 'needs' || key !== task.id || boundary !== task.recordAfter || !/^\d+$/.test(revision ?? ''))
      throw new Error('This task control is out of date');
    await interaction.deferReply(privateReply);
    await checkAccess('write');
    const needs = interaction.fields.getTextInputValue('needs').trim().split(/\s+/).filter(Boolean);
    const updated = board.act(actor,interaction.id,{action:'needs',id:task.id,needs,expectedRevision:Number(revision)});
    await interaction.editReply({ content:`${updated.needs.length} prerequisites · ${updated.state}`,allowedMentions:{parse:[]} });
  } catch (error) {
    const content = compact(error instanceof Error ? error.message : String(error));
    if (interaction.isButton() && interaction.deferred) await interaction.followUp({content,...privateReply});
    else if (interaction.deferred) await interaction.editReply({content,allowedMentions:{parse:[]}});
    else await interaction.reply({content,...privateReply});
  }
}
