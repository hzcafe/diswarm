import { taskControlError, inBoardForum } from './discord-board-interaction.js';
import { textModal, actionRow, discordButton, textInput } from './components.js';
import { ButtonStyle, escapeMarkdown, MessageFlags, TextInputStyle,
  type ButtonInteraction, type ChatInputCommandInteraction, type ModalSubmitInteraction } from 'discord.js';
import type { BrowseRequest } from './board-browser.js';
import type { DiscordBoardReactions } from './discord-reactions.js';
import { reactionDisplay } from './board-emoji.js';
import { taskFilter } from './board-labels.js';
import type { BoardService } from './board-service.js';
import type { Task } from './board.js';
import { compact, inline } from './render.js';
export { interactTaskHistory } from './discord-task-history.js';

export const discordLabelPairs = (value: string|null) => value ? value.split(',').map(pair=>pair.trim()) : undefined;
const button = (action:string,token:string,label:string,primary=false)=>discordButton(
  'dx:browse:'+action+':'+token,
  label,
  primary ? ButtonStyle.Primary : ButtonStyle.Secondary
);

function leaseReply(task:Task, token:string) {
  const expires = task.until === null ? '' : ' · expires <t:'+Math.floor(task.until/1000)+':R>';
  return { content:'Claimed '+inline(compact(task.text,110))+' · epoch '+task.epoch+'\n'+inline(task.id)+expires,allowedMentions:{parse:[]},
    components:[actionRow(button('renew',token,'Renew'),button('release',token,'Release'),
      button('complete',token,'Complete'),button('first',token,'Open ready queue'))] };
}

type BrowserInput = ChatInputCommandInteraction|ButtonInteraction|ModalSubmitInteraction;
type Browse = { input: BrowserInput; board: BoardService; member: string; channel: string; action?: string; token?: string; mirror?: DiscordBoardReactions };
type Stage = (b: Browse) => Promise<boolean>;

async function showForm({ input, board, member, channel, action, token }: Browse): Promise<boolean> {
  if (!input.isButton() || !token) return false;
  if (action==='edit') {
    board.browser.load(member,channel,token, 'Open the label editor again.', 'editor');
    await input.showModal(textModal('dx:browse:save:'+token, 'Edit one label',
      textInput('key', 'Label key', 64),
      textInput('value', 'New value (leave blank to remove)', 256, TextInputStyle.Short).setRequired(false)));
    return true;
  }
  if (action!=='complete') return false;
  board.browser.load(member,channel,token, 'Open your ready queue again.', 'page');
  await input.showModal(textModal('dx:browse:finish:'+token, 'Complete task',
    textInput('result', 'Result (optional)', 2000, TextInputStyle.Paragraph).setRequired(false)));
  return true;
}

/** Acknowledges the interaction; true when the original message is edited in place. */
async function acknowledge({ input, action }: Browse): Promise<boolean> {
  if (input.isButton() || (input.isModalSubmit() && input.isFromMessage() && action==='finish')) {
    await input.deferUpdate();
    return true;
  }
  await input.deferReply({flags:MessageFlags.Ephemeral});
  return false;
}

function leaseAction({ input, action }: Browse) {
  if (input.isButton() && (action==='renew' || action==='release')) return action;
  return input.isModalSubmit() && action==='finish' ? 'complete' : undefined;
}

const leaseStage: Stage = async b => {
  const { input, board, member, channel, token } = b;
  const action = leaseAction(b);
  if (!token || !action) return false;
  const task = await board.browser.manageLease(member,channel,token,{request:input.id,action,
    result:input.isModalSubmit() ? input.fields.getTextInputValue('result') : undefined});
  await input.editReply(task.state==='claimed' ? leaseReply(task,token) : {
    content:inline(compact(task.text,110))+' · '+task.state,allowedMentions:{parse:[]},components:[
      actionRow(button('first',token,'Open ready queue'))]});
  return true;
};

const saveLabelStage: Stage = async ({ input, board, member, channel, action, token }) => {
  if (!input.isModalSubmit() || action!=='save' || !token) return false;
  const key = input.fields.getTextInputValue('key'); const value = input.fields.getTextInputValue('value');
  const result = await board.browser.edit(member,channel,token,{request:input.id,key,value:value || null});
  await input.editReply({content: value ? 'Saved '+inline(key+'='+result.labels[key]) : 'Removed '+inline(key),allowedMentions:{parse:[]}});
  return true;
};

function reactionEntry(input: ChatInputCommandInteraction, channel: string, mirror?: DiscordBoardReactions) {
  const entry=input.options.getInteger('entry') ?? undefined;
  const message=input.options.getString('message')?.trim();
  return () => {
    if (!message) return entry;
    if (entry!==undefined) throw new Error('Choose a Discord message or a recorded entry.');
    const parts=/^https:\/\/(?:(?:canary|ptb)\.)?discord\.com\/channels\/(\d+)\/(\d+)\/(\d+)$/.exec(message);
    if (parts && (parts[1]!==input.guildId || parts[2]!==channel)) throw new Error('Choose a message from this task post.');
    const target=mirror?.target(channel,parts?.[3] ?? message);
    if (!target) throw new Error('This message is outside the recorded discussion.');
    return target.entry;
  };
}

const reactionsStage: Stage = async ({ input, board, member, channel, mirror }) => {
  if (!input.isChatInputCommand() || input.options.getSubcommand()!=='reactions') return false;
  const result=await board.browser.reactionSummary(member,channel,reactionEntry(input, channel, mirror));
  const rows=result.reactions.map(group=>reactionDisplay(group.emoji)+' × '+group.count+(group.me?' · you':'')+' · '+group.by.join(', '));
  const title='**Reactions** · entry '+result.entry;
  const detail=rows.join('\n');
  const attached = detail.length>1750;
  await input.editReply({content:attached ? title+' · full actor list attached' : title+'\n'+(detail || 'No reactions yet.'),
    files:attached ? [{name:'reactions.txt',attachment:Buffer.from(detail)}] : [],allowedMentions:{parse:[]}});
  return true;
};

const labelsStage: Stage = async ({ input, board, member, channel }) => {
  if (!input.isChatInputCommand() || input.options.getSubcommand()!=='labels') return false;
  const editor = await board.browser.editor(member,channel,input.options.getInteger('entry') ?? undefined);
  const pairs = Object.entries(editor.before).map(([k,v])=>inline(k+'='+v)).join('\n');
  await input.editReply({content:compact(pairs) || 'This message has no labels.',components:[actionRow(button('edit',editor.token,'Edit a label'))],allowedMentions:{parse:[]}});
  return true;
};

function queryOwners(from: string[], member: string) {
  if (from.some(id=>!/^(discord:\d+|local:\d+\+[a-zA-Z0-9._-]{1,80})$/.test(id))) throw new Error('Supply exact trusted task owner IDs.');
  return [...new Set(['discord:'+member,...from])].toSorted();
}

function checkReadyQueue(after: number, state?: string) {
  if (after) throw new Error('Use Next page to continue your ready queue.');
  if (state && state!=='ready') throw new Error('The ready queue requires tasks in the ready state.');
}

function commandQuery(input: ChatInputCommandInteraction, member: string): BrowseRequest {
  const get = (name:string)=>input.options.getString(name) ?? undefined;
  const owners = queryOwners(get('from')?.trim().split(/\s+/) ?? [], member);
  const ready = input.options.getBoolean('ready') ?? false;
  const filter = taskFilter({labels:discordLabelPairs(get('labels') ?? null),state:get('state'),by:get('by'),assignee:get('for'),post:get('post')});
  const after = input.options.getInteger('after') ?? 0;
  if (ready) checkReadyQueue(after, filter.state);
  return {filter,owners,ready,after,rank:0};
}

/** The query a page control continues, or undefined once Take next has answered. */
async function controlQuery({ input, board, member, channel, action, token }: Browse): Promise<BrowseRequest | undefined> {
  if (!input.isButton() || !token) throw new Error('Unknown task browser control.');
  const view = board.browser.load(member,channel,token, 'Open your task list again.', 'page');
  const query = {...view.query};
  if (action==='take') {
    const task = await board.browser.take(member,channel,token);
    await input.editReply(leaseReply(task,token));
    return undefined;
  }
  if (action==='next' && view.next) Object.assign(query,view.next);
  else if (action==='ready' || action==='first') { query.after=0; query.rank=0; query.ready=true; }
  else if (action!=='refresh') throw new Error('This task page is unavailable.');
  return query;
}

function pageControls(query: BrowseRequest, page: { token: string; more: boolean; tasks: unknown[] }) {
  const controls = [];
  if (query.ready && page.tasks.length) controls.push(button('take',page.token,'Take next',true));
  if (!query.ready && (!query.filter.state || query.filter.state==='ready')) controls.push(button('ready',page.token,'My ready queue',true));
  if (page.more) controls.push(button('next',page.token,'Next page'));
  controls.push(button('refresh',page.token,'Refresh'));
  return controls;
}

async function showTasks({ input, board, member, channel }: Browse, query: BrowseRequest) {
  const page = await board.browser.page(member,channel,query);
  const title = query.ready ? '**Your ready queue**' : '**Task list**';
  const rows = page.tasks.map(t=>inline(compact(t.text,65))+' · '+t.state+(t.channel?' · <#'+t.channel+'>':'')+'\n'+inline(t.id));
  const info = Object.entries(query.filter.labels ?? {}).map(([k,v])=>escapeMarkdown(k+'='+v.join('|'))).join(', ');
  await input.editReply({content:[title,info && compact(info,150),...rows,rows.length ? '' : 'No matching tasks.'].filter(Boolean).join('\n'),
    components:[actionRow(...pageControls(query, page))],allowedMentions:{parse:[]}});
}

function openBrowser(input: BrowserInput, board: BoardService|undefined, forum: string|undefined, mirror?: DiscordBoardReactions): Browse {
  const channel = input.channelId;
  if (!board || !forum || !channel || !inBoardForum(input, forum)) throw new Error('Open the configured task forum.');
  const [, ,action,token] = input.isChatInputCommand() ? [] : input.customId.split(':');
  return { input, board, member: input.user.id, channel, action, token, mirror };
}

const stages: Stage[] = [leaseStage, saveLabelStage, reactionsStage, labelsStage];

export async function interactTaskBrowser(input:BrowserInput,board:BoardService|undefined,forum?:string,mirror?:DiscordBoardReactions) {
  let editing = false;
  try {
    const browse = openBrowser(input, board, forum, mirror);
    if (await showForm(browse)) return;
    editing = await acknowledge(browse);
    for (const stage of stages) if (await stage(browse)) return;
    const query = input.isChatInputCommand() ? commandQuery(input, browse.member) : await controlQuery(browse);
    if (query) await showTasks(browse, query);
  } catch (error) {
    await taskControlError(input, error, editing);
  }
}
