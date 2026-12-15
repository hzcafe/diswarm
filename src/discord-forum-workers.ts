import { MessageFlags, type InteractionEditReplyOptions } from 'discord.js';
import { buttonRows, discordButton, pageButtons } from './components.js';
import { link, type Reader } from './discord-forum-inbox.js';
import type { Plan } from './discord-forum-stop.js';
import { postedAt } from './forum-deadline.js';
import { workers } from './forum-workers.js';
import { pageOf } from './pagination.js';

type Snapshot = ReturnType<typeof workers>;
type Actor = Snapshot['participants'][number];
const age = (id:string) => '<t:' + Math.floor(postedAt(id)/1000) + ':R>';
const number = (n:number) => n.toLocaleString('en-US');

function usage({ tokens, turns, measured, missing, lastSample }: Snapshot['totals']) {
  const parts = [tokens === undefined ? 'No measurements' : number(tokens)+' tokens'];
  if (turns > measured) parts.push(measured+'/'+turns+' turns measured');
  if (missing) parts.push(missing===1 ? '1 unmetered reply' : missing+' unmetered replies');
  if (lastSample) parts.push('sample '+age(lastSample));
  return parts.join(' · ');
}

function row(reader:Reader, actor:Actor, reporting:boolean) {
  const { id, claims, work, reviews, held, awaiting, blocked, latest, codex, claude } = actor;
  const status = ['<@'+id+'>'];
  if (held) status.push(held+' held');
  if (awaiting) status.push(awaiting+' awaiting review');
  if (blocked) status.push(blocked+' blocked');
  if (latest) status.push('[Latest]('+link(reader,latest,latest.message)+') '+age(latest.message));
  const detail = ['Claims '+claims, 'Work replies '+work, 'Review replies '+reviews];
  if (codex) detail.push('Codex '+number(codex));
  if (claude) detail.push('Claude Code '+number(claude));
  const lines = [status.join(' · '),'-# '+detail.join(' · ')];
  if (reporting && actor.replies) lines.push('-# '+usage(actor));
  return lines.join('\n');
}

export function workerPanel(reader:Reader, plan:Plan, index:number):InteractionEditReplyOptions {
  const { participants, totals, reporting } = workers(plan.views);
  const page = pageOf(participants,4,index);
  const lines = ['**Workers & usage** · '+participants.length+' participants'];
  if (reporting) lines.push(usage(totals),'-# Bot reports on work and review replies only. Drafts and interrupted turns excluded.');
  else lines.push('-# Token reporting is off for this plan.');
  if (!page.items.length) lines.push('No claims yet.');
  for (const actor of page.items) lines.push('',row(reader,actor,reporting));
  if (page.pages>1) lines.push('', '-# Page '+(page.index+1)+'/'+page.pages);
  const id = reader.prefix+'plan:'+reader.channel+':';
  const to = (label:string, n:number) => discordButton(id+'2:'+n,label);
  const actions = pageButtons(page.index,page.more,to);
  actions.push(to('Refresh',page.index),discordButton(id+'0:0','All tasks'));
  return { content:lines.join('\n'),components:buttonRows(actions),embeds:[],flags:MessageFlags.SuppressEmbeds,allowedMentions:{ parse:[] } };
}
