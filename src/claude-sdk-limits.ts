import { z } from 'zod';
import type { HarnessStatus } from './harness-status.js';

export type Limit = NonNullable<HarnessStatus['limits']>[number];

const windows: Record<string, Pick<Limit, 'windowMins' | 'label'>> = {
  five_hour: { windowMins: 300 }, seven_day: { windowMins: 10_080 }, seven_day_opus: { windowMins: 10_080, label: 'Opus' },
  seven_day_sonnet: { windowMins: 10_080, label: 'Sonnet' }, seven_day_overage_included: { windowMins: 10_080, label: 'Overage included' },
  overage: { windowMins: null, label: 'Overage' },
};
const windowOrder = Object.keys(windows);

export function mergedLimits(known: Limit[] | undefined, updates: Limit[]): Limit[] {
  const kept = (known ?? []).filter(l => !updates.some(u => u.id === l.id));
  return [...kept, ...updates].toSorted((a, b) => windowOrder.indexOf(a.id) - windowOrder.indexOf(b.id)).slice(0, 4);
}

export const eventWindows = z.object({ unifiedWindows: z.record(z.string(), z.unknown()).catch({}) });
const reportedWindow = {
  event: z.object({ utilization: z.number(), resetsAt: z.number().positive().nullable().catch(null) }).transform(({ utilization, resetsAt }) => ({
    percent: utilization * 100, resetsAt: resetsAt === null ? null : Math.floor(resetsAt > 1e11 ? resetsAt / 1000 : resetsAt),
  })),
  account: z.object({ utilization: z.number(), resets_at: z.string().catch('') }).transform(({ utilization, resets_at }) => {
    const ms = Date.parse(resets_at);
    return { percent: utilization, resetsAt: Number.isFinite(ms) ? Math.floor(ms / 1000) : null };
  }),
};

export function reportedLimits(source: keyof typeof reportedWindow, entries: Array<[string, unknown]>): Limit[] {
  return entries.flatMap(([id, entry]) => {
    const value = reportedWindow[source].safeParse(entry).data;
    const known = Object.hasOwn(windows, id) ? windows[id] : undefined;
    return value && known ? [{ id, ...known, resetsAt: value.resetsAt, usedPercent: Math.max(0, Math.min(100, value.percent)) }] : [];
  });
}
