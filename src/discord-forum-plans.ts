import { checkLabel } from './forum-checks.js';
import { ButtonBuilder, ButtonStyle, MessageFlags, type InteractionEditReplyOptions } from 'discord.js';
import { buttonRows, discordButton, displayText, pageButtons } from './components.js';
import type { PanelInput } from './discord-board-interaction.js';
import { canPublish, connect, current, link, type Reader } from './discord-forum-inbox.js';
import { phaseLabel, planAudience, planPage } from './discord-forum-plan.js';
import type { ForumAgent } from './forum-agent.js';
import { attachmentVersion, type ForumThread } from './forum-api.js';
import { planProgress, readPlan } from './forum-plan-scope.js';
import { listedProposal } from './forum-proposal.js';
import { planTitle } from './forum-publish.js';
import { reportReceipt } from './forum-report.js';
import { pageOf } from './pagination.js';
import { planStarter } from './session-post.js';

export type PlanSelection = {
  kind:'forumPlan'; post:string; bot:string; publisher:string; memberVersion:number; page:number; version:string; receipt?:string;
};
type Request = ReturnType<typeof listedProposal>;
type Entry = { source:ForumThread; status:string; selection?:PlanSelection };
const route = 'dx:inbox:p:';

export function isSelection(input:PanelInput) {
  return !input.isChatInputCommand() && input.customId.startsWith(route);
}

export function selectedPlan(input:PanelInput, reader:Reader) {
  if (input.isChatInputCommand()) throw new Error();
  const token = /^([a-f0-9-]{36}):/.exec(input.customId.slice(route.length))?.[1];
  if (!token) throw new Error();
  const selected = reader.board.browser.load(reader.owner,reader.channel,token,'Refresh Forum plans.','forumPlan');
  current(reader,selected);
  if (!canPublish(reader,selected.publisher)) throw new Error();
  const prefix = route+token+':';
  const page = planPage(input,prefix,selected.post);
  if (!page) throw new Error();
  const selection = {...selected,back:reader.prefix+'plans:'+selected.page,inbox:reader.prefix};
  return { reader:{...reader,channel:selected.post,prefix,selection}, page };
}

function pending(request:Request) {
  if ('plan' in request) return request.confirmation ? 'Awaiting publication' : 'Ready to confirm';
  if (request.cancelled) return 'Draft withdrawn';
  if (request.declined) return 'Draft declined';
  return request.confirmation ? 'Draft requested' : 'Ready to draft';
}

async function progressLabel(agent:ForumAgent, request:Request, audience:ReturnType<typeof planAudience>) {
  if (!('plan' in request) || !request.result) return pending(request);
  const {plan,release} = request.result;
  await audience.allow([plan]);
  const result = await readPlan(agent,plan,new Set([request.publisher]),{
    audience:{...audience,origin:plan},release,expected:request.plan
  });
  const {done,total,phase,evidenceIssues} = planProgress(result);
  if (evidenceIssues) return 'Check evidence · '+evidenceIssues;
  const receipt = reportReceipt(agent,request,result);
  if (receipt && 'invalid' in receipt) return 'Check report';
  const label = receipt?.conflict ? 'Needs integration' : checkLabel(receipt?.checks) ?? phaseLabel[phase];
  return label+' · '+done+'/'+total+' done';
}

type Page = { index:number; more:boolean; pages:number; archived:boolean };

async function inspect(agent:ForumAgent, reader:Reader, thread:ForumThread, page:Page) {
  const audience = planAudience(reader);
  await audience.allow([thread.id]);
  const view = await agent.discussion(thread.id);
  const root = view.messages[0];
  const source = view.thread;
  if (!root || !planStarter(root.content) || !planTitle(source.name) ||
      !!source.thread_metadata?.archived !== page.archived) return undefined;
  const request = listedProposal(view,{from:reader.owner,via:agent.me});
  if (!canPublish(reader,request.publisher)) return undefined;
  const label = await progressLabel(agent,request,audience);
  const selection:PlanSelection = {
    kind:'forumPlan',post:source.id,memberVersion:audience.version,bot:agent.me,publisher:request.publisher,
    version:attachmentVersion(root),page:page.index,receipt:'plan' in request ? request.result?.receipt : undefined
  };
  return {entry:entry(source,label,selection),recheck:audience.recheck};
}

function entry(source:ForumThread, label:string, selection:PlanSelection):Entry {
  if (source.thread_metadata?.locked) return { source,status:label+' · Locked' };
  if (source.thread_metadata?.archived) return { source,status:label };
  return {source,status:label,selection};
}

function controls(reader:Reader, page:Page, items:Entry[], partial:boolean):InteractionEditReplyOptions {
  const title = page.archived ? 'Archived plans' : 'Forum plans';
  const lines = ['**'+title+'** · Your proposals'];
  if (page.pages>1) lines.push('-# Page '+(page.index+1)+'/'+page.pages);
  if (page.archived) lines.push('Reopen the proposal in Discord to use its controls.');
  if (!items.length) lines.push('No available plans on this page.');
  const actions = []; const links = [];
  for (const [i,{source,status,selection}] of items.entries()) {
    const number = i+1;
    lines.push('', '**'+number+' · '+displayText(source.name,72).toWellFormed()+'**',status);
    links.push(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Post '+number).setURL(link(reader,{post:source.id},source.id)));
    if (!selection) continue;
    const token = reader.board.browser.save(reader.owner,reader.channel,selection);
    actions.push(discordButton(route+token+':plan:'+source.id+':0:0','Plan '+number));
  }
  if (partial) lines.push('', 'Some proposals could not be checked. Refresh to retry.');
  const navigate = (label:string,index:number)=>discordButton(reader.prefix+(page.archived?'pastPlans:':'plans:')+index,label);
  const buttons = pageButtons(page.index,page.more,navigate);
  buttons.push(navigate('Refresh',page.index),page.archived ? discordButton(reader.prefix+'plans:0','Forum plans') :
    discordButton(reader.prefix+'pastPlans:0','Archived plans'),discordButton(reader.prefix+'resume','Private Inbox'));
  return {content:lines.join('\n'),components:buttonRows(actions,links,buttons),embeds:[],
    allowedMentions:{parse:[]},flags:MessageFlags.SuppressEmbeds};
}

export async function plansPanel(input:PanelInput, reader:Reader, requested:number, archived:boolean):Promise<InteractionEditReplyOptions> {
  const {board,owner,exclude} = reader;
  const memberVersion = board.memberAccess.status(owner).version;
  const site = {post:board.tasks.forum,memberVersion};
  current(reader,site);
  if (!await board.postAccess(owner,site.post,'read')) throw new Error();
  if (!reader.publishers?.some(publisher=>canPublish(reader,publisher))) {
    const home = discordButton(reader.prefix+'resume','Private Inbox');
    return {content:'**Forum plans** · No publisher is linked to your account. Ask the operator to check your publisher mapping.',
      components:buttonRows([home]),embeds:[],allowedMentions:{parse:[]}};
  }
  const agent = await connect(input,reader);
  const candidates = (await agent.threads(archived)).filter(t=>t.owner_id===owner && !exclude(t.id) &&
    !!t.thread_metadata?.archived===archived && planTitle(t.name)).toReversed();
  current(reader,site);
  const page = {...pageOf(candidates,3,requested),archived};
  const results = await Promise.allSettled(page.items.map(thread=>inspect(agent,reader,thread,page)));
  const items:Entry[] = [];
  for (const result of results) {
    if (result.status !== 'fulfilled' || !result.value) continue;
    await result.value.recheck();
    items.push(result.value.entry);
  }
  if (!await board.postAccess(owner,site.post,'read')) throw new Error();
  current(reader,site);
  return controls(reader,page,items,results.some(r=>r.status==='rejected'));
}
