import { escapeMarkdown } from 'discord.js';
import { card, compact } from './render.js';
import type { AccountRateLimits, Delivery, RateLimitSnapshot, RateLimitWindow, TokenUsageSnapshot } from './types.js';

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const count = (value: unknown): value is number => finite(value) && Number.isSafeInteger(value) && value >= 0;
const number = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 });
const label = (value: string) => escapeMarkdown(compact(value.replace(/\s+/g, ' '), 60));

/** The reported counters. A counter that was not reported stays absent. */
export function tokenUsageSnapshot(value: unknown, reportedAt = Math.floor(Date.now() / 1000)): TokenUsageSnapshot | null {
  const usage = value as { total?: TokenUsageSnapshot['total']; last?: { totalTokens?: unknown }; modelContextWindow?: unknown } | null;
  const total = usage?.total;
  if (!total || !count(total.totalTokens) || !count(total.inputTokens) || !count(total.outputTokens)) return null;
  // The latest response's tokens are what the context window holds now.
  const last = usage.last?.totalTokens; const window = usage.modelContextWindow;
  const context = count(last) && count(window) && window > 0 ? { usedPercent: Math.min(100, last / window * 100), windowTokens: window } : undefined;
  return { total: { totalTokens: total.totalTokens, inputTokens: total.inputTokens, outputTokens: total.outputTokens }, ...(context ? { context } : {}), reportedAt };
}

function windowName(window: RateLimitWindow, fallback: string): string {
  const mins = window.windowDurationMins;
  if (!finite(mins) || mins <= 0) return fallback;
  if (mins === 10_080) return 'Weekly';
  if (mins === 1440) return 'Daily';
  if (mins % 1440 === 0) return `${number.format(mins / 1440)}-day`;
  if (mins % 60 === 0) return `${number.format(mins / 60)}-hour`;
  return `${number.format(mins)}-minute`;
}

function remaining(window: RateLimitWindow): number | null {
  return finite(window.usedPercent) ? Math.max(0, Math.min(100, 100 - window.usedPercent)) : null;
}

function windowLines(window: RateLimitWindow, fallback: string, prefix: string, now: number): string {
  const left = remaining(window);
  const title = `${prefix}${windowName(window, fallback)} allowance`;
  if (left === null) return `**${title}** · Usage unavailable`;
  // Ten native emoji segments fit on mobile and render outside code formatting.
  // Segments are floored: rounding up would show more allowance than is left.
  const filled = Math.floor(left / 10);
  const color = left <= 10 ? '🟥' : left <= 20 ? '🟨' : '🟦';
  const bar = color.repeat(filled) + '⬛'.repeat(10 - filled);
  const percent = left > 0 && left < 0.1 ? '<0.1' : number.format(left < 100 ? Math.min(left, 99.9) : left);
  let reset = 'Reset time unavailable';
  if (count(window.resetsAt) && window.resetsAt > 0) {
    reset = window.resetsAt > now ? `Resets <t:${window.resetsAt}:R>` : 'Reset time passed · Run `/diswarm usage` to check again';
  }
  return `**${title} · ${percent}% left**\n${bar}\n-# ${reset}`;
}

export interface UsageWindow { window: RateLimitWindow; fallback: string }
export interface UsageGroup {
  /** Shown before each window title, or alone when the group reports no windows. */
  label?: string;
  windows: UsageWindow[];
}
/** Provider-neutral usage. Absent fields stay unrendered; nothing becomes zero. */
export interface UsageReport {
  provider: string;
  footer: string;
  blocked?: boolean;
  reached?: boolean;
  unavailable?: string;
  groups: UsageGroup[];
  hiddenGroups?: number;
  /** Shown when no group and no `unavailable` notice exists. */
  empty?: string;
  session?: TokenUsageSnapshot | null;
  context?: { usedPercent: number | null; windowTokens: number | null };
  cost?: { usd: number; estimate: boolean; note?: string };
  reportedAt?: number;
}

export function usageReportCard(report: UsageReport, now = Math.floor(Date.now() / 1000)): Delivery {
  const windows = report.groups.flatMap(g => g.windows.map(w => w.window));
  const percentages = windows.map(remaining).filter((v): v is number => v !== null);
  const tone = report.blocked || report.reached || percentages.some(p => p === 0) ? 'danger'
    : report.unavailable || !percentages.length || percentages.some(p => p <= 20) ? 'warning' : 'info';
  const lines: string[] = [];
  if (report.blocked) lines.push('**Included usage is currently blocked by an account limit.**');
  else if (report.reached) lines.push('**An account limit has been reached.**');
  if (report.unavailable) lines.push(report.unavailable);
  for (const group of report.groups) {
    const prefix = group.label ? `${label(group.label)} · ` : '';
    for (const w of group.windows) lines.push(windowLines(w.window, w.fallback, prefix, now));
    if (!group.windows.length) lines.push(`**${label(group.label || 'Account')}** · Allowance unavailable`);
  }
  if (!report.groups.length && !report.unavailable) lines.push(report.empty ?? 'Account allowance unavailable for this connection.');
  if (report.hiddenGroups) lines.push(`-# ${report.hiddenGroups} additional limit groups not shown.`);
  if (report.context && finite(report.context.usedPercent)) {
    const used = Math.max(0, Math.min(100, report.context.usedPercent));
    const size = count(report.context.windowTokens) && report.context.windowTokens > 0 ? ` of ${number.format(report.context.windowTokens)} tokens` : '';
    lines.push(`**Context · ${number.format(used)}% used**${size ? `\n-# Context window${size}` : ''}`);
  }
  if (report.cost && finite(report.cost.usd) && report.cost.usd >= 0) {
    const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: report.cost.usd < 1 ? 4 : 2 }).format(report.cost.usd);
    lines.push(`**Session cost · ${usd}${report.cost.estimate ? ' estimated' : ''}**${report.cost.estimate ? `\n-# ${report.cost.note ?? 'Client-side estimate at list price, not a bill'}` : ''}`);
  }
  if (report.session) {
    lines.push(`**Session tokens · ${number.format(report.session.total.totalTokens)} used**\n-# ${number.format(report.session.total.inputTokens)} in · ${number.format(report.session.total.outputTokens)} out · Last reported <t:${report.session.reportedAt}:R>`);
  } else if (report.session === null) {
    lines.push('-# Session tokens will appear after the next usage update.');
  }
  if (count(report.reportedAt) && report.reportedAt > 0) lines.push(`-# Last reported <t:${report.reportedAt}:R>`);
  return card(lines.join('\n\n'), { title: `${report.provider} usage`, tone, footer: report.footer });
}

/** Map a Codex account snapshot plus its independently timestamped session counter. */
export function codexUsageReport(limits: AccountRateLimits | null, session?: TokenUsageSnapshot | null, unavailable?: string, cost?: UsageReport['cost']): UsageReport {
  const all = Object.entries(limits?.rateLimitsByLimitId ?? {})
    .filter((entry): entry is [string, RateLimitSnapshot] => !!entry[1]);
  if (!all.length && limits?.rateLimits) all.push([limits.rateLimits.limitId ?? '', limits.rateLimits]);
  const groups = all.slice(0, 4).map(([key, bucket]): UsageGroup => ({
    label: all.length > 1 || (key && key !== 'codex') || !(bucket.primary || bucket.secondary) ? bucket.limitName || key : undefined,
    windows: [bucket.primary && { window: bucket.primary, fallback: 'Primary' }, bucket.secondary && { window: bucket.secondary, fallback: 'Secondary' }]
      .filter((w): w is UsageWindow => !!w),
  }));
  return { provider: 'Codex', footer: 'Host account · Shared across sessions', groups, unavailable, session,
    ...(session?.context ? { context: session.context } : {}), ...(cost ? { cost } : {}),
    blocked: limits?.ordinaryUsageAllowed === false, reached: all.some(([, b]) => b.spendControlReached || b.rateLimitReachedType),
    hiddenGroups: Math.max(0, all.length - 4) };
}

/** A fresh account snapshot plus an independently timestamped session counter. */
export function usageCard(limits: AccountRateLimits | null, session?: TokenUsageSnapshot | null,
  unavailable?: string, now = Math.floor(Date.now() / 1000), cost?: UsageReport['cost']): Delivery {
  return usageReportCard(codexUsageReport(limits, session, unavailable, cost), now);
}
