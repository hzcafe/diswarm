import { previewStep, proposalPage, type PublicationControl } from './discord-forum-preview.js';
import { textPages } from './render.js';
import { attachmentVersion } from './forum-api.js';
import { teamLine } from './forum-team.js';
import { ButtonBuilder, ButtonStyle, MessageFlags, type InteractionEditReplyOptions } from 'discord.js';
import { buttonRows, discordButton, displayText } from './components.js';
import { sha256Json } from './digest.js';
import { access, canPublish, deliveries, link, type Reader } from './discord-forum-inbox.js';
import type { Discussion, ForumAgent } from './forum-agent.js';
import { deadlineLine } from './forum-deadline.js';
import { planTitle } from './forum-publish.js';
import { declined, draftPreview, planRequest, proposal, sameRelease, type DraftRequest } from './forum-proposal.js';
import { discordId } from './forum-task.js';

type Request = ReturnType<typeof proposal>;

function response(content: string, ...buttons: ButtonBuilder[]): InteractionEditReplyOptions {
  return { content, components:buttonRows(buttons), embeds:[], flags:MessageFlags.SuppressEmbeds, allowedMentions:{ parse:[] } };
}

function progress(reader: Reader, request: Request) {
  const { confirmation, source, publisher } = request;
  if (!('plan' in request) && request.cancelled) return response('Draft withdrawn. Start a new proposal to try again.');
  if (!('plan' in request) && request.declined) return response(declined);
  if ('plan' in request && request.result) return { published:request.result, publisher, expected:request.plan, digest:request.digest, confirmation };
  const url = link(reader, { post:source }, discordId(confirmation));
  const jump = new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('View request').setURL(url);
  const status = 'plan' in request ? 'Waiting for <@' + publisher + '> to publish. The release link will appear in this post.' :
    'Waiting for <@' + publisher + '> to draft. Refresh to review. Reply `!stop` to the request to withdraw.';
  return response(status, jump, discordButton(reader.prefix + 'plan:' + source + ':0:0', 'Refresh'));
}

function stepLabel(plan: ReturnType<typeof planRequest>['plan'], i: number) {
  if (!plan.mixed) return '';
  return plan.kinds[i] === 'text' ? 'Text · ' : 'Code · ';
}

const disclosure = 'Worker and review replies will show public token counts when available. Upgrade the bots and grant Embed Links.';

const goalText = (text:string)=>displayText(text,Infinity).toWellFormed();

function draftPanel(reader: Reader, request: DraftRequest) {
  const scope = request.project ?? request.base ?? 'Written tasks';
  const title = '**Request a plan** · ' + scope + deadlineLine(request.minutes);
  const goal = goalText(request.body);
  const details = goal.length<=1600 ? [goal] : textPages(request.body,800).map(goalText);
  const grants = [];
  if (request.usage) grants.push(disclosure);
  if (request.team) grants.push(teamLine(request.team));
  const decision = 'Ask <@' + request.publisher + '> to draft tasks from the full opening message. This uses model tokens. ' +
    'Your request and the draft will be public. Review the draft before starting work.' + destination(reader);
  return {title,details,grants,decision,label:'Request draft'};
}

function destination(reader:Reader) {
  return reader.selection ? '\nPublic destination · <#'+reader.channel+'>' : '';
}

function summary(plan: ReturnType<typeof planRequest>['plan']) {
  const lines = [];
  for (const i of plan.order) {
    const row = plan.steps[i];
    if (!row) throw new Error();
    const target = row.for ? '<@' + row.for + '>' : 'Open';
    const after = row.needs.length ? ' · after ' + row.needs.map(key => '`' + key + '`').join(', ') : '';
    lines.push('**' + (row.key ?? i + 1) + '** · ' + displayText(row.title, 68).toWellFormed() + ' · ' + stepLabel(plan, i) + target + after);
  }
  return lines;
}

function permissions(request:ReturnType<typeof planRequest>,lines:string[]) {
  if (request.pin) lines.push('The publisher will pin one Git commit for all code tasks. Upgrade all bots first.');
  if (request.team) lines.push('Only these bots can work or review. Upgrade all bots first.'+teamLine(request.team));
  if (request.usage) lines.push(disclosure);
  const reviews = request.manage==='reviewers' ? ' change reviewers,' : '';
  if (request.manage) lines.push('You can hold, release, reassign,'+reviews+' reopen, cancel and edit prerequisites through this bridge. Upgrade all bots first.');
  if (request.pausable) lines.push('You can pause new claims. Active work, reviews and deadlines continue. Upgrade all bots first.');
  if (request.additions) lines.push('You can add public tasks during this plan. Upgrade all bots first.');
  if (request.guidance) lines.push('You can post guidance through this bridge for the next pickup. Upgrade all workers first.');
}

function publicationPanel(reader:Reader, request:ReturnType<typeof planRequest>, bridge:string) {
  const { plan, publisher, project, base } = request;
  const scope = project ?? base ?? 'No checkout';
  const title = '**Publish a forum plan** · ' + scope + deadlineLine(request.minutes);
  const details = ['Release order by dependency', ...request.generated ? [draftPreview(plan)] : summary(plan)];
  const grants:string[] = [];
  permissions(request,grants);
  const decision = 'Confirm publicly as <@' + reader.owner + '>. <@' + publisher + '> will create ' + (plan.steps.length + 1) +
    ' forum posts. Workers can start and spend tokens. You can answer questions and stop unfinished work through <@' + bridge + '>.' +
    destination(reader);
  return {title,details,grants,decision,label:'Confirm publication'};
}

async function confirm(agent: ForumAgent, reader: Reader, request: Request, memberVersion: number) {
  const draft = { post:request.source, memberVersion };
  const read = (view: Discussion) => {
    const current = proposal(view, { from:reader.owner, via:agent.me });
    if (current.digest !== request.digest) throw new Error();
    return current;
  };
  const { id } = await agent.answer(draft.post, request.target, request.content, async view => {
    read(view);
    await access(reader, draft, request.target);
  });
  const fresh = read(await agent.discussion(draft.post));
  if (fresh.confirmation !== id) throw new Error();
  await access(reader, draft, id);
  return progress(reader, fresh);
}

function checkSelection(reader:Reader, view:Discussion, request:Request, memberVersion:number) {
  const selected = reader.selection;
  if (!selected) return;
  const root = view.messages[0];
  if (!root || selected.version!==attachmentVersion(root) || selected.memberVersion!==memberVersion ||
      selected.publisher!==request.publisher) throw new Error();
  if (selected.receipt && (!('plan' in request) || request.result?.receipt!==selected.receipt)) throw new Error();
}

function readProposal(view:Discussion, reader:Reader, via:string) {
  try {
    return proposal(view,{from:reader.owner,via});
  } catch (error) {
    if (reader.selection) throw error;
    return undefined;
  }
}

export async function publishPanel(agent: ForumAgent, reader: Reader, view: Discussion, publish?: PublicationControl) {
  const { owner, board, channel:post } = reader;
  const memberVersion = board.memberAccess.status(owner).version;
  await access(reader, { post, memberVersion }, post);
  if (view.thread.owner_id !== owner) throw new Error();
  const request = readProposal(view,reader,agent.me);
  if (!request) return response('Use a new, unedited post with `!plan @Publisher` and a goal or JSON task list on the next line. Use local dependencies. Optional time limit on line one, e.g. `for 30m` (5–240 minutes).');
  if (!canPublish(reader, request.publisher)) throw new Error();
  checkSelection(reader,view,request,memberVersion);
  const token = sha256Json([request.digest, memberVersion]).slice(0, 32);
  const page = previewStep(token,publish);
  if (request.confirmation) return progress(reader, request);
  if (!planTitle(view.thread.name)) return response('Start the post title with `Plan` so the publisher can find it. Then reopen **Forum plan**.');
  if (request.content.length>2000) return response('Shorten the team list so the public request fits in one message.');
  if (page!==undefined) {
    const panel = 'plan' in request ? publicationPanel(reader,request,agent.me) : draftPanel(reader,request);
    const {content,buttons} = proposalPage(reader.prefix,token,page,panel);
    return response(content,...buttons);
  }
  return deliveries.run(post, () => confirm(agent, reader, request, memberVersion));
}

type Published = Extract<Awaited<ReturnType<typeof publishPanel>>, { published:unknown }>;

export async function checkSource(agent: ForumAgent, reader: Reader, prior: Published) {
  const source = await agent.discussion(reader.channel);
  const fresh = planRequest(source, { from:reader.owner, via:agent.me });
  if (fresh.digest !== prior.digest || fresh.confirmation !== prior.confirmation ||
      !sameRelease(fresh.result,prior.published)) throw new Error();
  return fresh;
}
