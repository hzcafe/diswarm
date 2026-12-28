import { escapeMarkdown } from 'discord.js';
import { card, compact } from './render.js';
import type { AccountRateLimits, Delivery, RateLimitSnapshot, RateLimitWindow, TokenUsageSnapshot } from './types.js';

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const count = (value: unknown): value is number => finite(value) && Number.isSafeInteger(value) && value >= 0;
const number = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 });
const label = (value: string) => escapeMarkdown(compact(value.replace(/\s+/g, ' '), 60));
const record = (value: unknown): Partial<Record<string, unknown>> | undefined =>
  value && typeof value === 'object' ? Object.fromEntries(Object.entries(value)) : undefined;

function contextReading(usage: Partial<Record<string, unknown>>): TokenUsageSnapshot['context'] {
  // The latest response's tokens are what the context window holds now.
  const last = record(usage.last)?.totalTokens; const window = usage.modelContextWindow;
  return count(last) && count(window) && window > 0 ? { usedPercent: Math.min(100, last / window * 100), windowTokens: window } : undefined;
}

/** The reported counters. A counter that was not reported stays absent. */
export function tokenUsageSnapshot(value: unknown, reportedAt = Math.floor(Date.now() / 1000)): TokenUsageSnapshot | null {
  const usage = record(value);
  const total = record(usage?.total);
  if (!usage || !total) return null;
  const { totalTokens, inputTokens, outputTokens } = total;
  if (!count(totalTokens) || !count(inputTokens) || !count(outputTokens)) return null;
  const context = contextReading(usage);
  return { total: { totalTokens, inputTokens, outputTokens }, ...(context ? { context } : {}), reportedAt };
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

function reportTone(report: UsageReport): 'danger' | 'warning' | 'info' {
  const windows = report.groups.flatMap(g => g.windows.map(w => w.window));
  const percentages = windows.map(remaining).filter((v): v is number => v !== null);
  if (report.blocked || report.reached || percentages.some(p => p === 0)) return 'danger';
  return report.unavailable || !percentages.length || percentages.some(p => p <= 20) ? 'warning' : 'info';
}

function groupLines(group: UsageGroup, now: number): string[] {
  if (!group.windows.length) return [`**${label(group.label || 'Account')}** · Allowance unavailable`];
  const prefix = group.label ? `${label(group.label)} · ` : '';
  return group.windows.map(w => windowLines(w.window, w.fallback, prefix, now));
}

function limitLines(report: UsageReport, now: number): string[] {
  const lines: string[] = [];
  if (report.blocked) lines.push('**Included usage is currently blocked by an account limit.**');
  else if (report.reached) lines.push('**An account limit has been reached.**');
  if (report.unavailable) lines.push(report.unavailable);
  for (const group of report.groups) lines.push(...groupLines(group, now));
  if (!report.groups.length && !report.unavailable) lines.push(report.empty ?? 'Account allowance unavailable for this connection.');
  if (report.hiddenGroups) lines.push(`-# ${report.hiddenGroups} additional limit groups not shown.`);
  return lines;
}

function contextLine(context: UsageReport['context']): string[] {
  if (!context || !finite(context.usedPercent)) return [];
  const used = Math.max(0, Math.min(100, context.usedPercent));
  const size = count(context.windowTokens) && context.windowTokens > 0 ? ` of ${number.format(context.windowTokens)} tokens` : '';
  return [`**Context · ${number.format(used)}% used**${size ? `\n-# Context window${size}` : ''}`];
}

function costLine(cost: UsageReport['cost']): string[] {
  if (!cost || !finite(cost.usd) || cost.usd < 0) return [];
  const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: cost.usd < 1 ? 4 : 2 }).format(cost.usd);
  return [`**Session cost · ${usd}${cost.estimate ? ' estimated' : ''}**${cost.estimate ? `\n-# ${cost.note ?? 'Client-side estimate at list price, not a bill'}` : ''}`];
}

function sessionLine(session: UsageReport['session']): string[] {
  if (session) {
    return [`**Session tokens · ${number.format(session.total.totalTokens)} used**\n-# ${number.format(session.total.inputTokens)} in · ${number.format(session.total.outputTokens)} out · Last reported <t:${session.reportedAt}:R>`];
  }
  return session === null ? ['-# Session tokens will appear after the next usage update.'] : [];
}

export function usageReportCard(report: UsageReport, now = Math.floor(Date.now() / 1000)): Delivery {
  const lines = [...limitLines(report, now), ...contextLine(report.context), ...costLine(report.cost), ...sessionLine(report.session)];
  if (count(report.reportedAt) && report.reportedAt > 0) lines.push(`-# Last reported <t:${report.reportedAt}:R>`);
  return card(lines.join('\n\n'), { title: `${report.provider} usage`, tone: reportTone(report), footer: report.footer });
}

function limitBuckets(limits: AccountRateLimits | null): Array<[string, RateLimitSnapshot]> {
  const all = Object.entries(limits?.rateLimitsByLimitId ?? {})
    .filter((entry): entry is [string, RateLimitSnapshot] => !!entry[1]);
  if (!all.length && limits?.rateLimits) all.push([limits.rateLimits.limitId ?? '', limits.rateLimits]);
  return all;
}

function bucketGroup([key, bucket]: [string, RateLimitSnapshot], several: boolean): UsageGroup {
  const labelled = several || (key && key !== 'codex') || !(bucket.primary || bucket.secondary);
  return {
    label: labelled ? bucket.limitName || key : undefined,
    windows: [bucket.primary && { window: bucket.primary, fallback: 'Primary' }, bucket.secondary && { window: bucket.secondary, fallback: 'Secondary' }]
      .filter((w): w is UsageWindow => !!w),
  };
}

/** What a usage card shows beside the account snapshot. */
export interface UsageCardOptions {
  session?: TokenUsageSnapshot | null;
  unavailable?: string;
  now?: number;
  cost?: UsageReport['cost'];
}

/** Map a Codex account snapshot plus its independently timestamped session counter. */
export function codexUsageReport(limits: AccountRateLimits | null, options: Omit<UsageCardOptions, 'now'> = {}): UsageReport {
  const { session, unavailable, cost } = options;
  const all = limitBuckets(limits);
  const groups = all.slice(0, 4).map(entry => bucketGroup(entry, all.length > 1));
  return { provider: 'Codex', footer: 'Host account · Shared across sessions', groups, unavailable, session,
    ...(session?.context ? { context: session.context } : {}), ...(cost ? { cost } : {}),
    blocked: limits?.ordinaryUsageAllowed === false, reached: all.some(([, b]) => b.spendControlReached || b.rateLimitReachedType),
    hiddenGroups: Math.max(0, all.length - 4) };
}

/** A fresh account snapshot plus an independently timestamped session counter. */
export function usageCard(limits: AccountRateLimits | null, options: UsageCardOptions = {}): Delivery {
  return usageReportCard(codexUsageReport(limits, options), options.now);
}
