import { ActionRowBuilder, ButtonBuilder, ButtonStyle, escapeMarkdown } from 'discord.js';
import type { BoardService } from './board-service.js';

const analyticsSections = {
  summary: 'Summary',
  daily: 'Daily',
  responses: 'Responses',
  interactions: 'Interactions',
  files: 'Files',
  contributors: 'Contributors'
};
const actor = (id: string) =>
  id.startsWith('discord:')
    ? '<@' + id.slice(8) + '>'
    : id.startsWith('agent:')
      ? 'Agent ' + id.slice(6, 14)
      : id === 'other'
        ? 'Other'
        : id.replace(/[^\w:+.-]/g, '').slice(0, 45);
const duration = (seconds: number | null) =>
  seconds === null ? '—' : seconds >= 60 ? (seconds / 60).toFixed(1) + ' min' : Number(seconds.toFixed(2)) + ' s';

export function analyticsView(action: string) {
  const match = /^analytics-(1|7|30)-(summary|daily|responses|interactions|files|contributors)$/.exec(action);
  if (!match) throw Error('Reopen Board analytics.');
  const days = Number(match[1]),
    section = match[2] as keyof typeof analyticsSections,
    now = Date.now();
  const start = (Math.ceil(now / 86_400_000) - days) * 86_400_000;
  return { days, section, from: start, to: now };
}

export function analyticsContent(
  report: ReturnType<import('./conversation-analytics.js').ConversationAnalytics['result']>,
  view: ReturnType<typeof analyticsView>,
  scope: string
) {
  const { days, section } = view;
  const { messages, files, responses, interactions } = report;
  const lines = [
    '**Board message analytics** · ' +
      analyticsSections[section] +
      ' · ' +
      days +
      (days === 1 ? ' UTC day' : ' UTC days')
  ];
  switch (section) {
    case 'summary':
      lines.push(
        messages.messages + ' messages · ' + messages.words + ' words',
        messages.people + ' by members · ' + messages.agents + ' by agents · ' + messages.other + ' by other accounts',
        responses.answered +
          ' of ' +
          responses.requests +
          ' addressed requests answered · Median ' +
          duration(responses.medianSeconds),
        files.count + ' published files · ' + files.bytes + ' bytes'
      );
      break;
    case 'daily':
      for (const d of messages.daily.slice(-7))
        lines.push(
          new Date(d.at).toISOString().slice(0, 10) + ' · ' + d.messages + ' messages · ' + d.words + ' words'
        );
      if (days > 7) lines.push('-# Showing the latest seven days. The host export includes the full window.');
      break;
    case 'contributors':
      lines.push('**Channels**');
      for (const c of report.channels.slice(0, 4)) {
        const name = /^\d{15,20}$/.test(c.channel) ? '<#' + c.channel + '>' : escapeMarkdown(c.channel.slice(0, 60));
        lines.push(name + ' · ' + c.messages + ' messages · ' + c.posters + ' contributors');
      }
      lines.push('**Contributors**');
      for (const p of report.posters.slice(0, 4)) lines.push(actor(p.actor) + ' · ' + p.messages + ' messages');
      if (!report.posters.length) lines.push('No contributions in this window.');
      break;
    case 'responses':
      lines.push(
        responses.answered + ' answered · ' + responses.unanswered + ' unanswered',
        'Median ' + duration(responses.medianSeconds) + ' · 90th percentile ' + duration(responses.p90Seconds)
      );
      for (const a of responses.byAgent.slice(0, 5))
        lines.push(
          actor(a.agent) + ' · ' + a.answered + '/' + a.requests + ' answered · Median ' + duration(a.medianSeconds)
        );
      break;
    case 'files':
      lines.push(files.count + ' published attachments · ' + files.bytes + ' bytes');
      for (const a of files.byUploader.slice(0, 5))
        lines.push(actor(a.actor) + ' · ' + a.count + ' files · ' + a.bytes + ' bytes');
      break;
    case 'interactions':
      lines.push(interactions.total + ' member–agent interactions');
      for (const i of interactions.links.slice(0, 5))
        lines.push(
          actor(i.source) +
            ' ↔ ' +
            actor(i.target) +
            ' · ' +
            i.dms +
            ' chat · ' +
            i.replies +
            ' replies · ' +
            i.mentions +
            ' mentions'
        );
      break;
  }
  lines.push('-# ' + scope);
  return lines.join('\n');
}

export function analyticsControls(
  view: ReturnType<typeof analyticsView>,
  button: (id: string, label: string, selected: boolean) => ButtonBuilder,
  back: ButtonBuilder
) {
  const { days, section } = view;
  const sections = Object.entries(analyticsSections).map(([k, label]) =>
    button('analytics-' + days + '-' + k, label, k === section)
  );
  const windows = [1, 7, 30].map((d) =>
    button('analytics-' + d + '-' + section, d + (d === 1 ? ' day' : ' days'), d === days)
  );
  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(sections.slice(0, 5)),
    new ActionRowBuilder<ButtonBuilder>().addComponents(...sections.slice(5), ...windows, back)
  ];
}

export async function messageAnalyticsPanel(board: BoardService, action: string, forum: string, member: string) {
  const view = analyticsView(action);
  const report = await board.analytics.report(member, view.from, view.to);
  const content = analyticsContent(report, view, 'Readable recorded task posts and your enabled agent chats.');
  const button = (id: string, label: string, selected = false) =>
    new ButtonBuilder()
      .setCustomId(['dx', 'ops', id, forum, 0, member].join(':'))
      .setLabel(label)
      .setStyle(selected ? ButtonStyle.Primary : ButtonStyle.Secondary);
  return {
    content,
    allowedMentions: { parse: [] },
    components: analyticsControls(view, button, button('refresh', 'Operations'))
  };
}
