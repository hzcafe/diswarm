import assert from 'node:assert/strict';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodexClient, pagedItems, readTurns, reconciliationTurns } from '../src/codex.js';
import { temporaryDirectory } from '../src/temporary-directory.js';
import type { CodexPort, JsonObject } from '../src/types.js';

const threadId = Bun.randomUUIDv7();

async function seed(cwd: string) {
  const path = join(cwd, 'sessions/2026/10/30', 'rollout-2026-10-30T00-00-00-' + threadId + '.jsonl');
  const timestamp = '2026-10-30T00:00:00.000Z';
  const lines: string[] = [];
  const add = (type: string, payload: unknown) => lines.push(JSON.stringify({ type, timestamp, payload }));
  add('session_meta', { id: threadId, timestamp, cwd, originator: 'codex_cli_rs', cli_version: '0.172.0', source: 'cli', model_provider: 'openai' });
  for (let i = 0; i < 100; i++) {
    const turn_id = Bun.randomUUIDv7();
    add('event_msg', { type: 'task_started', turn_id });
    add('event_msg', { type: 'user_message', message: 'Question ' + i, images: [], local_images: [], text_elements: [] });
    add('event_msg', { type: 'agent_message', message: 'Reply ' + i + ' ' + 'x'.repeat(4096) });
    add('event_msg', { type: 'task_complete', turn_id });
  }
  await Bun.write(path, lines.join('\n') + '\n');
}

type Reader = Pick<CodexPort, 'request'>;

const median = (values: number[]) => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)]!;

async function poll(reader: Reader, checkpoint: string, previous: boolean) {
  const turns = previous ? pagedItems(cursor => readTurns(reader, threadId, { cursor, limit: 50, itemsView: 'full', sortDirection: 'desc' }))
    : reconciliationTurns(reader, { threadId, checkpoint, initialTurnId: null });
  const pending = [];
  for await (const turn of turns) {
    if (turn.id === checkpoint) return pending;
    pending.push(turn);
  }
  throw new Error('Lost checkpoint');
}

async function measure(client: CodexClient) {
  const all = await Array.fromAsync(reconciliationTurns(client, { threadId, checkpoint: null, initialTurnId: null }));
  assert.equal(all.length, 100);
  assert.equal(new Set(all.map(t => t.id)).size, 100);
  assert(all[0]!.items?.some(m => m.type === 'agentMessage' && String(m.text).startsWith('Reply 99 ')));
  const bytes: number[] = [];
  const observe = { async request<T>(method: string, params?: JsonObject) {
    const result = await client.request<T>(method, params);
    bytes.push(Buffer.byteLength(JSON.stringify(result)));
    return result;
  }};
  for (const index of [0, 1, 73]) {
    const checkpoint = all[index]!.id;
    const before = await poll(observe, checkpoint, true);
    const after = await poll(observe, checkpoint, false);
    assert.deepEqual(after, before);
    assert.equal(after.length, index);
  }
  const sample = async (previous: boolean) => {
    const start = performance.now();
    for (let i = 0; i < 10; i++) await poll(client, all[0]!.id, previous);
    return (performance.now() - start) / 10;
  };
  const before: number[] = []; const after: number[] = [];
  for (let i = 0; i < 9; i++) {
    if (i % 2) before.push(await sample(true));
    after.push(await sample(false));
    if (!(i % 2)) before.push(await sample(true));
  }
  const oldMs = median(before); const newMs = median(after);
  console.log(JSON.stringify({ oldMs, newMs, speedup: oldMs / newMs, oldPageBytes: bytes[0], newPageBytes: bytes[1] }, null, 2));
}

await using home = await temporaryDirectory(join(tmpdir(), 'history-'));
const cwd = home.path; const socket = join(cwd, 's');
await seed(cwd);
const server = Bun.spawn(['codex', 'app-server', '--listen', 'unix://' + socket], {
  cwd, env: { PATH: process.env.PATH, HOME: cwd, CODEX_HOME: cwd, TMPDIR: cwd },
  stdin: 'ignore', stdout: 'ignore', stderr: 'inherit'
});
const client = new CodexClient(socket);
try {
  const ready = once(client, 'ready', { signal: AbortSignal.timeout(10000) });
  client.start();
  await ready;
  await measure(client);
} finally {
  client.stop();
  server.kill();
  await server.exited;
}
