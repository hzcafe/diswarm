import { workerHint } from './forum-team.js';
import { ButtonStyle, MessageFlags, type ButtonBuilder, type InteractionEditReplyOptions } from 'discord.js';
import { buttonRows, discordButton, displayText, pageButtons, textInput, textModal } from './components.js';
import { pageOf } from './pagination.js';
import type { PanelInput } from './discord-board-interaction.js';
import { access, canPublish, current, deliveries, forumVersion, link, type Reader } from './discord-forum-inbox.js';
import type { Plan } from './discord-forum-stop.js';
import { taskPeople, taskStatus } from './discord-forum-tasks.js';
import type { ForumAgent, RecordView } from './forum-agent.js';
import { validNeeds } from './forum-graph.js';
import { actions, labels, managementReceipt, type Action } from './forum-management.js';

type Context = { reader:Reader; agent:ForumAgent; memberVersion:number; recheck:()=>Promise<void> };
type Target = { view:RecordView; number:number };
type ControlDraft = {
  post:string; number:number; version:string; revision:string; memberVersion:number; bot:string;
  publisher:string; action?:Action; content?:string; value?:string; page?:number;
};
export type ManageDraft = ControlDraft & {kind:'forumManage';plan:string;release:string;receipt:string};
export type OperatorDraft = ControlDraft & {kind:'forumOperator';tasksPage:number};
type Draft = ManageDraft | OperatorDraft;
const route = (draft:Draft) => draft.kind==='forumOperator' ? 'op:' : 'manage:';
const unavailable = 'Refresh the proposal and check the task.';
const fields:Partial<Record<Action,readonly [string,number]>> = {
  hold:['Public reason for the hold',400], cancel:['Public reason for cancellation',400],
  assign:['Worker bot ID',20], reviewer:['Independent reviewer bot ID',20], needs:['Task numbers, e.g. 1, 3 or none',100]
} as const;

export function manageControl(input:PanelInput, key:string) {
  return key.startsWith('manage:') ? parseControl(input,key.slice(7)) : undefined;
}

export function parseControl(input:PanelInput,key:string) {
  const match = /^(open|write|preview|check|send):([a-f0-9-]{36})$/.exec(key);
  if (!match?.[1] || !match[2]) return undefined;
  const valid = match[1]==='check' ? input.isModalSubmit() && input.isFromMessage() : input.isButton();
  if (!valid || input.isChatInputCommand() || !input.message?.flags.has(MessageFlags.Ephemeral)) return null;
  return { action:match[1],token:match[2] };
}
export type ManageControl = NonNullable<ReturnType<typeof manageControl>>;

function eligible({reader,agent}:Context, plan:Plan) {
  return plan.gate.task.controlRelease===plan.release && plan.operator===reader.owner &&
    plan.gate.task.stopVia===agent.me && canPublish(reader,plan.publisher);
}

function writable(view:RecordView, plan:Plan) {
  const meta = view.thread.thread_metadata;
  return !plan.stopped && !plan.report && !meta?.archived && !meta?.locked &&
    view.task.controlRelease===plan.release && actions(view.task).length>0;
}

function button(reader:Reader, draft:Draft, stage:string, label:string) {
  const token = reader.board.browser.save(reader.owner,reader.channel,draft);
  return discordButton(reader.prefix+route(draft)+stage+':'+token,label);
}

export function manageButtons(ctx:Context, plan:Plan, targets:Target[]) {
  const {reader,memberVersion,agent} = ctx;
  const receipt = plan.proposalReceipt;
  if (!receipt || !eligible(ctx,plan)) return [];
  return targets.flatMap(({view,number})=>{
    if (!writable(view,plan)) return [];
    return [button(reader,{kind:'forumManage',post:view.thread.id,number,version:forumVersion(view),revision:view.task.revision,
      memberVersion,bot:agent.me,plan:plan.post,release:plan.release,publisher:plan.publisher,receipt},'open','Manage '+number)];
  });
}

function load(reader:Reader, token:string) {
  const draft = reader.board.browser.load(reader.owner,reader.channel,token,unavailable,'forumManage');
  current(reader,draft);
  if (!canPublish(reader,draft.publisher)) throw new Error(unavailable);
  return draft;
}

function field(action?:Action) {
  return action && fields[action];
}

export async function composeControl(input:PanelInput, reader:Reader, token:string) {
  try {
    const draft = load(reader,token);
    await controlModal(input,reader,token,draft);
  } catch {
    await input.reply({content:unavailable,flags:MessageFlags.Ephemeral});
  }
}

export async function controlModal(input:PanelInput,reader:Reader,token:string,draft:Draft) {
  if (!input.isButton()) throw new Error();
  const entry = draft.kind==='forumOperator' && draft.action==='needs' ? ['Post IDs, comma separated, or none',420] as const : field(draft.action);
  if (!entry || !draft.action || draft.content || draft.value || draft.page!==undefined) throw new Error();
  await access(reader,draft,draft.revision);
  const title = labels[draft.action]+' · Task '+draft.number;
  await input.showModal(textModal(reader.prefix+route(draft)+'check:'+token,title,textInput('value',entry[0],entry[1])));
}

export function card(reader:Reader,draft:Draft, lines:string[], buttons:ButtonBuilder[]=[]):InteractionEditReplyOptions {
  const back = draft.kind==='forumOperator' ? discordButton(reader.prefix+'tasks:'+draft.tasksPage,'Forum tasks')
    : discordButton(reader.prefix+'plan:'+reader.channel+':0:0','Back to plan');
  return {content:lines.join('\n'),components:buttonRows(buttons.slice(0,3),[...buttons.slice(3),back]),
    embeds:[],flags:MessageFlags.SuppressEmbeds,allowedMentions:{parse:[]} };
}

function description(draft:Draft,view:RecordView,plan?:Plan) {
  const { task,thread } = view;
  const steps = plan && new Map(plan.views.map((v,i)=>[v.thread.id,i+1]));
  const needs = task.needs.filter(id=>id!==plan?.post).map(id=>steps ? steps.get(id) : '<#'+id+'>');
  const details = taskPeople(view,steps);
  if (needs.length) details.push('Prerequisites '+needs.join(', '));
  if (task.question) details.push('Answer in Forum questions');
  const lines = ['**Task '+draft.number+' · '+taskStatus(view)+'** · '+displayText(thread.name,72)];
  if (details.length) lines.push(details.join(' · '));
  const reason = task.hold?.reason ?? task.result;
  if (reason) lines.push(displayText(reason,160));
  return lines;
}

export function menu(reader:Reader,draft:Draft,view:RecordView,plan?:Plan) {
  const buttons = actions(view.task).map(action=>{
    if (action==='reviewer' && view.task.team)
      {return button(reader,{...draft,action,page:0},'preview',labels[action]);}
    return button(reader,{...draft,action},field(action)?'write':'preview',labels[action]);
  });
  const lines = description(draft,view,plan);
  const eligibleWorkers = workerHint(view.task.team);
  if (eligibleWorkers) lines.push(eligibleWorkers);
  return card(reader,draft,lines,buttons);
}

function reviewers(reader:Reader,draft:Draft,view:RecordView,plan?:Plan) {
  if (!plan || draft.kind!=='forumManage') throw new Error();
  const {team,review} = view.task;
  if (!team || !review || draft.page===undefined) throw new Error();
  const page = pageOf(team.reviewers.filter(id=>id!==review.reviewer),4,draft.page);
  const lines = description(draft,view,plan);
  lines.push('','**Choose a replacement reviewer**');
  const choices = page.items.map((value,i)=>{
    const n = page.start+i+1;
    lines.push(n+' · <@'+value+'>');
    return button(reader,{...draft,value},'preview','Reviewer '+n);
  });
  const navigate = pageButtons(page.index,page.more,(label,index)=>button(reader,{...draft,page:index},'preview',label));
  return card(reader,draft,lines,[...choices,...navigate]);
}

async function dependencies(value:string, draft:Draft, plan:Plan) {
  const numbers = value==='none' ? [] : value.split(',').map(n=>n.trim());
  if (numbers.length>20 || new Set(numbers).size!==numbers.length) throw new Error();
  const ids = numbers.map(n=>{
    const view = plan.views[Number(n)-1];
    if (!view || !/^[1-9]\d*$/.test(n)) throw new Error();
    return view.thread.id;
  });
  const read = async (id:string)=>plan.views.find(v=>v.thread.id===id);
  if (!await validNeeds(draft.post,ids,read)) throw new Error();
  return '!needs '+(ids.map(id=>'<#'+id+'>').join(' ') || 'none');
}

export function command(action:Action, value:string, draft:Draft, plan?:Plan) {
  if (action==='needs') {
    if (plan) return dependencies(value,draft,plan);
    if (value==='none') return '!needs none';
    const ids = value.split(',').map(v=>v.trim());
    if (ids.length>20 || new Set(ids).size!==ids.length) throw new Error();
    return '!needs '+ids.map(id=>'<#'+id+'>').join(' ');
  }
  if (action==='assign' || action==='reviewer') return '!'+action+' <@'+value+'>';
  if (action==='pool') return '!assign';
  return '!'+action+(value?' '+value:'');
}

function effect(action:Action,view:RecordView) {
  if (action==='cancel') return 'Cancels this task permanently. Dependent tasks will wait until you edit their prerequisites.';
  if (action==='release') return 'Ends the claim. The same worker may claim again.';
  if (action==='needs') return view.task.plan ? 'Replaces the prerequisite list. The plan release stays required.' : 'Replaces all prerequisites.';
  if (action==='reviewer') return 'The new reviewer gets the same patch. Any open question stays open. Late decisions from the previous reviewer are ignored.';
  if (view.task.review) return 'Only changes who gets rework. The patch and independent reviewer stay in place.';
  if (view.task.holder) return 'Ends the current claim. A late result from that claim will be ignored.';
  return 'This change takes effect immediately.';
}

export async function preview(reader:Reader,draft:Draft,view:RecordView,{plan,input}:{plan?:Plan;input:PanelInput}) {
  const {action} = draft;
  if (!action || draft.content) throw new Error();
  const listed = draft.page!==undefined;
  if ((!listed && !!field(action))!==input.isModalSubmit()) throw new Error();
  if (listed && !draft.value) return reviewers(reader,draft,view,plan);
  const value = input.isModalSubmit() ? input.fields.getTextInputValue('value').trim() : draft.value ?? '';
  return confirmation(reader,{...draft,action,value},view,plan);
}

async function confirmation(reader:Reader,draft:Draft & {action:Action;value:string},view:RecordView,plan?:Plan) {
  const {action,value} = draft;
  try {
    const text = await command(action,value,draft,plan);
    const content = managementReceipt(view.task,view.thread,text);
    if (!content) throw new Error();
    const lines = description(draft,view,plan);
    const review = view.task.review;
    if (action==='reviewer' && review) lines.push('[Submitted patch]('+link(reader,draft,review.message)+') · SHA-256 `'+review.hash+'`');
    lines.push('','**'+labels[action]+'** · Public reply as <@'+reader.owner+'> in <#'+draft.post+'>',text,effect(action,view));
    const style = action==='cancel' ? ButtonStyle.Danger : ButtonStyle.Primary;
    return card(reader,draft,lines,[button(reader,{...draft,content},'send','Confirm change').setStyle(style)]);
  } catch {
    if (draft.page!==undefined) throw new Error();
    const retry = button(reader,{...draft,value:undefined},'write','Edit');
    const message = action==='reviewer' ? 'Choose a different independent reviewer bot.' : action==='assign' ? workerHint(view.task.team) : '';
    return card(reader,draft,[message || 'Check the reason, worker ID or task numbers. Skip cancelled tasks, duplicates and cycles.'],[retry]);
  }
}

async function target(ctx:Context,draft:ManageDraft,plan:Plan) {
  const view = plan.views[draft.number-1];
  if (!view || view.thread.id!==draft.post || draft.plan!==plan.post || draft.release!==plan.release ||
      draft.publisher!==plan.publisher || draft.receipt!==plan.proposalReceipt || draft.bot!==ctx.agent.me || !eligible(ctx,plan)) throw new Error();
  await access(ctx.reader,draft,draft.revision);
  return view;
}

function check(draft:ManageDraft,view:RecordView,plan:Plan) {
  if (view.thread.owner_id!==draft.publisher || !writable(view,plan) || forumVersion(view)!==draft.version) throw new Error();
}

async function send(ctx:Context,draft:ManageDraft,reload:()=>Promise<Plan>) {
  const {reader,agent} = ctx;
  const {content,action,post,revision} = draft;
  if (!content || !action) throw new Error();
  const plan = await reload();
  const view = await target(ctx,draft,plan);
  const prior = view.messages.find(m=>view.accepted.has(m.id) && m.author.id===agent.me &&
    m.content===content && m.message_reference?.message_id===revision);
  let id = prior?.id;
  if (!id) {
    check(draft,view,plan);
    const text = await command(action,draft.value ?? '',draft,plan);
    if (managementReceipt(view.task,view.thread,text)!==content) throw new Error();
    const result = await agent.change(post,content,{expected:revision,exclude:reader.exclude,check:async fresh=>{
      check(draft,fresh,plan);
      await ctx.recheck();
      await access(reader,draft,revision);
    }});
    id = result.receipt?.revision ?? result.revision;
  }
  await ctx.recheck();
  await access(reader,draft,id);
  return card(reader,draft,['**Task '+draft.number+' · '+labels[action]+'** · [View receipt]('+link(reader,draft,id)+')']);
}

type Request = { input:PanelInput; control:ManageControl; reload:()=>Promise<Plan> };
export async function managePanel(ctx:Context,plan:Plan,{input,control,reload}:Request) {
  const {reader} = ctx;
  const draft = load(reader,control.token);
  if (control.action==='send') return deliveries.run(draft.post,()=>send(ctx,draft,reload));
  const view = await target(ctx,draft,plan);
  check(draft,view,plan);
  if (control.action==='open' && !draft.action) return menu(reader,draft,view,plan);
  return preview(reader,draft,view,{plan,input});
}
