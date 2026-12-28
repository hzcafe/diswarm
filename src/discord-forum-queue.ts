import { ButtonBuilder, ButtonStyle, MessageFlags, type InteractionEditReplyOptions } from 'discord.js';
import { buttonRows, discordButton, displayText, pageButtons } from './components.js';
import { guideButtons } from './discord-forum-guidance.js';
import { link, type Reader } from './discord-forum-inbox.js';
import { manageButtons } from './discord-forum-manage.js';
import type { Plan } from './discord-forum-stop.js';
import { taskDestination, taskPeople } from './discord-forum-tasks.js';
import { filters, lane, planQueue, type QueueFilter, type QueueItem } from './forum-queue.js';
import { pageOf } from './pagination.js';

type Context = Parameters<typeof manageButtons>[0];
type Queue = ReturnType<typeof planQueue>;
const labels = {all:'All',ready:'Ready',review:'Review',claimed:'Claimed',waiting:'Waiting'};
const states = {
  evidence:'Check evidence', ready:'Ready', review:'In review', claimed:'Claimed', question:'Question', held:'On hold', failed:'Failed',
  archived:'Archived', prerequisite:'Waiting for prerequisites', stranded:'Prerequisite cancelled', paused:'Pickup paused'
};
const age = (ms:number)=>'<t:'+Math.floor(ms/1000)+':R>';

export function queueControl(key:string,channel:string|null) {
  const match = /^plan-queue:(\d+):([a-z]+):(\d{1,9})$/.exec(key);
  const filter = filters.find(id=>id===match?.[2]);
  if (!match || match[1]!==channel || !filter) return null;
  return {queue:filter,page:Number(match[3])};
}

function button(reader:Reader, filter:QueueFilter, page:number, label:string) {
  return discordButton(reader.prefix+'plan-queue:'+reader.channel+':'+filter+':'+page,label);
}

export function queueButton(reader:Reader) {
  return button(reader,'all',0,'Work queue');
}

export function queueSummary({items,counts}:Queue) {
  return (['ready','review'] as const).map(key=>{
    const first = items.find(item=>item.state===key)?.since;
    return labels[key]+' '+counts[key]+(first?' · oldest '+age(first):'');
  }).join('  /  ');
}

function entry(plan:Plan, reader:Reader, item:QueueItem, steps:Map<string,number>) {
  const {number,state,since} = item;
  const view = plan.views[number-1];
  if (!view || item.post!==view.thread.id) throw new Error('Refresh the plan.');
  const title = displayText(view.thread.name,72).toWellFormed();
  const lines = ['**'+number+' · '+states[state]+'** · '+title];
  const details = taskPeople(view,steps);
  if (since!==undefined) details.unshift('Since '+age(since));
  if (details.length) lines.push('-# '+details.join(' · '));
  const url = link(reader,item,taskDestination(view.task));
  const jump = new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Open '+number).setURL(url);
  return {view,number,jump,lines};
}

export function queuePanel(ctx:Context, plan:Plan, filter:QueueFilter, index:number):InteractionEditReplyOptions {
  const {reader} = ctx;
  const {items,counts,publishingSince} = planQueue(plan);
  const steps = new Map(plan.views.map((view,i)=>[view.thread.id,i+1]));
  const selected = filter==='all' ? items : items.filter(item=>lane(item)===filter);
  const page = pageOf(selected,3,index);
  const targets = page.items.map(item=>entry(plan,reader,item,steps));
  const lines = ['**Work queue** · '+labels[filter]+' ('+selected.length+') · Oldest first',
    '-# Times from Discord controls and lease expiry. Tool wait is unreported.'];
  if (publishingSince) lines.push('Waiting for the publisher since '+age(publishingSince)+'.');
  if (!targets.length) lines.push('No tasks in this view.');
  for (const target of targets) lines.push('',...target.lines);
  if (page.pages>1) lines.push('', '-# Page '+(page.index+1)+'/'+page.pages);
  const choose = filters.map(key=>button(reader,key,0,labels[key]+' '+counts[key]).setStyle(key===filter ? ButtonStyle.Primary : ButtonStyle.Secondary));
  const actions = pageButtons(page.index,page.more,(label,n)=>button(reader,filter,n,label));
  const planId = reader.prefix+'plan:'+reader.channel+':';
  actions.push(button(reader,filter,page.index,'Refresh'),discordButton(planId+'2:0','Workers & usage'),discordButton(planId+'0:0','All tasks'));
  return {content:lines.join('\n'),components:buttonRows(choose,targets.map(t=>t.jump),manageButtons(ctx,plan,targets),guideButtons(ctx,plan,targets),actions),
    embeds:[],flags:MessageFlags.SuppressEmbeds,allowedMentions:{parse:[]}};
}
