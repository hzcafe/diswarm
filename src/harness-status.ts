import { chmod, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import type { UsageReport } from './usage.js';

/**
 * Provider-neutral session status that an adapter can report over the harness
 * socket. Every field is optional: a missing value stays unknown, never zero.
 */
const percent = z.number().finite().min(0).max(100);
const epochSeconds = z.number().int().positive().max(1e11);
export const harnessStatus = z.strictObject({
  model: z.strictObject({ id: z.string().min(1).max(128), name: z.string().min(1).max(128).optional() }).optional(),
  effort: z.string().min(1).max(32).optional(),
  context: z.strictObject({ usedPercent: percent.nullable(), windowTokens: z.number().int().positive().nullable() }).optional(),
  costUsd: z.number().finite().nonnegative().optional(),
  limits: z.array(z.strictObject({
    id: z.string().min(1).max(32), label: z.string().min(1).max(60).optional(),
    usedPercent: percent, windowMins: z.number().int().positive().nullable(), resetsAt: epochSeconds.nullable(),
  })).max(4).optional(),
  reportedAt: epochSeconds,
});
export type HarnessStatus = z.infer<typeof harnessStatus>;

const loose = <T extends z.ZodType>(schema: T) => schema.optional().catch(undefined);
/** Claude Code status line input. Unknown fields are ignored and malformed ones dropped. */
const statusline = z.object({
  session_id: z.string(),
  model: loose(z.object({ id: loose(z.string()), display_name: loose(z.string()) })),
  effort: loose(z.object({ level: loose(z.string()) })),
  cost: loose(z.object({ total_cost_usd: loose(z.number()) })),
  context_window: loose(z.object({ used_percentage: loose(z.number().nullable()), context_window_size: loose(z.number().nullable()) })),
  rate_limits: loose(z.object({
    five_hour: loose(z.object({ used_percentage: z.number(), resets_at: loose(z.number()) })),
    seven_day: loose(z.object({ used_percentage: z.number(), resets_at: loose(z.number()) })),
  })),
});
export type ClaudeStatusline = z.infer<typeof statusline>;

const clip = (value: string | undefined, max: number) => value?.trim() ? value.trim().slice(0, max) : undefined;
const pct = (value: number | null | undefined) => typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : null;
const reset = (value: number | undefined) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 1e11 ? value : null;

export function parseClaudeStatusline(input: unknown, reportedAt = Math.floor(Date.now() / 1000)): { sessionId: string; status: HarnessStatus } {
  const s = statusline.parse(input);
  const id = clip(s.model?.id, 128);
  const limits: NonNullable<HarnessStatus['limits']> = [];
  for (const [key, mins] of [['five_hour', 300], ['seven_day', 10_080]] as const) {
    const w = s.rate_limits?.[key];
    const used = pct(w?.used_percentage);
    if (w && used !== null) limits.push({ id: key, usedPercent: used, windowMins: mins, resetsAt: reset(w.resets_at) });
  }
  const size = s.context_window?.context_window_size;
  const used = pct(s.context_window?.used_percentage);
  const cost = s.cost?.total_cost_usd;
  return { sessionId: s.session_id, status: harnessStatus.parse({
    ...(id ? { model: { id, ...(clip(s.model?.display_name, 128) ? { name: clip(s.model?.display_name, 128) } : {}) } } : {}),
    ...(clip(s.effort?.level, 32) ? { effort: clip(s.effort?.level, 32) } : {}),
    ...(s.context_window && (used !== null || size) ? { context: { usedPercent: used,
      windowTokens: typeof size === 'number' && Number.isSafeInteger(size) && size > 0 ? size : null } } : {}),
    ...(typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 ? { costUsd: cost } : {}),
    ...(limits.length ? { limits } : {}),
    reportedAt,
  }) };
}

/** Private per-session status files next to the harness socket. */
export const harnessStatusDir = (socketPath: string) => socketPath.replace(/\.sock$/, '') + '.status';
export function harnessStatusFile(socketPath: string, sessionId: string): string {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(sessionId)) throw Error('Invalid session ID.');
  return join(harnessStatusDir(socketPath), sessionId + '.json');
}

export async function writeHarnessStatus(path: string, status: HarnessStatus): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = path + '.' + process.pid + '.' + crypto.randomUUID() + '.tmp';
  const file = await open(tmp, 'wx', 0o600);
  try { await file.writeFile(JSON.stringify(status)); } finally { await file.close(); }
  try { await chmod(tmp, 0o600); await rename(tmp, path); }
  catch (error) { await rm(tmp, { force: true }); throw error; }
}

export async function readHarnessStatus(path: string): Promise<HarnessStatus | undefined> {
  const raw = await readFile(path, 'utf8').catch((e: NodeJS.ErrnoException) => { if (e.code !== 'ENOENT') throw e; });
  if (raw === undefined || raw.length > 65536) return;
  const parsed = harnessStatus.safeParse(JSON.parse(raw));
  return parsed.success ? parsed.data : undefined;
}

const knownWindows = new Set(['five_hour', 'seven_day']);
export function statusUsageReport(provider: string, status: HarnessStatus | undefined, session: boolean): UsageReport {
  if (!status) return { provider, footer: 'Reported by the session status line', groups: [],
    empty: 'No usage reported yet. Add the Diswarm status line to this session, then send a message. See docs/harnesses.md.' };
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
