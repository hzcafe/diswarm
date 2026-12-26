import type { Database } from 'bun:sqlite';
import { liveUsage, validCost } from './claude-query.js';
import { threadUsage, turnItems, type TurnRow } from './claude-worker-db.js';
import type { Running } from './claude-worker-turn.js';
import type { WorkerMeter } from './run-budgets.js';

interface MeterSource { db: Database; epoch: string; running: ReadonlyMap<string, Running>; log: (text: string) => void }

/**
 * What the running turn has cost so far, in micro-dollars. The SDK marks this request experimental,
 * so a query without it, or one that fails, leaves the cost to arrive with the turn's result.
 * The spending cap given to Claude holds the budget either way.
 */
async function costSoFar(run: Running, source: MeterSource): Promise<number | undefined> {
  try {
    const report = await liveUsage(run.query);
    const cost = sessionCost(report);
    return validCost(cost) ? run.baseUsdMicros + Math.round(cost * 1e6) : undefined;
  } catch (error) {
    // A turn that ends while the request is in flight closes the query. Its result carries the cost.
    if (source.running.has(run.turn)) source.log('Claude worker cost: ' + String(error));
    return undefined;
  }
}

/** The SDK's types promise a session report, but this experimental request can answer without one. */
function sessionCost(report: { session?: { total_cost_usd?: unknown } } | undefined): unknown {
  return report?.session?.total_cost_usd;
}

/** The meter the swarm reads a Claude worker's turns and spend from. */
export function workerMeter(source: MeterSource): WorkerMeter {
  const { db } = source;
  return {
    connected: true, epoch: source.epoch,
    turns: async thread => {
      const rows = db.query<TurnRow, [string]>('SELECT * FROM claude_worker_turns WHERE thread=? ORDER BY at, rowid LIMIT 3').all(thread);
      return { data: rows.slice(0, 2).map(r => ({ id: r.turn, status: r.status, items: turnItems(r) })), nextCursor: rows.length > 2 ? 'more' : null };
    },
    // Claude Code prices its own usage at list price, so the dollar figure is an estimate.
    usage: async thread => {
      const run = [...source.running.values()].find(r => r.thread === thread);
      const spent = run && await costSoFar(run, source);
      if (run && spent !== undefined) db.query('UPDATE claude_worker_turns SET usdMicros=MAX(usdMicros,?) WHERE turn=?').run(spent, run.turn);
      const used = threadUsage(db, thread);
      return { threadId: thread, estimatedUsageUsdMicros: used.usdMicros, groups: used.turns ? [{ totalTokens: used.tokens }] : [] };
    },
  };
}
