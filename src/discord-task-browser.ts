import { threadIn, taskControlError, deferPanel, inBoardForum } from './discord-board-interaction.js';
import { textModal, actionRow, discordButton, entryDetail, textInput } from './components.js';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, escapeMarkdown, MessageFlags, TextInputStyle,
  type ButtonInteraction, type ChatInputCommandInteraction, type ModalSubmitInteraction } from 'discord.js';
import type { BrowseRequest } from './board-browser.js';
import type { DiscordBoardReactions } from './discord-reactions.js';
import { reactionDisplay } from './board-emoji.js';
import { taskFilter } from './board-labels.js';
import type { BoardService } from './board-service.js';
import { isBoardReply, type BoardHistoryEntry, type Task } from './board.js';
import { compact, inline } from './render.js';
import { correctionLink } from './discord-reply-corrections.js';

function historyDetail(entry: BoardHistoryEntry): string {
  switch (entry.type) {
    case 'message.replied':
    case 'message.edited':
      return [
        entry.type === 'message.edited' && entry.revises ? 'Revision of #' + entry.revises : '',
        entry.text,
        ...(entry.files ?? []).map((file) => file.name + ' · SHA-256 ' + file.hash)
      ]
        .filter(Boolean)
        .join('\n');
    case 'message.posted':
      return entry.text;
    case 'message.deleted':
      return entry.source ? 'Message ' + entry.source.message : 'Reply #' + entry.revises + ' was withdrawn.';
    case 'message.labeled':
      return [
        'Entry #' + entry.entry,
        ...Object.entries(entry.changes).map(([k, v]) => (v === null ? 'Removed ' + k : k + '=' + v))
      ].join(' · ');
    case 'message.reacted':
      return (entry.change.on ? 'Added ' : 'Removed ') + reactionDisplay(entry.change.emoji) + ' on #' + entry.entry;
    case 'task.created':
    case 'task.needs_changed':
      return entry.needs.length ? 'Prerequisites ' + entry.needs.join(', ') : 'No prerequisites';
    case 'task.assigned':
      return entry.assignee ?? 'Shared pool';
    case 'task.blocked':
      return entry.question;
    case 'task.completed':
      return entry.result;
    case 'task.failed':
    case 'task.canceled':
      return entry.reason;
    case 'task.renewed':
    case 'task.claimed':
      return 'Lease until ' + new Date(entry.until).toISOString();
    case 'task.reopened':
    case 'task.unblocked':
      return entry.state ?? '';
    default:
      entry.type satisfies 'thread.linked' | 'thread.unlinked' | 'task.ready' | 'task.released' | 'task.expired';
      return '';
  }
}

export async function interactTaskHistory(
  input: ChatInputCommandInteraction | ButtonInteraction,
  board: BoardService | undefined,
  forum?: string
) {
  await deferPanel(input);
  try {
    if (!board || !threadIn(input.channel, forum))
      {throw new Error('Open history in a task post.');}
    const [, , id, boundary, cursor] = input.isButton() ? input.customId.split(':') : [];
    if (input.isButton() && (!id || !boundary || !cursor)) throw new Error('Open task history again.');
    const selected = input.isChatInputCommand() ? input.options.getInteger('entry') : null;
    if (selected !== null && (!Number.isSafeInteger(selected) || selected < 1 || selected >= Number.MAX_SAFE_INTEGER))
      {throw new Error('Supply a recorded entry number from this post.');}
    const page = await board.postHistory(
      input.user.id,
      input.channelId!,
      id,
      boundary,
      selected !== null ? selected + 1 : cursor ? Number(cursor) : undefined
    );
    if (selected !== null) {
      const entry = page.entries[0];
      if (entry?.seq !== selected) throw new Error('That entry is unavailable in this task post.');
      const header = `**Entry #${selected}** · ${entry.type} · ${inline(entry.actor)} · <t:${Math.floor(entry.at / 1000)}:f>`;
      await input.editReply({
        ...entryDetail(header, historyDetail(entry), 'entry', selected),
        components: entry.actor==='discord:'+input.user.id && isBoardReply(entry)
          ? await correctionLink(board,input.user.id,{task:page.id,entry:entry.revises ?? selected,channel:input.channelId!,boundary:page.boundary},selected)
          : [],
        allowedMentions: { parse: [] }
      });
      return;
    }
    const rows = page.entries.map((entry) => {
      const label = entry.type.replace(/^(?:task|message|thread)\./, '').replaceAll('_', ' ');
      const detail = historyDetail(entry);
      return (
        '#' +
        entry.seq +
        ' · ' +
        label +
        ' · ' +
        inline(compact(entry.actor, 48)) +
        ' · <t:' +
        Math.floor(entry.at / 1000) +
        ':R>' +
        (detail ? '\n' + inline(compact(String(detail).replace(/\s+/g, ' '), 115)) : '')
      );
    });
    const nav = new ActionRowBuilder<ButtonBuilder>();
    const go = (label: string, before: number) =>
      discordButton(['dx', 'history', page.id, page.boundary, before].join(':'), label);
    if (page.older) nav.addComponents(go('Older', page.entries.at(-1)!.seq));
    if (cursor && Number(cursor) !== Number.MAX_SAFE_INTEGER) nav.addComponents(go('Latest', Number.MAX_SAFE_INTEGER));
    await input.editReply({
      content: '**Task history**\n' + (rows.join('\n') || 'No entries on this page.'),
      components: nav.components.length ? [nav] : [],
      allowedMentions: { parse: [] }
    });
  } catch (error) {
    await input.editReply({ content: (error as Error).message, components: [], allowedMentions: { parse: [] } });
  }
}


export const discordLabelPairs = (value: string|null) => value ? value.split(',').map(pair=>pair.trim()) : undefined;
const button = (action:string,token:string,label:string,primary=false)=>discordButton(
  'dx:browse:'+action+':'+token,
  label,
  primary ? ButtonStyle.Primary : ButtonStyle.Secondary
);

function leaseReply(task:Task, token:string) {
  return { content:'Claimed '+inline(compact(task.text,110))+' · epoch '+task.epoch+'\n'+inline(task.id)+
    ' · expires <t:'+Math.floor(task.until!/1000)+':R>',allowedMentions:{parse:[]},
    components:[actionRow(button('renew',token,'Renew'),button('release',token,'Release'),
      button('complete',token,'Complete'),button('first',token,'Open ready queue'))] };
}

export async function interactTaskBrowser(input:ChatInputCommandInteraction|ButtonInteraction|ModalSubmitInteraction,board:BoardService|undefined,forum?:string,mirror?:DiscordBoardReactions) {
  const member = input.user.id; const channel = input.channelId!;
  let editing = false;
  try {
    if (!board || !forum || !inBoardForum(input, forum)) throw new Error('Open the configured task forum.');
    const [, ,action,token] = input.isChatInputCommand() ? [] : input.customId.split(':');
    if (input.isButton() && action==='edit' && token) {
      board.browser.load(member,channel,token, 'Open the label editor again.', 'editor');
      await input.showModal(textModal('dx:browse:save:'+token, 'Edit one label',
        textInput('key', 'Label key', 64),
        textInput('value', 'New value (leave blank to remove)', 256).setRequired(false)));
      return;
    }
    if (input.isButton() && action==='complete' && token) {
      board.browser.load(member,channel,token, 'Open your ready queue again.', 'page');
      await input.showModal(textModal('dx:browse:finish:'+token, 'Complete task',
        textInput('result', 'Result (optional)', 2000, TextInputStyle.Paragraph).setRequired(false)));
      return;
    }
    if (input.isButton() || (input.isModalSubmit() && input.isFromMessage() && action==='finish')) {
      await input.deferUpdate();
      editing = true;
    }
    else await input.deferReply({flags:MessageFlags.Ephemeral});
    if (token && ((input.isButton() && (action==='renew' || action==='release')) || (input.isModalSubmit() && action==='finish'))) {
      const task = await board.browser.manageLease(member,channel,token,{request:input.id,action:action==='finish' ? 'complete' : action,
        result:input.isModalSubmit() ? input.fields.getTextInputValue('result') : undefined});
      await input.editReply(task.state==='claimed' ? leaseReply(task,token) : {
        content:inline(compact(task.text,110))+' · '+task.state,allowedMentions:{parse:[]},components:[
          actionRow(button('first',token,'Open ready queue'))]});
      return;
    }
    if (input.isModalSubmit() && action==='save' && token) {
      const key = input.fields.getTextInputValue('key'); const value = input.fields.getTextInputValue('value');
      const result = await board.browser.edit(member,channel,token,{request:input.id,key,value:value || null});
      await input.editReply({content: value ? 'Saved '+inline(key+'='+result.labels[key]) : 'Removed '+inline(key),allowedMentions:{parse:[]}});
      return;
    }
    if (input.isChatInputCommand() && input.options.getSubcommand()==='reactions') {
      const entry=input.options.getInteger('entry') ?? undefined;
      const message=input.options.getString('message')?.trim();
      const result=await board.browser.reactionSummary(member,channel,()=>{
        if (!message) return entry;
        if (entry!==undefined) throw new Error('Choose a Discord message or a recorded entry.');
        const parts=/^https:\/\/(?:(?:canary|ptb)\.)?discord\.com\/channels\/(\d+)\/(\d+)\/(\d+)$/.exec(message);
        if (parts && (parts[1]!==input.guildId || parts[2]!==channel)) throw new Error('Choose a message from this task post.');
        const target=mirror?.target(channel,parts?.[3] ?? message);
        if (!target) throw new Error('This message is outside the recorded discussion.');
        return target.entry;
      });
      const rows=result.reactions.map(group=>reactionDisplay(group.emoji)+' × '+group.count+(group.me?' · you':'')+' · '+group.by.join(', '));
      const title='**Reactions** · entry '+result.entry;
      const detail=rows.join('\n');
      await input.editReply({content:detail.length>1750 ? title+' · full actor list attached' : title+'\n'+(detail || 'No reactions yet.'),
        files:detail.length>1750 ? [{name:'reactions.txt',attachment:Buffer.from(detail)}] : [],allowedMentions:{parse:[]}});
      return;
    }
    if (input.isChatInputCommand() && input.options.getSubcommand()==='labels') {
      const editor = await board.browser.editor(member,channel,input.options.getInteger('entry') ?? undefined);
      const pairs = Object.entries(editor.before).map(([k,v])=>inline(k+'='+v)).join('\n');
      await input.editReply({content:compact(pairs) || 'This message has no labels.',components:[actionRow(button('edit',editor.token,'Edit a label'))],allowedMentions:{parse:[]}});
      return;
    }
    let query: BrowseRequest;
    if (input.isChatInputCommand()) {
      const get = (name:string)=>input.options.getString(name) ?? undefined;
      const from = get('from')?.trim().split(/\s+/) ?? [];
      if (from.some(id=>!/^(discord:\d+|local:\d+\+[a-zA-Z0-9._-]{1,80})$/.test(id))) throw new Error('Supply exact trusted task owner IDs.');
      const owners = [...new Set(['discord:'+member,...from])].sort();
      const ready = input.options.getBoolean('ready') ?? false;
      const filter = taskFilter({labels:discordLabelPairs(get('labels') ?? null),state:get('state'),by:get('by'),assignee:get('for'),post:get('post')});
      const after = input.options.getInteger('after') ?? 0;
      if (ready && after) throw new Error('Use Next page to continue your ready queue.');
      if (ready && filter.state && filter.state!=='ready') throw new Error('The ready queue requires tasks in the ready state.');
      query = {filter,owners,ready,after,rank:0};
    } else {
      if (!input.isButton() || !token) throw new Error('Unknown task browser control.');
      const view = board.browser.load(member,channel,token, 'Open your task list again.', 'page');
      query = {...view.query};
      if (action==='take') {
        const task = await board.browser.take(member,channel,token);
        await input.editReply(leaseReply(task,token));
        return;
      }
      if (action==='next' && view.next) Object.assign(query,view.next);
      else if (action==='ready' || action==='first') { query.after=0; query.rank=0; query.ready=true; }
      else if (action!=='refresh') throw new Error('This task page is unavailable.');
    }
    const page = await board.browser.page(member,channel,query);
    const title = query.ready ? '**Your ready queue**' : '**Task list**';
    const rows = page.tasks.map(t=>inline(compact(t.text,65))+' · '+t.state+(t.channel?' · <#'+t.channel+'>':'')+'\n'+inline(t.id));
    const controls = [];
    if (query.ready && page.tasks.length) controls.push(button('take',page.token,'Take next',true));
    if (!query.ready && (!query.filter.state || query.filter.state==='ready')) controls.push(button('ready',page.token,'My ready queue',true));
    if (page.more) controls.push(button('next',page.token,'Next page'));
    controls.push(button('refresh',page.token,'Refresh'));
    const info = Object.entries(query.filter.labels ?? {}).map(([k,v])=>escapeMarkdown(k+'='+v.join('|'))).join(', ');
    await input.editReply({content:[title,info && compact(info,150),...rows,rows.length ? '' : 'No matching tasks.'].filter(Boolean).join('\n'),
      components:[actionRow(...controls)],allowedMentions:{parse:[]}});
  } catch (error) {
    await taskControlError(input, error, editing);
  }
}
