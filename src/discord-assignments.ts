import { threadIn, taskControlError } from './discord-board-interaction.js';
import { taskEnded } from './board.js';
import { selectRow, actionRow, discordButton, type ControlRows } from './components.js';
import { MessageFlags,
  type ButtonInteraction, type ChatInputCommandInteraction, type StringSelectMenuInteraction } from 'discord.js';
import type { BoardService } from './board-service.js';
import type { Config } from './config.js';

export async function interactAssignment(interaction: ChatInputCommandInteraction | ButtonInteraction | StringSelectMenuInteraction,
  board: BoardService | undefined, config: Config) {
  const actor = 'discord:'+interaction.user.id;
  let updated = false;
  try {
    const channel = threadIn(interaction.channel, config.boardForumId);
    if (!board || channel?.guildId !== config.guildId)
      {throw new Error('Open an adopted task in the configured forum');}
    if (interaction.isChatInputCommand()) await interaction.deferReply({flags:MessageFlags.Ephemeral});
    else { await interaction.deferUpdate(); updated = true; }
    const before = board.inThread(channel.id);
    if (!before?.recordAfter || before.owner !== actor) throw new Error('Only the task creator can assign it');
    const check=async()=>{
      if (!await board.postAccess(interaction.user.id,channel.id,'write')) throw new Error('The original post is unavailable');
      if (!board.boundTask(before.id, channel.id, before.recordAfter)) throw new Error('The original post is unavailable');
    };
    await check();
    const task = board.inThread(channel.id)!;
    const revision = task.assignmentRevision ?? 0;
    if (interaction.isChatInputCommand() && taskEnded(task.state)) throw new Error(`Task is ${task.state}`);
    let after = 0;
    if (!interaction.isChatInputCommand()) {
      const [, ,action,id,boundary,version,cursor] = interaction.customId.split(':');
      if (id !== task.id || boundary !== task.recordAfter || !/^\d+$/.test(version ?? '')) throw new Error('The assignment changed. Reopen /diswarm task assign.');
      if (interaction.isStringSelectMenu() && action === 'pick') {
        const target = interaction.values[0];
        if (!target) throw new Error('Select a worker or the shared pool');
        const current = await board.ownerControl(actor,interaction.id,{action:'assign',id,assignee:target==='pool'?null:target,expectedRevision:Number(version)},check);
        await interaction.editReply({content:'Assigned to '+(current.assignee ?? 'the shared pool')+'.',components:[],allowedMentions:{parse:[]}});
        return;
      }
      if (!interaction.isButton() || action !== 'page') throw new Error('Unknown assignment control');
      if (String(revision) !== version) throw new Error('The assignment changed. Reopen /diswarm task assign.');
      after = Number(cursor);
    }
    const agents = board.decisions.ownedAgents(interaction.user.id,after);
    const suffix = [task.id,task.recordAfter,revision].join(':');
    const options = [{label:'Shared pool',value:'pool',description:'Available to eligible workers'},
      {label:'Me',value:actor,description:interaction.user.id},
      ...agents.slice(0,20).map(agent=>({label:agent.name,value:'agent:'+agent.agent,description:agent.agent}))];
    const components: ControlRows = [
      selectRow('dx:assign:pick:' + suffix, 'Assign to…', options)
    ];
    const pages = [];
    if (after) pages.push({label:'First page',cursor:0});
    if (agents.length > 20) pages.push({label:'Next agents',cursor:agents[19]!.cursor});
    if (pages.length) {components.push(actionRow(...pages.map(page=>
      discordButton('dx:assign:page:'+suffix+':'+page.cursor, page.label))));}
    await interaction.editReply({content:'Current assignment · '+(task.assignee ?? 'shared pool')+
      (task.state==='claimed'?'\nThe current holder keeps its lease. The new assignment governs the next claim.':''),components,allowedMentions:{parse:[]}});
  } catch (error) {
    await taskControlError(interaction, error, updated);
  }
}
