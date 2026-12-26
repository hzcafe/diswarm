import { ButtonStyle, MessageFlags, type InteractionEditReplyOptions } from 'discord.js';
import { buttonRows, discordButton, displayText } from './components.js';
import { sha256Json } from './digest.js';
import { access, canPublish, deliveries, forumVersion, type Reader } from './discord-forum-inbox.js';
import type { ForumAgent } from './forum-agent.js';
import { inboxStop, pickupCommand } from './forum-delegation.js';
import { planProgress, type readPlan } from './forum-plan-scope.js';
import type { ReportReceipt } from './forum-report.js';

export type Plan = Awaited<ReturnType<typeof readPlan>> & { post: string; report?: ReportReceipt; invitation?:string; discussion?:string; proposalReceipt?:string };
export type RunControl = { action:'stop'|'pickup'; confirm: boolean; token: string };
type Context = { reader: Reader; agent: ForumAgent; memberVersion: number; recheck: () => Promise<void> };

function eligible({ reader, agent }: Context, plan: Plan) {
  return plan.operator === reader.owner && plan.gate.task.stopVia === agent.me && canPublish(reader, plan.publisher);
}

function token({ reader, agent, memberVersion }: Context, plan: Plan, confirm: boolean, action:RunControl['action']='stop') {
  const origin = [reader.guild, reader.channel, reader.owner, memberVersion, agent.me, plan.publisher, plan.post, plan.release];
  if (action==='pickup') return sha256Json([origin,action,confirm,plan.proposalReceipt,forumVersion(plan.gate)]).slice(0,32);
  return sha256Json([origin, forumVersion(plan.gate), plan.pending?.digest, confirm && plan.views.map(forumVersion)]).slice(0, 32);
}

export function stopButton(ctx: Context, plan: Plan) {
  if (!eligible(ctx, plan) || plan.stopped || planProgress(plan).terminal) return undefined;
  return discordButton(ctx.reader.prefix + 'plan-stop:ask:' + token(ctx, plan, false), 'Stop plan', ButtonStyle.Danger);
}

function available(plan:Plan) {
  const meta = plan.gate.thread.thread_metadata;
  return plan.proposalReceipt && !plan.report && !meta?.locked && !meta?.archived && plan.gate.task.pickup;
}

export function pickupButton(ctx:Context, plan:Plan) {
  const pickup = available(plan);
  if (!pickup) return undefined;
  const label = pickup.paused ? 'Resume pickup' : 'Pause pickup';
  return discordButton(ctx.reader.prefix+'plan-pickup:ask:'+token(ctx,plan,false,'pickup'),label);
}

function pickupPreview(ctx:Context, plan:Plan):InteractionEditReplyOptions {
  const { reader } = ctx;
  const resume = plan.gate.task.pickup?.paused;
  const action = resume ? 'resume' : 'pause';
  const lines = [
    '**'+(resume ? 'Resume' : 'Pause')+' pickup in '+displayText(plan.gate.thread.name,80).toWellFormed()+'?**',
    resume ? 'Workers can claim ready tasks again. Individual holds stay in place.' :
      'Workers cannot claim new tasks. Active work, reviews and the plan clock continue.',
    'The bridge will post your request publicly in <#'+plan.post+'> and credit <@'+reader.owner+'>.'
  ];
  const confirm = discordButton(reader.prefix+'plan-pickup:yes:'+token(ctx,plan,true,'pickup'),'Confirm '+action,ButtonStyle.Primary);
  const back = discordButton(reader.prefix+'plan:'+reader.channel+':0:0','Back to plan');
  return { content:lines.join('\n'),components:buttonRows([back,confirm]),embeds:[],
    flags:MessageFlags.SuppressEmbeds, allowedMentions:{ parse:[] } };
}

function preview(ctx: Context, plan: Plan): InteractionEditReplyOptions {
  const { reader } = ctx;
  const { done, total, cancelled } = planProgress(plan);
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
  return { content:'This preview is out of date. No request was sent. Review the current plan before confirming.',
    components:buttonRows([back]), embeds:[], allowedMentions:{ parse:[] } };
}

async function validate(ctx: Context, plan: Plan, control: RunControl) {
  if (!eligible(ctx, plan)) throw new Error();
  if (plan.stopped) return plan;
  if (control.action==='pickup' && !available(plan)) throw new Error();
  if (planProgress(plan).terminal || control.token !== token(ctx, plan, control.confirm, control.action)) return changed(ctx.reader);
  await access(ctx.reader, { post:plan.post, memberVersion:ctx.memberVersion }, plan.release);
  return undefined;
}

export async function operatorPanel(ctx: Context, plan: Plan, control: RunControl, reload: () => Promise<Plan>) {
  const { agent, reader, memberVersion } = ctx;
  const existing = await validate(ctx, plan, control);
  if (existing) return existing;
  if (!control.confirm) return control.action==='pickup' ? pickupPreview(ctx,plan) : preview(ctx, plan);
  const pickup = control.action==='pickup' ? plan.gate.task.pickup : undefined;
  const command = pickup ? pickupCommand(reader.owner,pickup) : inboxStop(reader.owner);
  return deliveries.run(plan.post, async () => {
    const status = await validate(ctx, await reload(), control);
    if (status) return status;
    const result = await agent.change(plan.post, command, {
      expected:plan.release, owner:plan.publisher, exclude:reader.exclude,
      check: async view => {
        if (forumVersion(view) !== forumVersion(plan.gate)) throw new Error();
        await ctx.recheck();
        await access(reader, { post:plan.post, memberVersion }, plan.release);
      }
    });
    const saved = await reload();
    const receipt = pickup ? saved.gate.task.pickup : saved.stopped;
    const expected = pickup ? result.pickup?.id : result.stopped?.id;
    if (!receipt || receipt.id !== expected || receipt.via !== agent.me) throw new Error();
    await access(reader, { post:plan.post, memberVersion }, receipt.id);
    return saved;
  });
}
