import { ButtonStyle, MessageFlags, type InteractionEditReplyOptions } from 'discord.js';
import { buttonRows, discordButton, displayText } from './components.js';
import { sha256Json } from './digest.js';
import { access, canPublish, deliveries, forumVersion, type Reader } from './discord-forum-inbox.js';
import type { ForumAgent } from './forum-agent.js';
import { inboxStop } from './forum-delegation.js';
import { planProgress, type readPlan } from './forum-plan-scope.js';
import type { ReportReceipt } from './forum-report.js';

export type Plan = Awaited<ReturnType<typeof readPlan>> & { post: string; report?: ReportReceipt; invitation?:string; discussion?:string; proposalReceipt?:string };
export type Stop = { confirm: boolean; token: string };
type Context = { reader: Reader; agent: ForumAgent; memberVersion: number; recheck: () => Promise<void> };

function eligible({ reader, agent }: Context, plan: Plan) {
  return plan.operator === reader.owner && plan.gate.task.stopVia === agent.me && canPublish(reader, plan.publisher);
}

function token({ reader, agent, memberVersion }: Context, plan: Plan, confirm: boolean) {
  const origin = [reader.guild, reader.channel, reader.owner, memberVersion, agent.me, plan.publisher, plan.post, plan.release];
  return sha256Json([origin, forumVersion(plan.gate), plan.pending?.digest, confirm && plan.views.map(forumVersion)]).slice(0, 32);
}

export function stopButton(ctx: Context, plan: Plan) {
  if (!eligible(ctx, plan) || plan.stopped || planProgress(plan.views,plan.pending).terminal) return undefined;
  return discordButton(ctx.reader.prefix + 'plan-stop:ask:' + token(ctx, plan, false), 'Stop plan', ButtonStyle.Danger);
}

function preview(ctx: Context, plan: Plan): InteractionEditReplyOptions {
  const { reader } = ctx;
  const { done, total, cancelled } = planProgress(plan.views,plan.pending);
  const active = plan.views.filter(v => v.task.state === 'claimed').length;
  const review = plan.views.filter(v => v.task.state === 'review').length;
  const lines = [
    '**Stop ' + displayText(plan.gate.thread.name, 80).toWellFormed() + '?**',
    'Cancel **' + (total - done - cancelled) + '** unfinished · ' + active + ' claimed · ' + review + ' awaiting review.',
    'Keep ' + done + ' completed ' + (done === 1 ? 'result' : 'results') + '. Workers stop at their next check.',
    'The bridge will post your request publicly in <#' + plan.post + '> and credit <@' + reader.owner + '>. This cannot be undone.'
  ];
  if (plan.pending) lines.push('Discard the pending task request.');
  const stop = discordButton(reader.prefix + 'plan-stop:yes:' + token(ctx, plan, true), 'Confirm stop', ButtonStyle.Danger);
  const back = discordButton(reader.prefix + 'plan:' + reader.channel + ':0:0', 'Keep working');
  return { content:lines.join('\n'), components:buttonRows([back, stop]), embeds:[],
    flags:MessageFlags.SuppressEmbeds, allowedMentions:{ parse:[] } };
}

function changed(reader: Reader): InteractionEditReplyOptions {
  const back = discordButton(reader.prefix + 'plan:' + reader.channel + ':0:0', 'Review plan');
  return { content:'This preview is out of date. No stop was sent. Review the current plan before confirming.',
    components:buttonRows([back]), embeds:[], allowedMentions:{ parse:[] } };
}

async function validate(ctx: Context, plan: Plan, stop: Stop) {
  if (!eligible(ctx, plan)) throw Error();
  if (plan.stopped) return plan;
  if (planProgress(plan.views,plan.pending).terminal || stop.token !== token(ctx, plan, stop.confirm)) return changed(ctx.reader);
  await access(ctx.reader, { post:plan.post, memberVersion:ctx.memberVersion }, plan.release);
  return undefined;
}

export async function stopPanel(ctx: Context, plan: Plan, stop: Stop, reload: () => Promise<Plan>) {
  const { agent, reader, memberVersion } = ctx;
  const existing = await validate(ctx, plan, stop);
  if (existing) return existing;
  if (!stop.confirm) return preview(ctx, plan);
  return deliveries.run(plan.post, async () => {
    const status = await validate(ctx, await reload(), stop);
    if (status) return status;
    const result = await agent.change(plan.post, inboxStop(reader.owner), {
      expected:plan.release, owner:plan.publisher, exclude:reader.exclude,
      check: async view => {
        if (forumVersion(view) !== forumVersion(plan.gate)) throw Error();
        await ctx.recheck();
        await access(reader, { post:plan.post, memberVersion }, plan.release);
      }
    });
    const saved = await reload();
    if (!saved.stopped || saved.stopped.id !== result.stopped?.id || saved.stopped.via !== agent.me) throw Error();
    await access(reader, { post:plan.post, memberVersion }, saved.stopped.id);
    return saved;
  });
}
