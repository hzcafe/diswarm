import { reviewers } from './forum-checks.js';
import { canWork } from './forum-team.js';
import type { ForumAgent, RecordView } from './forum-agent.js';
import type { Options } from './forum-options.js';
import { planQueue } from './forum-queue.js';
import { planProgress, readPlan, unfinished } from './forum-plan-scope.js';
import { sameRelease, planRequest } from './forum-proposal.js';
import { taskKind } from './forum-publication.js';
import { reportReceipt } from './forum-report.js';
import { discordId } from './forum-task.js';
import { elapsed } from './forum-deadline.js';

export type JoinScope = { from:string; via:string; publisher:string; post:string; receipt:string };
type Site = Pick<ForumAgent,'guild'|'forum'>;
const invalid = 'Check the publisher’s original Plan published message link, member, bridge, publisher and forum.';
const pattern = /^https:\/\/discord\.com\/channels\/(\d+)\/(\d+)\/(\d+)$/;

function link(site:Site, scope:JoinScope) {
  return 'https://discord.com/channels/'+discordId(site.guild)+'/'+discordId(scope.post)+'/'+discordId(scope.receipt);
}

function trusted(scope:JoinScope) {
  return ' --from '+discordId(scope.from)+' --via '+discordId(scope.via)+' --publisher '+discordId(scope.publisher);
}

function destination(site:Site, request:ReturnType<typeof planRequest>) {
  if (!request.result) throw new Error(invalid);
  const scope = { from:request.from, via:request.via, publisher:request.publisher, post:request.source, receipt:request.result.receipt };
  return link(site,scope)+trusted(scope);
}

export function invitation(site:Site, request:ReturnType<typeof planRequest>) {
  return 'diswarm agent join '+destination(site,request);
}

export function joinScope(agent:ForumAgent, url:string, values:Options):JoinScope {
  const parsed = pattern.exec(url);
  if (values.from?.length!==1 || values.after!==undefined || values.post!==undefined ||
      !parsed || parsed[1]!==agent.guild) throw new Error(invalid);
  const from = discordId(values.from[0]); const via = discordId(values.via); const publisher = discordId(values.publisher);
  if (new Set([from,via,publisher,agent.me]).size!==4) throw new Error('Join with a separate worker bot.');
  return { from,via,publisher,post:discordId(parsed[2]),receipt:discordId(parsed[3]) };
}

export async function joinedProposal(agent:ForumAgent, scope:JoinScope) {
  for await (const request of agent.requests(scope)) {
    if ('plan' in request && request.result?.receipt===scope.receipt)
      {return { ...request, result:request.result };}
  }
  throw new Error(invalid);
}

type Proposal = Awaited<ReturnType<typeof joinedProposal>>;

function membership({team}:Proposal, bot:string) {
  if (team && !team.workers.includes(bot) && !team.reviewers.includes(bot)) throw new Error('This bot is outside the confirmed team.');
  return team;
}

function firstReviewer({team}:Proposal) {
  return team?.reviewers[0] ?? 'REVIEWER_ID';
}

function sourceArgs({project,base}:Proposal) {
  const name = project ? ' --project '+project : '';
  return name+' --base '+(base ?? 'COMMIT');
}

function commands(site:Site & {me:string}, scope:JoinScope, request:Proposal, {kinds,paused}:{kinds:Set<string>;paused?:boolean}) {
  const common = ' HARNESS --join '+link(site,scope)+trusted(scope)+' --once --limit 1';
  const worker = 'diswarm agent serve work'+common;
  const result = [];
  const { team } = request;
  const author = !paused && canWork(team,site.me);
  if (author && kinds.has('text')) result.push(worker+' --text');
  if (kinds.has('code')) {
    const code = sourceArgs(request);
    if (author) result.push(worker+code+' --path FILE --reviewer '+firstReviewer(request));
    if (!team || team.reviewers.includes(site.me)) {
      const by = team ? team.workers.join(' --by ') : 'AUTHOR_ID';
      result.push('diswarm agent serve review'+common+code+' --by '+by);
    }
  }
  return result;
}

function member(view:RecordView) {
  const { task,thread,waitingFor } = view;
  return { post:thread.id, url:'https://discord.com/channels/'+thread.guild_id+'/'+thread.id, kind:taskKind(task), state:task.state, waitingFor, ...view.evidenceIssue && {evidenceIssue:view.evidenceIssue}, assigned:task.assignee,
    holder:task.holder, reviewer:task.review?.reviewer, base:task.commit, archived:!!thread.thread_metadata?.archived };
}

export function resultCommand(site:Site, request:ReturnType<typeof planRequest>) {
  return 'diswarm agent listen HARNESS --join '+destination(site,request)+' --wait-seconds 300 --limit 4';
}

function available({task,thread,waitingFor,evidenceIssue}:RecordView) {
  return task.state==='done' && !evidenceIssue && !waitingFor.length && !thread.thread_metadata?.archived && !thread.thread_metadata?.locked;
}

export function resultAnchor(view:RecordView, bot?:string) {
  if (!available(view)) return undefined;
  const {task} = view;
  const message = bot===task.holder ? task.approved?.message ?? task.revision : task.revision;
  const author = view.messages.find(m=>m.id===message)?.author;
  if (!author?.bot || (bot && author.id!==bot)) return undefined;
  return message;
}

export function canDiscuss(plan:Awaited<ReturnType<typeof readPlan>>, now:number, bot?:string) {
  return !plan.stopped && !elapsed(plan.gate.task,now) && plan.views.some(view=>resultAnchor(view,bot));
}

export async function readJoined(agent:ForumAgent, scope:JoinScope) {
  const request = await joinedProposal(agent,scope);
  const team = membership(request,agent.me);
  const { plan,release } = request.result;
  const result = await readPlan(agent,plan,new Set([scope.publisher]),{release,expected:request.plan});
  const source = await agent.snapshot(id=>id!==scope.post)(scope.post);
  const fresh = planRequest(source,scope);
  if (fresh.publisher!==scope.publisher || fresh.digest!==request.digest || fresh.confirmation!==request.confirmation ||
      !sameRelease(fresh.result,request.result)) throw new Error(invalid);
  const report = reportReceipt(agent,fresh,result);
  if (report && 'invalid' in report) throw new Error(invalid);
  return {request,result,team,plan,release,source,report};
}

type Joined = Awaited<ReturnType<typeof readJoined>>;

export function canWaitForReport(agent:ForumAgent, {request,result,team}:Joined) {
  if (!request.plan.kinds.includes('code') || (team && !team.reviewers.includes(agent.me))) return false;
  if (result.stopped || elapsed(result.gate.task,agent.now())) return false;
  if (result.views.some(({task})=>task.state==='cancelled' || task.holder===agent.me)) return false;
  return !planProgress(result).terminal || reviewers(result.views).has(agent.me);
}

function checkCommands(agent:ForumAgent, joined:Joined) {
  const {report,request,result} = joined;
  const start = 'diswarm agent check-plan --join '+destination(agent,request)+sourceArgs(request);
  const end = ' --check FILE --sha256 HASH';
  if (report?.combined && reviewers(result.views).has(agent.me))
    {return {checkPlan:start+' --version '+report.combined+end};}
  if (!report && canWaitForReport(agent,joined)) return {checkOnReport:start+' --on-report'+end};
  return {};
}

export async function inspectJoin(agent:ForumAgent, url:string, values:Options) {
  const scope = joinScope(agent,url,values);
  const joined = await readJoined(agent,scope);
  const {request,result,team,plan,release,report} = joined;
  const progress = planProgress(result);
  const tasks = result.views.map(member);
  const kinds = new Set(result.views.filter(unfinished).map(view=>taskKind(view.task)));
  if (result.pending) kinds.add(result.pending.kind);
  return { readOnly:true, bot:agent.me, guild:agent.guild, forum:agent.forum, ...scope, plan, release, progress, queue:planQueue(result), ...team && {team},
    report, ...checkCommands(agent,joined),
    decisions:'diswarm agent decisions QUERY --join '+destination(agent,request),
    activity:'diswarm agent activity --join '+destination(agent,request)+' --state PATH',
    ...!result.stopped && !elapsed(result.gate.task,agent.now()) && {
      planChat:resultCommand(agent,request)+' --plan-chat',
      followUps:'diswarm agent serve listen HARNESS --join '+destination(agent,request)+' --limit 4'
    },
    ...canDiscuss(result,agent.now(),agent.me) && { discussion:resultCommand(agent,request) },
    project:request.project, base:request.base, guidance:request.guidance, publicUsage:request.usage, tasks,
    instructions:'Review the posts and trusted identities. For read-only activity, use a private PATH per plan. Choose codex or claude for HARNESS. Supply local files and a trusted full commit for projects. Use different bots for author and reviewer. Work and review scan once. Omit --once to wait through failures and archived tasks until reopened, stopped or out of turns. Use planChat for the proposal, discussion for completed tasks or followUps to keep answering both after the report. Run one listener per bot. Each can spend tokens and reply publicly. The followUps limit counts retained replies per bot across both locations. checkOnReport waits for the publisher. checkPlan pins a commit. Both require an independent approval by this bot and an isolated, trusted local Bun script. The script hash and exit status are public.',
    commands:commands(agent,scope,request,{kinds,paused:progress.pickup?.paused}) };
}
