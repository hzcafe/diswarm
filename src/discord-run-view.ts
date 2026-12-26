import { taskEnded } from './board.js';
import { selectRow, discordButton, pageButtons, type ControlRows } from './components.js';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, escapeMarkdown } from 'discord.js';
import { usd } from './run-budgets.js';
import { compact, countLabel } from './render.js';
import type { SwarmRuns } from './swarm-runs.js';

type RunView = Awaited<ReturnType<SwarmRuns['view']>>;
type Budget = NonNullable<RunView['budget']>;
type Metric = { label: string; limit: number | null; used: number; measured: number; format: (amount: number) => string; note?: string };

function metricLine(b: Budget, { label, limit, used, measured, format, note = '' }: Metric) {
  if (limit === null) return [];
  const amount = measured ? format(used) : 'unreported';
  const over = used > limit ? ' · ' + format(used - limit) + ' over' : '';
  return [`${label} · ${amount} / ${format(limit)} · ${measured}/${b.workers} measured${note}${over}`];
}

function budgetLines(b: Budget) {
  return [
    'Run budget · measurements from visible worker turns',
    ...metricLine(b, { label: 'Tokens', limit: b.limits.tokens, used: b.tokens, measured: b.tokenWorkers, format: n => n.toLocaleString('en-US') }),
    ...metricLine(b, { label: 'USD', limit: b.limits.usdMicros, used: b.usdMicros, measured: b.dollarWorkers, format: usd,
      note: b.estimated ? ' · includes estimated charges' : '' }),
    ...(b.workers ? [b.settled + '/' + b.workers + ' final readings'] : [])
  ];
}

function usageLines(view: RunView) {
  const usage = view.measured ? `${view.tokens.toLocaleString('en-US')} tokens from ${view.measured}/${view.workers} workers on visible tasks` : 'unreported';
  const lines = ['Session usage · ' + usage + ' · cost unreported'];
  if (view.lastReport) {lines.push(view.firstReport === view.lastReport
    ? `Last usage report <t:${view.lastReport}:R>`
    : `Oldest usage report <t:${view.firstReport}:R> · latest <t:${view.lastReport}:R>`);}
  return lines;
}

function viewLines(view: RunView, confirm: boolean) {
  const lines = [
    '**' + view.scenario + ' run** · ' + view.status,
    compact(escapeMarkdown(view.objective), 360),
    escapeMarkdown(view.repository) + ' @ `' + view.revision.slice(0, 12) + '` · ' +
      countLabel(view.slots, 'worker slot') + ' · <t:' + Math.floor(view.deadline / 1000) + ':R>'
  ];
  if (view.workerModel) lines.push('Requested model · '+escapeMarkdown(view.workerModel.model)+(view.workerModel.effort ? ' · '+escapeMarkdown(view.workerModel.effort) : ''));
  lines.push(...(view.budget ? budgetLines(view.budget) : usageLines(view)));
  if (view.reason) lines.push(view.reason);
  for (const t of view.tasks) {
    lines.push('<#' + t.channel + '> · ' + t.state + ' · ' + compact(escapeMarkdown(t.title), 100));
    if (t.sessions.length) lines.push(t.sessions.map((s) => s.role + ' · <#' + s.channel + '>').join(' · '));
  }
  if (confirm && view.canStop) lines.push('Stop new launches and interrupt this run’s active workers?');
  return lines;
}

function viewButtons(view: RunView, confirm: boolean) {
  const button = (action: string, title: string, offset = view.page, style = ButtonStyle.Secondary) =>
    discordButton(['dx', 'run', action, view.id, offset].join(':'), title, style);
  const buttons = new ActionRowBuilder<ButtonBuilder>();
  if (confirm && view.canStop) {
    return buttons.addComponents(
      button('stop', 'Confirm stop', view.page, ButtonStyle.Danger),
      button('view', 'Keep running')
    );
  }
  buttons.addComponents(pageButtons(view.page, view.more, (label, n) => button('view', label, n)));
  buttons.addComponents(button('view', 'Refresh'));
  if (view.scenario === 'Pipeline' && !view.budget && !view.workerModel) buttons.addComponents(button('join', 'Join run'));
  if (view.scenario === 'Review' && view.status === 'Completed') buttons.addComponents(button('report', 'Read report'));
  if (view.canStop) buttons.addComponents(button('ask', 'Stop run', view.page, ButtonStyle.Danger));
  return buttons;
}

function viewMenus(view: RunView): ControlRows {
  const components: ControlRows = [];
  const menu = (action: string, title: string, options: Array<{ label: string; description: string; value: string }>) => {
    if (options.length) components.push(selectRow('dx:run:' + action + ':' + view.id, title, options));
  };
  menu('guide', 'Add guidance to a task', view.tasks.filter(task => !taskEnded(task.state)).map(task => ({
    label: compact(task.title || 'Task', 90), description: 'Task ' + task.task, value: String(task.position)
  })));
  const steerOption = (task: RunView['tasks'][number], session: RunView['tasks'][number]['sessions'][number]) =>
    session.steer ? [{
      label: compact(session.role + ' · ' + (task.title || task.task), 95),
      description: 'Send to this active turn · ' + task.task, value: session.steer
    }] : [];
  menu('steer', 'Steer an active turn', view.tasks.flatMap(task => task.sessions.flatMap(session => steerOption(task, session))));
  return components;
}

/** The run card's text and controls. Confirm asks before a stop. */
export function runPanel(view: RunView, confirm: boolean) {
  const components: ControlRows = [viewButtons(view, confirm)];
  if (view.canStop && !confirm) components.push(...viewMenus(view));
  return { content: viewLines(view, confirm).join('\n'), components };
}
