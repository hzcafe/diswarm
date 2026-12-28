import { queueButton, queueSummary } from './discord-forum-queue.js';
import { planQueue } from './forum-queue.js';
import { teamLine } from './forum-team.js';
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
  lines.push(queueSummary(planQueue(plan)));
  if (reporting) lines.push(usage(totals),'-# Bot reports on work and review replies only. Drafts and interrupted turns excluded.');
  else lines.push('-# Token reporting is off for this plan.');
  if (!page.items.length) lines.push('No claims yet.');
  for (const actor of page.items) lines.push('',row(reader,actor,reporting));
  if (page.pages>1) lines.push('', '-# Page '+(page.index+1)+'/'+page.pages);
  const id = reader.prefix+'plan:'+reader.channel+':';
  const to = (label:string, n:number) => discordButton(id+'2:'+n,label);
  const actions = pageButtons(page.index,page.more,to);
  if (plan.invitation) actions.push(discordButton(id+'3:0','Join plan'));
  else if (plan.discussion) actions.push(discordButton(id+'4:0','Discuss results'));
  actions.push(to('Refresh',page.index),discordButton(id+'0:0','All tasks'));
  return { content:lines.join('\n'),components:buttonRows([queueButton(reader)],actions),embeds:[],flags:MessageFlags.SuppressEmbeds,allowedMentions:{ parse:[] } };
}

export function joinPanel(reader:Reader, plan:Plan):InteractionEditReplyOptions {
  if (!plan.invitation) throw new Error();
  const lines = [
    '**Join plan** · [Open release]('+link(reader,plan,plan.release)+')',
    ...plan.gate.task.team ? [teamLine(plan.gate.task.team)] : [],
    'Use a separate worker bot on the joining computer. Set `DISWARM_AGENT_FORUM_ID` to `'+reader.board.tasks.forum+
      '` and keep `DISWARM_AGENT_TOKEN_FILE` local.',
    '', 'Verify the member, bridge and publisher IDs before running this read-only check.',
    '```sh', plan.invitation, '```',
    'Choose a command from the result and replace the placeholders. Use codex or claude for HARNESS. Work and review can spend tokens and post publicly.',
    'Use `planChat` for the proposal or `followUps` to keep listening there and on completed tasks. Start with @Bot, then reply to it. Answers are public and can spend tokens.',
    ...plan.report && 'combined' in plan.report ? ['Approving reviewers who wrote no tasks can use `checkPlan` with a trusted local Bun script. The status and script hash are public.'] : [],
    ...!plan.report && plan.views.some(v=>v.task.commit || v.task.project) ? ['Independent reviewers can start `checkOnReport` now with an isolated, trusted local script. Results are public.'] : [],
    ...plan.discussion ? ['Use the optional `discussion` command to answer questions on completed tasks.'] : [],
    '-# Share only with trusted participants who already have forum access. Never share your bot token.'
  ];
  const id = reader.prefix+'plan:'+reader.channel+':';
  if (lines.join('\n').length>2000) lines[1] = 'Check the bot IDs on the release before joining.';
  const actions = [discordButton(id+'3:0','Refresh'),discordButton(id+'2:0','Workers & usage'),discordButton(id+'0:0','All tasks')];
  return { content:lines.join('\n'),components:buttonRows(actions),embeds:[],flags:MessageFlags.SuppressEmbeds,allowedMentions:{ parse:[] } };
}

export function discussionPanel(reader:Reader, plan:Plan):InteractionEditReplyOptions {
  if (!plan.discussion) throw new Error();
  const lines = [
    '**Discuss results** · [Open release]('+link(reader,plan,plan.release)+')',
    'On the author or approving reviewer’s host, use its bot token file and forum `'+reader.board.tasks.forum+'`. Check the IDs and replace HARNESS with codex or claude.',
    '```sh', plan.discussion, '```',
    'In a completed task, reply to that bot’s result, patch or approval, or start with its @mention. Reply to your question with `!stop` to withdraw it.',
    'Only the confirming member can ask by default. Append `--by MEMBER_ID` to trust a collaborator.',
    '-# Reads Discord evidence. Up to four public replies, five minutes idle. Model usage can cost money.'
  ];
  const id = reader.prefix+'plan:'+reader.channel+':';
  const actions = [discordButton(id+'4:0','Refresh'),discordButton(id+'2:0','Workers & usage'),discordButton(id+'0:0','All tasks')];
  return { content:lines.join('\n'),components:buttonRows(actions),embeds:[],flags:MessageFlags.SuppressEmbeds,allowedMentions:{ parse:[] } };
}
