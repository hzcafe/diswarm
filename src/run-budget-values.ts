import type { Connection, Item, Page, Turn } from './types.js';

/** A worker session's cumulative usage. Dollar amounts are micro-dollars. `native` is billed usage, `estimated` a list-price estimate. */
export type SessionUsage = {
  threadId: string;
  nativeUsageUsdMicros?: unknown;
  estimatedUsageUsdMicros?: unknown;
  groups?: Array<{ totalTokens?: unknown } | null>;
};
/**
 * Reads what a provider's worker sessions have used. `epoch` changes when earlier readings can no
 * longer be compared with new ones, such as after a reconnect.
 */
export interface WorkerMeter extends Connection {
  /** The session's first two turns, oldest first, with their items. A session with no input yet has none. */
  turns(thread: string): Promise<Page<Turn>>;
  usage(thread: string): Promise<SessionUsage | undefined>;
}

export type RunLimits = { tokens: number; usdMicros?: number } | { tokens?: never; usdMicros: number };
export type Basis = 'native' | 'estimated';
export type VisibleReading = { tokens: number | null; usdMicros: number | null; basis: Basis | null; settled: number } | null;
export class UnmeteredRun extends Error {}
export const count = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

function usdMicrosOf(dollars: string): number {
  const match = /^(\d+)(?:\.(\d{1,6}))?$/.exec(dollars.trim());
  const usdMicros = match && Number(match[1] + (match[2] ?? '').padEnd(6, '0'));
  if (!count(usdMicros) || usdMicros < 1) throw new Error('Enter a positive USD amount with up to six decimal places.');
  return usdMicros;
}

export function runLimits(tokens?: number | null, dollars?: string | null): RunLimits | undefined {
  if (tokens != null && (!count(tokens) || tokens < 1)) throw new Error('Choose a positive whole-token budget.');
  if (dollars == null) return tokens == null ? undefined : { tokens };
  const usdMicros = usdMicrosOf(dollars);
  return tokens == null ? { usdMicros } : { tokens, usdMicros };
}

export function usd(micros: number) {
  return '$' + (micros / 1e6).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 6 });
}

export function budgetUsage(readings: VisibleReading[]) {
  const usage = { tokens: 0, usdMicros: 0, tokenWorkers: 0, dollarWorkers: 0, estimated: 0, workers: readings.length, settled: 0 };
  for (const row of readings) {
    if (!row) continue;
    if (row.tokens !== null) {
      usage.tokens += row.tokens;
      usage.tokenWorkers++;
    }
    if (row.usdMicros !== null) {
      usage.usdMicros += row.usdMicros;
      usage.dollarWorkers++;
      if (row.basis === 'estimated') usage.estimated++;
    }
    if (row.settled) usage.settled++;
  }
  return usage;
}

/** A provider's turn page, checked because the provider's reply is outside this process. */
export function turnHistory(history: Partial<Page<Turn>> | null | undefined): Page<Turn> {
  if (!Array.isArray(history?.data)) throw new UnmeteredRun('Missing worker turn history.');
  return { ...history, data: history.data };
}

/** Answers whether the session history shows this worker's turn, alone when `exclusive`. */
export function attributes(history: Page<Turn>, worker: { id: string; turn: string }, exclusive: boolean): boolean {
  if (exclusive && (history.nextCursor || history.data.length !== 1)) return false;
  const [first] = history.data;
  if (first?.id !== worker.turn) return false;
  const items: ReadonlyArray<Item | null | undefined> | undefined = first.items;
  return Array.isArray(items) && items.some(i => i?.type === 'userMessage' && i.clientId === worker.id);
}

export function dollarsSpent(basis: Basis, baseline: number, usage: SessionUsage | undefined): number {
  const raw = basis === 'native' ? usage?.nativeUsageUsdMicros : usage?.estimatedUsageUsdMicros;
  if (!count(raw) || raw < baseline) throw new UnmeteredRun('The provider lost the worker’s original dollar meter.');
  return raw - baseline;
}

export function groupTokens(usage: SessionUsage | undefined): number | null {
  const groups = usage?.groups;
  if (!Array.isArray(groups) || !groups.length || !groups.every((g): g is { totalTokens: number } => count(g?.totalTokens))) return null;
  const sum = groups.reduce((s, g) => s + g.totalTokens, 0);
  return count(sum) ? sum : null;
}
