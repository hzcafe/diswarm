import { actionRow } from './components.js';
import { type ButtonBuilder, ButtonStyle, escapeMarkdown } from 'discord.js';
import type { ConversationAnalytics } from './conversation-analytics.js';

type Report = ReturnType<ConversationAnalytics['result']>;
const windows = [1, 7, 30] as const;
const actionId = (days: number, section: string) => `analytics-${days}-${section}`;
const actor = (id: string) =>
  id.startsWith('discord:') ? '<@' + id.slice(8) + '>' :
    id.startsWith('agent:') ? 'Agent ' + id.slice(6, 14) :
      id === 'other' ? 'Other' : id.replace(/[^\w:+.-]/g, '').slice(0, 45);
const duration = (seconds: number | null) =>
  seconds === null ? '—' : seconds >= 60 ? (seconds / 60).toFixed(1) + ' min' : Number(seconds.toFixed(2)) + ' s';

const sections = {
  summary: ['Summary', ({ messages, responses, files }) => [
    `${messages.messages} messages · ${messages.words} words`,
    `${messages.people} by members · ${messages.agents} by agents · ${messages.other} by other accounts`,
    `${responses.answered} of ${responses.requests} addressed requests answered · Median ${duration(responses.medianSeconds)}`,
    `${files.count} published files · ${files.bytes} bytes`
  ]],
  daily: ['Daily', ({ messages }, days) => {
    const lines = messages.daily.slice(-7).map(d =>
      `${new Date(d.at).toISOString().slice(0, 10)} · ${d.messages} messages · ${d.words} words`);
    if (days > 7) lines.push('-# Showing the latest seven days. The host export includes the full window.');
    return lines;
  }],
  responses: ['Responses', ({ responses }) => [
    `${responses.answered} answered · ${responses.unanswered} unanswered`,
    `Median ${duration(responses.medianSeconds)} · 90th percentile ${duration(responses.p90Seconds)}`,
    ...responses.byAgent.slice(0, 5).map(a =>
      `${actor(a.agent)} · ${a.answered}/${a.requests} answered · Median ${duration(a.medianSeconds)}`)
  ]],
  interactions: ['Interactions', ({ interactions }) => [
    `${interactions.total} member–agent interactions`,
    ...interactions.links.slice(0, 5).map(i =>
      `${actor(i.source)} ↔ ${actor(i.target)} · ${i.dms} chat · ${i.replies} replies · ${i.mentions} mentions`)
  ]],
  files: ['Files', ({ files }) => [
    `${files.count} published attachments · ${files.bytes} bytes`,
    ...files.byUploader.slice(0, 5).map(a => `${actor(a.actor)} · ${a.count} files · ${a.bytes} bytes`)
  ]],
  contributors: ['Contributors', ({ channels, posters }) => [
    '**Channels**',
    ...channels.slice(0, 4).map(c => {
      const name = /^\d{15,20}$/.test(c.channel) ? '<#' + c.channel + '>' : escapeMarkdown(c.channel.slice(0, 60));
      return `${name} · ${c.messages} messages · ${c.posters} contributors`;
    }),
    '**Contributors**',
    ...posters.slice(0, 4).map(p => `${actor(p.actor)} · ${p.messages} messages`),
    ...(!posters.length ? ['No contributions in this window.'] : [])
  ]]
} satisfies Record<string, [label: string, lines: (report: Report, days: number) => string[]]>;

const pages = new Map(Object.entries(sections).flatMap(([section, [label, lines]]) =>
  windows.map(days => [actionId(days, section), { section, label, lines, days }] as const)));

export function analyticsView(action: string) {
  const page = pages.get(action);
  if (!page) throw new Error('Reopen Board analytics.');
  const to = Date.now(); const from = (Math.ceil(to / 86_400_000) - page.days) * 86_400_000;
  return { ...page, from, to };
}

export function analyticsPanel(view: ReturnType<typeof analyticsView>, report: Report, controls: {
  scope: string; button: (action: string, label: string) => ButtonBuilder; back: ButtonBuilder;
}) {
  const { days, section, label, lines } = view;
  const content = [
    `**Board message analytics** · ${label} · ${days}${days === 1 ? ' UTC day' : ' UTC days'}`,
    ...lines(report, days), '-# ' + controls.scope
  ].join('\n');
  const button = (period: number, id: string, title: string, selected: boolean) =>
    controls.button(actionId(period, id), title).setStyle(selected ? ButtonStyle.Primary : ButtonStyle.Secondary);
  const tabs = Object.entries(sections).map(([id, [title]]) => button(days, id, title, id === section));
  const periods = windows.map(d => button(d, section, d + (d === 1 ? ' day' : ' days'), d === days));
  return { content, components: [actionRow(...tabs.slice(0, 5)), actionRow(...tabs.slice(5), ...periods, controls.back)] };
}
