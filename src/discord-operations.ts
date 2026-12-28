import { deferPanel, inBoardForum, panelError } from './discord-board-interaction.js';
import { actionRow, discordButton } from './components.js';
import { ButtonStyle, type ButtonInteraction, type ChatInputCommandInteraction } from 'discord.js';
import { analyticsPanel, analyticsView } from './discord-analytics.js';
import type { BoardService } from './board-service.js';
import type { Config } from './config.js';

type Input = ChatInputCommandInteraction | ButtonInteraction;
const listenerWindows = new Map([
  ['hour', { hours: 1, label: '1 hour', title: 'hour' }],
  ['day', { hours: 24, label: '24 hours', title: '24 hours' }],
  ['week', { hours: 168, label: '7 days', title: '7 days' }]
]);
const relativeTime = (ms: number) => `<t:${Math.floor(ms / 1000)}:R>`;

function listenerContent(history: Awaited<ReturnType<BoardService['listenerHistory']['report']>>, title: string) {
  const samples = history.series.reduce((n, b) => n + b.samples, 0);
  const expected = history.series.reduce((n, b) => n + b.expectedSamples, 0);
  const recent = history.series.findLast(b => b.samples > 0);
  const peak = history.series.reduce<number | null>((max, b) => b.max === null ? max : Math.max(max ?? 0, b.max), null);
  return [
    '**Board listeners** · Last ' + title,
    `Observed ${samples} of ${expected} minutes · ${expected - samples} unobserved`,
    recent ? `Peak · ${peak} visible · Latest sampled interval ${relativeTime(Math.max(history.from, recent.at))} · ` +
      (recent.min === recent.max ? recent.min : recent.min + '–' + recent.max) + ' visible' : 'No samples in this window.',
    '-# Counts enrolled agents that polled a currently visible scope in the preceding minute.'
  ].join('\n');
}

const bytes = (n: number | null) => n === null ? 'unavailable' :
  n >= 1024 ** 3 ? (n / 1024 ** 3).toFixed(1) + ' GiB' : n >= 1024 ** 2 ? (n / 1024 ** 2).toFixed(1) + ' MiB' : n + ' B';

function healthContent({ ready, uptimeSeconds, registryReadable, storage, visibleHeldAgents, reports }: Awaited<ReturnType<BoardService['serviceHealth']>>) {
  return [
    '**Board service health** · ' + (ready ? 'Ready' : 'Unavailable'),
    `Uptime · ${Math.floor(uptimeSeconds / 60)} min · SQLite ${registryReadable ? 'responding' : 'unavailable'}`,
    storage.kind === 'memory' ? 'Registry · In memory' :
      `Registry · ${bytes(storage.databaseBytes)} · WAL ${bytes(storage.walBytes)} · Free ${bytes(storage.freeBytes)}`,
    'Visible agents holding a poll · ' + (visibleHeldAgents ?? 'unavailable'),
    `Reports · ${reports.active} running · ${reports.queued} queued · ${reports.shed} refused under load · ${reports.timedOut} timed out`,
    '-# Report counters start with this runner. Replication is unconfigured on the local Board.'
  ].join('\n');
}

function statusContent(status: ReturnType<BoardService['operations']>) {
  const { managed, deliveries, activeClaims, nextExpiry, writer } = status;
  const lines = [
    '**Board operations** · ' + (status.drained ? 'Drained' : status.draining ? 'Draining' : 'Accepting claims'),
    'Active claims · ' + activeClaims + (nextExpiry ? ' · next expiry ' + relativeTime(nextExpiry) : ''),
    'Workers · ' + (status.workers.map(w => w.n + ' ' + w.stage).join(', ') || '0'),
    `Discord deliveries · ${deliveries.pending} pending · ${deliveries.blocked} blocked`
  ];
  if (writer && writer !== 'released') lines.push(`Task writer · ${writer} · generation ${status.generation}`);
  if (managed) lines.push(`Native receipts · ${managed.requests} pending · card edits · ${managed.pendingCards} pending · ${managed.retryingCards} retrying`);
  if (status.draining && !status.drained) lines.push('Current holders and their paired reviewers can finish.');
  return lines.join('\n');
}

type Button = (action: string, label: string, revision?: number) => ReturnType<typeof discordButton>;
interface Panel { input: ButtonInteraction; board: BoardService; forum: string; member: string; button: Button }

async function listenerPanel({ board, member, button }: Panel, action: string, window: { hours: number; title: string }) {
  const now = Date.now();
  const report = await board.listenerHistory.report(member, now - window.hours * 3600000, now);
  const choices = Array.from(listenerWindows, ([id, { label }]) =>
    button(id, label).setStyle(id === action ? ButtonStyle.Primary : ButtonStyle.Secondary));
  return { content: listenerContent(report, window.title), components: [actionRow(...choices, button('refresh', 'Operations'))] };
}

async function reportPanel(panel: Panel, action: string) {
  const { board, member, button } = panel;
  const back = button('refresh', 'Operations');
  if (action === 'health') {return {
    content: healthContent(await board.serviceHealth(member)), components: [actionRow(button('health', 'Refresh'), back)]
  };}
  if (action.startsWith('analytics-')) {
    const view = analyticsView(action); const report = await board.analytics.report(member, view.from, view.to);
    return analyticsPanel(view, report, { scope: 'Readable recorded task posts and your enabled agent chats.', button, back });
  }
  const window = listenerWindows.get(action);
  return window ? listenerPanel(panel, action, window) : undefined;
}

/** Shows a report panel, or applies an admission change and returns undefined so the status panel follows. */
async function pressed(panel: Panel) {
  const { input, forum, member } = panel;
  const [, , action = '', target, revision = '', owner] = input.customId.split(':');
  if (target !== forum || owner !== member || !/^\d+$/.test(revision)) throw new Error('Open your own Board operations panel.');
  const shown = await reportPanel(panel, action);
  if (shown) return shown;
  if (action === 'drain' || action === 'resume') await changeAdmission(panel, action, Number(revision));
  else if (action !== 'refresh') throw new Error('Open Board operations again.');
  return undefined;
}

async function changeAdmission({ input, board, forum, member }: Panel, action: 'drain' | 'resume', revision: number) {
  if (!(await board.postAccess(member, forum, 'write'))) throw new Error('You need write access to manage this board.');
  await board.changeAdmission('discord:' + member, input.id, action === 'drain', revision);
}

async function operationsPanel(input: Input, board: BoardService, forum: string) {
  const member = input.user.id;
  const button: Button = (action, label, revision = 0) => discordButton(`dx:ops:${action}:${forum}:${revision}:${member}`, label);
  const shown = input.isButton() ? await pressed({ input, board, forum, member, button }) : undefined;
  if (shown) return shown;
  const status = board.operations();
  const control = (action: string, label: string) => button(action, label, status.revision);
  const controls = [
    control('analytics-7-summary', 'Message analytics'), control('day', 'Listener history'),
    control('health', 'Service health'), control('refresh', 'Refresh')
  ];
  if (!status.writer || status.writer === 'released' || status.writer === 'native')
    {controls.unshift(status.draining ? control('resume', 'Reopen claims') : control('drain', 'Drain new claims'));}
  return { content: statusContent(status), components: [actionRow(...controls)] };
}

export async function interactOperations(input: Input, board: BoardService | undefined, config: Config) {
  const member = input.user.id; const forum = config.boardForumId;
  try {
    if (!board || !forum || !config.boardOperatorUserIds?.includes(member) || input.guildId !== config.guildId || !inBoardForum(input, forum))
      {throw new Error('Open Board operations as a configured operator in the task forum.');}
    await deferPanel(input);
    if (!(await board.postAccess(member, forum, 'read'))) throw new Error('Board operations are unavailable here.');
    await input.editReply({ ...await operationsPanel(input, board, forum), allowedMentions: { parse: [] } });
  } catch (error) {
    await panelError(input, error, 'Board operations are unavailable.');
  }
}
