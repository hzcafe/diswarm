import { ButtonBuilder, ButtonStyle, MessageFlags, type InteractionEditReplyOptions } from 'discord.js';
import { buttonRows, discordButton, displayText } from './components.js';
import { sha256Json } from './digest.js';
import { access, deliveries, link, type Reader } from './discord-forum-inbox.js';
import type { Discussion, ForumAgent } from './forum-agent.js';
import { planRequest, planTitle } from './forum-publish.js';
import { discordId } from './forum-task.js';

type Request = ReturnType<typeof planRequest>;

function response(content: string, ...buttons: ButtonBuilder[]): InteractionEditReplyOptions {
  return { content, components:buttonRows(buttons), embeds:[], flags:MessageFlags.SuppressEmbeds, allowedMentions:{ parse:[] } };
}

function progress(reader: Reader, request: Request) {
  const { result, confirmation, source, publisher } = request;
  if (result) return { published:result, publisher, expected:request.plan, digest:request.digest, confirmation };
  const url = link(reader, { post:source }, discordId(confirmation));
  const jump = new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('View request').setURL(url);
  const status = 'Waiting for <@' + publisher + '> to publish. The release link will appear in this post.';
  return response(status, jump, discordButton(reader.prefix + 'plan:' + source + ':0:0', 'Refresh'));
}

function stepLabel(plan: Request['plan'], i: number) {
  if (!plan.mixed) return '';
  return plan.kinds[i] === 'text' ? 'Text · ' : 'Code · ';
}

function preview(reader: Reader, request: Request, token: string) {
  const { plan, publisher, project, base } = request;
  const scope = project ?? base ?? 'No checkout';
  const lines = ['**Publish a forum plan** · ' + scope, 'Release order by dependency'];
  for (const i of plan.order) {
    const row = plan.steps[i];
    if (!row) throw Error();
    const target = row.for ? '<@' + row.for + '>' : 'Open';
    const after = row.needs.length ? ' · after ' + row.needs.map(key => '`' + key + '`').join(', ') : '';
    lines.push('**' + (row.key ?? i + 1) + '** · ' + displayText(row.title, 68).toWellFormed() + ' · ' + stepLabel(plan, i) + target + after);
  }
  lines.push('', 'Confirm publicly as <@' + reader.owner + '>. <@' + publisher + '> will create ' + (plan.steps.length + 1) +
    ' forum posts. Workers can start and spend tokens. You can answer questions and stop unfinished work.');
  const body = lines.join('\n');
  if (body.length > 2000) return response('This preview is too long. Split the plan into smaller posts.');
  return response(body, discordButton(reader.prefix + 'publish:' + token, 'Confirm publication', ButtonStyle.Primary));
}

async function confirm(agent: ForumAgent, reader: Reader, request: Request, memberVersion: number) {
  const draft = { post:request.source, memberVersion };
  const read = (view: Discussion) => {
    const current = planRequest(view, { from:reader.owner, via:agent.me });
    if (current.digest !== request.digest) throw Error();
    return current;
  };
  const { id } = await agent.answer(draft.post, draft.post, request.content, async view => {
    read(view);
    await access(reader, draft, draft.post);
  });
  const fresh = read(await agent.discussion(draft.post));
  if (fresh.confirmation !== id) throw Error();
  await access(reader, draft, id);
  return progress(reader, fresh);
}

function authorized(reader: Reader, publisher: string) {
  return reader.publishers?.includes(publisher) && reader.questionOwners?.[publisher] === reader.owner;
}

export async function publishPanel(agent: ForumAgent, reader: Reader, view: Discussion, publish?: string) {
  const { owner, board, channel:post } = reader;
  const memberVersion = board.memberAccess.status(owner).version;
  await access(reader, { post, memberVersion }, post);
  if (view.thread.owner_id !== owner) throw Error();
  let request: Request;
  try {
    request = planRequest(view, { from:owner, via:agent.me });
  } catch {
    return response('Use a new, unedited post with `!plan @Publisher` and a JSON task list on the next line. Use unique keys and local dependencies.');
  }
  if (!authorized(reader, request.publisher)) throw Error();
  const token = sha256Json([request.digest, memberVersion]).slice(0, 32);
  if (publish && publish !== token) throw Error();
  if (request.confirmation) return progress(reader, request);
  if (!planTitle(view.thread.name)) return response('Start the post title with `Plan` so the publisher can find it. Then reopen **Forum plan**.');
  if (!publish) return preview(reader, request, token);
  return deliveries.run(post, () => confirm(agent, reader, request, memberVersion));
}

type Published = Extract<Awaited<ReturnType<typeof publishPanel>>, { published:unknown }>;

export async function checkSource(agent: ForumAgent, reader: Reader, prior: Published) {
  const source = await agent.discussion(reader.channel);
  const fresh = planRequest(source, { from:reader.owner, via:agent.me });
  if (fresh.digest !== prior.digest || fresh.confirmation !== prior.confirmation ||
      fresh.result?.receipt !== prior.published.receipt || fresh.result.plan !== prior.published.plan ||
      fresh.result.release !== prior.published.release) throw Error();
  return fresh;
}
