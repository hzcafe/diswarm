import type { UsageReport } from './usage.js';

/** What a session last reported about itself. A missing value is unknown, never zero. */
export interface HarnessStatus {
  model?: { id: string; name?: string };
  effort?: string;
  context?: { usedPercent: number | null; windowTokens: number | null };
  costUsd?: number;
  limits?: Array<{ id: string; label?: string; usedPercent: number; windowMins: number | null; resetsAt: number | null }>;
  /** Epoch seconds. */
  reportedAt: number;
}

const knownWindows = new Set(['five_hour', 'seven_day']);
export function statusUsageReport(provider: string, status: HarnessStatus | undefined, session: boolean): UsageReport {
  if (!status) return { provider, footer: 'Reported by the session', groups: [],
    empty: 'Usage appears after the session answers its first message.' };
  const groups = (status.limits ?? []).map(l => ({
    ...(knownWindows.has(l.id) ? {} : { label: l.label ?? l.id }),
    windows: [{ window: { usedPercent: l.usedPercent, windowDurationMins: l.windowMins, resetsAt: l.resetsAt }, fallback: l.label ?? 'Account' }],
  }));
  return {
    provider, groups, reportedAt: status.reportedAt,
    footer: session ? 'Subscription allowance · Reported by this session' : 'Subscription allowance · Latest session report',
    empty: 'Allowance windows are not reported for this account or session yet.',
    ...(session && status.context ? { context: status.context } : {}),
    ...(session && status.costUsd !== undefined ? { cost: { usd: status.costUsd, estimate: true } } : {}),
  };
}
