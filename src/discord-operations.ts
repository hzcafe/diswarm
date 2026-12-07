import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  type ButtonInteraction,
  type ChatInputCommandInteraction
} from 'discord.js';
import { messageAnalyticsPanel } from './discord-analytics.js';
import type { BoardService } from './board-service.js';
import type { Config } from './config.js';

const listenerWindows = { hour: 1, day: 24, week: 168 } as const;

function listenerPanel(
  history: Awaited<ReturnType<BoardService['listenerHistory']['report']>>,
  window: keyof typeof listenerWindows,
  forum: string,
  member: string
) {
  const samples = history.series.reduce((n, b) => n + b.samples, 0);
  const expected = history.series.reduce((n, b) => n + b.expectedSamples, 0);
  const recent = history.series.findLast((b) => b.samples > 0);
  const peak = history.series.reduce<number | null>(
    (max, b) => (b.max === null ? max : Math.max(max ?? 0, b.max)),
    null
  );
  const at = (time: number) => '<t:' + Math.floor(time / 1000) + ':R>';
  const lines = [
    '**Board listeners** · Last ' + { hour: 'hour', day: '24 hours', week: '7 days' }[window],
    'Observed ' + samples + ' of ' + expected + ' minutes · ' + (expected - samples) + ' unobserved',
    recent
      ? 'Peak · ' +
        peak +
        ' visible · Latest sampled interval ' +
        at(Math.max(history.from, recent.at)) +
        ' · ' +
        (recent.min === recent.max ? recent.min : recent.min + '–' + recent.max) +
        ' visible'
      : 'No samples in this window.',
    '-# Counts enrolled agents that polled a currently visible scope in the preceding minute.'
  ];
  const button = (action: string, label: string, selected = false) =>
    new ButtonBuilder()
      .setCustomId(['dx', 'ops', action, forum, 0, member].join(':'))
      .setLabel(label)
      .setStyle(selected ? ButtonStyle.Primary : ButtonStyle.Secondary);
  return {
    content: lines.join('\n'),
    allowedMentions: { parse: [] },
    components: [
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        button('hour', '1 hour', window === 'hour'),
        button('day', '24 hours', window === 'day'),
        button('week', '7 days', window === 'week'),
        button('refresh', 'Operations')
      )
    ]
  };
}

export async function interactOperations(
  input: ChatInputCommandInteraction | ButtonInteraction,
  board: BoardService | undefined,
  config: Config
) {
  const member = input.user.id,
    forum = config.boardForumId;
  try {
    if (
      !board ||
      !forum ||
      !config.boardOperatorUserIds?.includes(member) ||
      input.guildId !== config.guildId ||
      (input.channelId !== forum && !(input.channel?.isThread() && input.channel.parentId === forum))
    )
      throw new Error('Open Board operations as a configured operator in the task forum.');
    if (input.isButton()) await input.deferUpdate();
    else await input.deferReply({ flags: MessageFlags.Ephemeral });
    if (!(await board.postAccess(member, forum, 'read'))) throw new Error('Board operations are unavailable here.');
    if (input.isButton()) {
      const [, , action, target, revision, owner] = input.customId.split(':');
      if (target !== forum || owner !== member || !/^\d+$/.test(revision ?? ''))
        throw new Error('Open your own Board operations panel.');
      if (action === 'health') {
        const report = await board.serviceHealth(member),
          storage = report.storage;
        const bytes = (n: number | null) =>
          n === null
            ? 'unavailable'
            : n >= 1024 ** 3
              ? (n / 1024 ** 3).toFixed(1) + ' GiB'
              : n >= 1024 ** 2
                ? (n / 1024 ** 2).toFixed(1) + ' MiB'
                : n + ' B';
        const button = (action: string, label: string) =>
          new ButtonBuilder()
            .setCustomId(['dx', 'ops', action, forum, 0, member].join(':'))
            .setLabel(label)
            .setStyle(ButtonStyle.Secondary);
        await input.editReply({
          content: [
            '**Board service health** · ' + (report.ready ? 'Ready' : 'Unavailable'),
            'Uptime · ' +
              Math.floor(report.uptimeSeconds / 60) +
              ' min · SQLite ' +
              (report.registryReadable ? 'responding' : 'unavailable'),
            storage.kind === 'memory'
              ? 'Registry · In memory'
              : 'Registry · ' +
                bytes(storage.databaseBytes) +
                ' · WAL ' +
                bytes(storage.walBytes) +
                ' · Free ' +
                bytes(storage.freeBytes),
            'Visible agents holding a poll · ' + (report.visibleHeldAgents ?? 'unavailable'),
            'Reports · ' +
              report.reports.active +
              ' running · ' +
              report.reports.queued +
              ' queued · ' +
              report.reports.shed +
              ' refused under load · ' +
              report.reports.timedOut +
              ' timed out',
            '-# Report counters start with this runner. Replication is unconfigured on the local Board.'
          ].join('\n'),
          allowedMentions: { parse: [] },
          components: [
            new ActionRowBuilder<ButtonBuilder>().addComponents(
              button('health', 'Refresh'),
              button('refresh', 'Operations')
            )
          ]
        });
        return;
      }
      if (action?.startsWith('analytics-')) {
        await input.editReply(await messageAnalyticsPanel(board, action, forum, member));
        return;
      }
      if (action === 'hour' || action === 'day' || action === 'week') {
        const now = Date.now();
        const report = await board.listenerHistory.report(member, now - listenerWindows[action] * 3600000, now);
        await input.editReply(listenerPanel(report, action, forum, member));
        return;
      }
      if (action === 'drain' || action === 'resume') {
        if (!(await board.postAccess(member, forum, 'write')))
          throw new Error('You need write access to manage this board.');
        await board.changeAdmission('discord:' + member, input.id, action === 'drain', Number(revision));
      } else if (action !== 'refresh') throw new Error('Open Board operations again.');
    }
    const status = board.operations();
    const button = (action: string, label: string, style: ButtonStyle) =>
      new ButtonBuilder()
        .setCustomId(['dx', 'ops', action, forum, status.revision, member].join(':'))
        .setLabel(label)
        .setStyle(style);
    const workers = status.workers.map((w) => w.n + ' ' + w.stage).join(', ') || '0';
    const lines = [
      '**Board operations** · ' + (status.drained ? 'Drained' : status.draining ? 'Draining' : 'Accepting claims'),
      'Active claims · ' +
        status.activeClaims +
        (status.nextExpiry ? ' · next expiry <t:' + Math.floor(status.nextExpiry / 1000) + ':R>' : ''),
      'Workers · ' + workers,
      'Discord deliveries · ' + status.deliveries.pending + ' pending · ' + status.deliveries.blocked + ' blocked'
    ];
    if (status.writer && status.writer !== 'released')
      lines.push('Task writer · ' + status.writer + ' · generation ' + status.generation);
    if (status.managed)
      lines.push(
        'Native receipts · ' +
          status.managed.requests +
          ' pending · card edits · ' +
          status.managed.pendingCards +
          ' pending · ' +
          status.managed.retryingCards +
          ' retrying'
      );
    if (status.draining && !status.drained) lines.push('Current holders and their paired reviewers can finish.');
    await input.editReply({
      content: lines.join('\n'),
      allowedMentions: { parse: [] },
      components: [
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          ...(!status.writer || status.writer === 'released' || status.writer === 'native'
            ? [
                button(
                  status.draining ? 'resume' : 'drain',
                  status.draining ? 'Reopen claims' : 'Drain new claims',
                  ButtonStyle.Secondary
                )
              ]
            : []),
          button('analytics-7-summary', 'Message analytics', ButtonStyle.Secondary),
          button('day', 'Listener history', ButtonStyle.Secondary),
          button('health', 'Service health', ButtonStyle.Secondary),
          button('refresh', 'Refresh', ButtonStyle.Secondary)
        )
      ]
    });
  } catch (error) {
    const payload = {
      content: error instanceof Error ? error.message : 'Board operations are unavailable.',
      components: [],
      allowedMentions: { parse: [] }
    };
    if (input.deferred || input.replied) await input.editReply(payload);
    else await input.reply({ ...payload, flags: MessageFlags.Ephemeral });
  }
}
