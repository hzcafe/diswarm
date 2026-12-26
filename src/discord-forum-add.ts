import { workerHint } from './forum-team.js';
import { ButtonStyle, MessageFlags, Routes, TextInputStyle, codeBlock, type InteractionEditReplyOptions } from 'discord.js';
import { buttonRows, discordButton, textInput, textModal } from './components.js';
import { sha256Json } from './digest.js';
import type { PanelInput } from './discord-board-interaction.js';
import { access, canPublish, current, deliveries, link, type Reader } from './discord-forum-inbox.js';
import type { Plan } from './discord-forum-stop.js';
import { additionBody, briefLimit, taskLimit, type FollowUp } from './forum-additions.js';
import { planProgress } from './forum-plan-scope.js';
import { taskKind } from './forum-publication.js';
import { discordId } from './forum-task.js';

type Context = { reader:Reader; agent:{me:string}; memberVersion:number };
export type AddDraft = {
  kind:'forumAdd'; post:string; release:string; receipt:string; publisher:string; after:string;
  memberVersion:number; bot:string; initial:'text'|'code'; task?:FollowUp; numbers?:string; digest?:string;
};
const unavailable = 'Refresh the proposal to add a task.';

export function addControl(input:PanelInput, key:string) {
  const parts = /^add-task:(write|check|send):([a-f0-9-]{36})$/.exec(key);
  if (!parts?.[1] || !parts[2]) return undefined;
  const valid = parts[1]==='check' ? input.isModalSubmit() && input.isFromMessage() : input.isButton();
  if (!valid || input.isChatInputCommand() || !input.message?.flags.has(MessageFlags.Ephemeral)) return null;
  return { action:parts[1],token:parts[2] };
}

export type AddControl = NonNullable<ReturnType<typeof addControl>>;

function canAdd(plan:Plan) {
  const meta = plan.gate.thread.thread_metadata;
  return !plan.report && !plan.stopped && !plan.extra?.pending && !meta?.archived && !meta?.locked &&
    plan.views.length<taskLimit && !planProgress(plan).terminal;
}

function save(reader:Reader, draft:AddDraft) {
  return reader.board.browser.save(reader.owner,reader.channel,draft);
}

export function addButton({ reader,agent,memberVersion }:Context, plan:Plan) {
  if (!plan.extra || !plan.proposalReceipt || !canAdd(plan) || !canPublish(reader,plan.publisher) ||
      plan.gate.task.stopVia!==agent.me || plan.operator!==reader.owner) return undefined;
  const first = plan.views[0];
  if (!first) return undefined;
  const token = save(reader,{ kind:'forumAdd', post:plan.post, release:plan.release, receipt:plan.proposalReceipt,
    publisher:plan.publisher, after:plan.extra.after, memberVersion, bot:agent.me, initial:taskKind(first.task) });
  return discordButton(reader.prefix+'add-task:write:'+token,'Add task');
}

function load(reader:Reader, token:string) {
  const draft = reader.board.browser.load(reader.owner,reader.channel,token,unavailable,'forumAdd');
  current(reader,draft);
  if (!canPublish(reader,draft.publisher)) throw new Error();
  return draft;
}

export async function composeTask(input:PanelInput, reader:Reader, token:string) {
  if (!input.isButton()) throw new Error();
  try {
    const draft = load(reader,token);
    await access(reader,draft,draft.after);
    const brief = textInput('brief','Task brief (first line becomes the title)',briefLimit,TextInputStyle.Paragraph);
    const kind = textInput('kind','Task type from this plan (code or text)',4).setValue(draft.task?.kind ?? draft.initial);
    const needs = textInput('needs','Wait for task numbers, e.g. 1, 3',100,TextInputStyle.Short,false);
    const assignee = textInput('assignee','Assign to a worker bot ID',20,TextInputStyle.Short,false);
    if (draft.task) brief.setValue(draft.task.text);
    if (draft.numbers) needs.setValue(draft.numbers);
    if (draft.task?.assignee) assignee.setValue(draft.task.assignee);
    await input.showModal(textModal(reader.prefix+'add-task:check:'+token,'Add a task',brief,kind,needs,assignee));
  } catch {
    await input.reply({content:unavailable,flags:MessageFlags.Ephemeral});
  }
}

function panel(reader:Reader, content:string, actions:Array<ReturnType<typeof discordButton>>=[]):InteractionEditReplyOptions {
  const back = discordButton(reader.prefix+'plan:'+reader.channel+':0:0','Back to plan');
  return { content,components:buttonRows([...actions,back]),embeds:[],flags:MessageFlags.SuppressEmbeds,allowedMentions:{parse:[]} };
}

function request(input:PanelInput, plan:Plan) {
  if (!input.isModalSubmit()) throw new Error();
  const field = (name:string)=>input.fields.getTextInputValue(name).trim();
  const text = field('brief'); const kind = field('kind').toLowerCase(); const numbers = field('needs');
  if ((kind!=='text' && kind!=='code') || !plan.views.some(v=>taskKind(v.task)===kind)) throw new Error();
  const assignee = field('assignee') ? discordId(field('assignee')) : undefined;
  if (assignee && [plan.gate.task.stopVia,plan.operator,plan.publisher].includes(assignee)) throw new Error();
  const needs = numbers ? numbers.split(',').map(n=>{
    const view = plan.views[Number(n)-1];
    if (!view || !/^[1-9]\d*$/.test(n.trim()) || view.task.state==='cancelled') throw new Error();
    return view.thread.id;
  }) : [];
  const task:FollowUp = { text,kind,needs,assignee };
  return { numbers,task };
}

function body(plan:Plan, draft:AddDraft) {
  if (!draft.task || !plan.extra) throw new Error();
  return additionBody(plan.gate,plan.extra.ids,draft.after,draft.task);
}

function preview(reader:Reader, draft:AddDraft, plan:Plan, input:PanelInput) {
  const next = { ...draft,...request(input,plan) };
  const { task } = next;
  const { digest } = body(plan,next);
  const token = save(reader,{ ...next,digest });
  const worker = task.assignee ? '<@'+task.assignee+'>' : 'Open to workers';
  const needs = task.needs.length ? ' · after '+task.needs.map(id=>'<#'+id+'>').join(' ') : '';
  const lines = ['**Add '+task.kind+' task** · '+worker+needs,codeBlock(task.text),
    'Post publicly as <@'+reader.owner+'> in <#'+plan.post+'>. <@'+plan.publisher+'> will create one task post. Workers can spend tokens under the current plan.'];
  if (plan.gate.task.deadline) lines.push('Ends <t:'+Math.floor(plan.gate.task.deadline/1000)+':R>.');
  if (plan.gate.task.usage) lines.push('Token counts are public.');
  const content = lines.join('\n');
  if (content.length>2000) throw new Error();
  return panel(reader,content,[discordButton(reader.prefix+'add-task:send:'+token,'Confirm task',ButtonStyle.Primary),
    discordButton(reader.prefix+'add-task:write:'+token,'Edit')]);
}

function origin(ctx:Context, plan:Plan, draft:AddDraft) {
  if (!plan.extra || plan.proposalReceipt!==draft.receipt || plan.release!==draft.release || plan.post!==draft.post ||
      ctx.agent.me!==draft.bot || plan.publisher!==draft.publisher || plan.operator!==ctx.reader.owner ||
      plan.gate.task.stopVia!==draft.bot) throw new Error();
  return plan.extra;
}

async function checked(ctx:Context, plan:Plan, draft:AddDraft) {
  const extra = origin(ctx,plan,draft);
  await access(ctx.reader,draft,draft.after);
  const existing = extra.requests.get(draft.after);
  if (existing && existing.digest===draft.digest) return existing.id;
  if (!canAdd(plan) || extra.after!==draft.after) throw new Error();
  if (draft.task && body(plan,draft).digest!==draft.digest) throw new Error();
  if (draft.task?.needs.some(id=>!plan.views.some(view=>view.thread.id===id && view.task.state!=='cancelled'))) throw new Error();
  return undefined;
}

type Action = { input:PanelInput; control:AddControl; reload:()=>Promise<Plan> };

function reviewForm(reader:Reader, draft:AddDraft, plan:Plan, {input,control}:Omit<Action,'reload'>) {
  try { return preview(reader,draft,plan,input); }
  catch {
    const types = [...new Set(plan.views.map(v=>taskKind(v.task)))].join(' or ');
    const edit = discordButton(reader.prefix+'add-task:write:'+control.token,'Edit');
    const hint = workerHint(plan.gate.task.team);
    return panel(reader,'Check the brief and use '+types+'. Choose up to 20 distinct task numbers from this plan. Skip cancelled tasks. Leave the bot ID blank for open work.'+(hint ? '\n'+hint : ''),[edit]);
  }
}

export async function addPanel(ctx:Context, plan:Plan, {input,control,reload}:Action) {
  const { reader } = ctx;
  const draft = load(reader,control.token);
  await checked(ctx,plan,draft);
  if (control.action==='check') return reviewForm(reader,draft,plan,{ input,control });
  if (control.action!=='send' || !draft.task) throw new Error();
  return deliveries.run(plan.post,async ()=>{
    let id = await checked(ctx,await reload(),draft);
    if (!id) {
      const {content} = body(plan,draft);
      const nonce = sha256Json(['add',plan.post,draft.after]).slice(0,24);
      await input.client.rest.post(Routes.channelMessages(plan.post),{body:{
        content,nonce,enforce_nonce:true,flags:MessageFlags.SuppressEmbeds,allowed_mentions:{parse:[],replied_user:false},
        message_reference:{channel_id:plan.post,message_id:draft.after,fail_if_not_exists:true}
      }}).catch(()=>{});
      id = await checked(ctx,await reload(),draft);
    }
    if (!id) throw new Error();
    await access(reader,draft,id);
    return panel(reader,'[Task requested]('+link(reader,draft,id)+'). Refresh the plan for the publisher’s reply.');
  });
}
