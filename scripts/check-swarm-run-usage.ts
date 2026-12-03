import { registryPath } from '../src/install.js';
// Read the meters for a single recorded pilot run, without starting or resuming a turn.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Database } from 'bun:sqlite';
import { readConfig } from '../src/config.js';
import { CodexClient } from '../src/codex.js';

const [directory, run] = process.argv.slice(2);
assert(directory && run, 'Supply a pilot state directory and run ID.');
const db = new Database(registryPath(directory), { readonly: true });
const config = await readConfig();
const client = new CodexClient(config.socketPath);
type Usage = { threadId: string; estimatedUsageUsdMicros?: number | null; nativeUsageUsdMicros?: number | null };
try {
  const workers = db
    .query<{ id: string; thread: string; turn: string; sessionTokens: number | null }, string[]>(
      `
    SELECT w.id,w.thread,w.turn,json_extract(m.value,'$.total.totalTokens') sessionTokens
    FROM board_run_workers l JOIN board_runs r ON r.id=l.run JOIN board_workers w ON w.id=l.worker AND w.forum=r.forum
    LEFT JOIN meta m ON m.key='token-usage:'||w.thread WHERE l.run=? AND r.forum=? AND w.thread IS NOT NULL AND w.turn IS NOT NULL
    ORDER BY w.rowid`
    )
    .all(run, config.boardForumId ?? '');
  assert(
    workers.length && new Set(workers.map((w) => w.thread)).size === workers.length,
    'No distinct recorded worker sessions for this run and configured forum.'
  );
  const ready = once(client, 'ready', { signal: AbortSignal.timeout(15000) });
  client.start();
  await ready;
  const rows = [];
  for (const worker of workers) {
    const { threadUsage } = await client.request<{ threadUsage?: Usage | null }>('account/usage/read', {
      threadId: worker.thread
    });
    if (threadUsage)
      assert.equal(threadUsage.threadId, worker.thread, 'The daemon returned usage for a different thread.');
    const nativeUsdMicros = threadUsage?.nativeUsageUsdMicros ?? null,
      estimatedUsdMicros = threadUsage?.estimatedUsageUsdMicros ?? null;
    for (const cost of [nativeUsdMicros, estimatedUsdMicros])
      assert(
        cost === null || (Number.isSafeInteger(cost) && cost >= 0),
        'Invalid dollar measurement in the daemon response.'
      );
    rows.push({
      ...worker,
      threadUsage: threadUsage ? 'present' : threadUsage === null ? 'null' : 'omitted',
      nativeUsdMicros,
      estimatedUsdMicros
    });
  }
  console.log(JSON.stringify({ run, workers: rows }, null, 2));
} finally {
  client.stop();
  db.close();
}
