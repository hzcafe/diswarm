import { registryPath } from '../src/install.js';
import assert from 'node:assert/strict';
import type { BoardService } from '../src/board-service.js';
import type { Task } from '../src/board.js';
import { Store } from '../src/store.js';
import type { DiscordAdapter } from '../src/discord.js';
import type { CodexPort } from '../src/types.js';
import { PilotForum } from './swarm-forum.js';
import { startPilotBudget } from './swarm-run-guidance.js';

import { Database } from 'bun:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { once } from 'node:events';
import { readConfig } from '../src/config.js';
import { CodexClient, readThread, readTurns } from '../src/codex.js';
import { writerHandoff } from '../src/board-writer-park.js';
import { TaskBoard } from '../src/board.js';
import { observeProduction } from './swarm-isolation.js';

function workerReceipts(store: Store, run: string) {
  return store.db
    .query<{ id: string; thread: string; turn: string; stage: string; tokens: number; settled: number }, string[]>(
      `
    SELECT w.id,w.thread,w.turn,w.stage,e.tokens,e.settled FROM board_run_workers l JOIN board_workers w ON w.id=l.worker
    LEFT JOIN board_run_meter_readings e ON e.worker=w.id AND e.turn=w.turn WHERE l.run=? ORDER BY w.rowid`
    )
    .all(run);
}

async function checkInterruption(codex: CodexPort, w: { thread: string; turn: string; id: string }) {
  const thread = await readThread(codex, w.thread);
  assert.equal(thread.threadSource, 'discordex-swarm/' + w.id);
  const { data } = await readTurns(codex, w.thread, {
    itemsView: 'full',
    limit: 2,
    sortDirection: 'asc'
  });
  assert.equal(data.length, 1);
  assert.equal(data[0]?.id, w.turn);
  assert.equal(data[0].status, 'interrupted');
  assert(data[0].items?.some((i) => i.type === 'userMessage' && i.clientId === w.id));
  return data[0].status;
}

export async function verifyBudgetRun(
  ctx: { store: Store; board: BoardService; adapter: DiscordAdapter; forum: PilotForum; task: Task; codex: CodexPort },
  signal: AbortSignal
) {
  const { store, board, adapter, forum, task, codex } = ctx;
    const threshold = 1;
  const run = await startPilotBudget(ctx, threshold);
    const origin = task.channel!;
  console.log('Budgeted run', run, 'in post', origin);
  const key = 'board-run:' + forum.forum + ':' + run;
  const stoppedCard = async (reason: string) => {
    const message = store.messageId(key);
    if (!message) return undefined;
    const card = JSON.stringify((await forum.read(origin, message)).components);
    return card.includes('Stopped') && card.includes(reason) ? message : undefined;
  };
  let summary: string;
  for (;;) {
    signal.throwIfAborted();
    await adapter.deliverNativeCards();
    const r = store.db
      .query<{ phase: string; reason: string | null }, string[]>('SELECT phase,reason FROM board_runs WHERE id=?')
      .get(run)!;
    assert(['active', 'stopping', 'stopped'].includes(r.phase), r.reason ?? r.phase);
    if (r.phase === 'stopped') {
      assert.equal(r.reason, 'Run reached its observed token budget.');
      const stopped = await stoppedCard(r.reason);
      if (stopped) {
        summary = stopped;
        break;
      }
    }
    await Bun.sleep(700);
  }
  const workers = workerReceipts(store, run);
  assert.equal(workers.length, 1);
  const w = workers[0]!;
  assert.equal(w.stage, 'ended');
  assert(w.tokens >= threshold && w.settled === 1);
  const turnStatus = await checkInterruption(codex, w);
  assert.equal((await board.readTask(task.id)).state, 'failed');
  const card = store.db
    .query<{ message: string }, string[]>('SELECT message FROM board_managed_cards WHERE id=?')
    .get(task.id)!.message;
  assert(JSON.stringify((await forum.read(origin, card)).components).includes('failed'));
  return {
    run,
    task: task.id,
    origin,
    summary,
    threshold,
    tokens: w.tokens,
    overshoot: w.tokens - threshold,
    workers,
    turnStatus,
    messages: [origin, summary, card]
  };
}

if (import.meta.main) {
  const [directory, binary] = process.argv.slice(2);
  assert(directory && binary, 'Supply the budget pilot evidence directory and the release executable.');
  const input = resolve(directory);
    const saved: Awaited<ReturnType<typeof verifyBudgetRun>> = await Bun.file(join(input, 'result.json')).json();
  const live = await readConfig();
    const forum = await PilotForum.connect(live.guildId, live.boardForumId);
  const isolation = observeProduction(live.stateDir);
    const source = new Database(registryPath(input), { readonly: true });
  const scratch = await mkdtemp(join(tmpdir(), 'dx-budget-cold-'));
  try {
    const park = writerHandoff(source, forum.forum);
    assert(park?.state === 'sealed' && park.directory && /^writer-[\w-]+$/.test(park.directory));
    assert(!source.query('SELECT 1 FROM board_tasks WHERE forum=? AND id=?').get(forum.forum, saved.task));
    const writer = join(input, 'board/task-writers', forum.forum, park.directory);
    const copy =
      await Bun.$`${resolve(binary)} board recover-task-delta ${input} ${join(writer, 'stage')} ${join(writer, 'upstream')} ${join(scratch, 'restored')}`
        .quiet()
        .json();
    const store = new Store(registryPath(copy.directory));
    const daemon = new CodexClient(live.socketPath);
    try {
      const reason = 'Run reached its observed token budget.';
      const run = store.db
        .query('SELECT actor,phase,reason FROM board_runs WHERE id=? AND forum=? AND channel=? AND task=?')
        .get(saved.run, forum.forum, saved.origin, saved.task);
      assert.deepEqual(run, { actor: forum.bot, phase: 'stopped', reason });
      const task = new TaskBoard(store, forum.forum, () => {}).get(saved.task);
      assert.equal(task.state, 'failed');
      assert.equal(task.channel, saved.origin);
      assert.equal(task.owner, 'discord:' + forum.bot);
      assert.equal(task.holder, null);
      const workers = workerReceipts(store, saved.run);
      assert.deepEqual(workers, saved.workers);
      assert.equal(workers.length, 1);
      const w = workers[0]!;
      assert(
        w.stage === 'ended' &&
          w.settled === 1 &&
          w.tokens === saved.tokens &&
          saved.threshold === 1 &&
          saved.overshoot === w.tokens - saved.threshold &&
          saved.overshoot >= 0
      );
      assert.deepEqual(store.db.query('SELECT tokens,usdMicros FROM board_run_budgets WHERE run=?').get(saved.run), {
        tokens: saved.threshold,
        usdMicros: null
      });
      const message = store.messageId('board-run:' + forum.forum + ':' + saved.run);
      assert.equal(message, saved.summary);
      const summary = JSON.stringify((await forum.read(saved.origin, saved.summary)).components);
      assert(summary.includes('Stopped') && summary.includes(reason));
      const card = store.db
        .query<{ message: string }, string[]>('SELECT message FROM board_managed_cards WHERE id=?')
        .get(saved.task)!.message;
      assert(JSON.stringify((await forum.read(saved.origin, card)).components).includes('failed'));
      assert.deepEqual(saved.messages, [saved.origin, saved.summary, card]);
      const ready = once(daemon, 'ready', { signal: AbortSignal.timeout(15000) });
      daemon.start();
      await ready;
      const turnStatus = await checkInterruption(daemon, w);
      assert.equal(turnStatus, saved.turnStatus);
      console.log(
        JSON.stringify({
          run: saved.run,
          threshold: saved.threshold,
          tokens: w.tokens,
          overshoot: saved.overshoot,
          turnStatus,
          isolation: isolation?.(workers, saved.messages)
        })
      );
    } finally {
      daemon.stop();
      store.close();
    }
  } finally {
    source.close();
    await rm(scratch, { recursive: true, force: true });
  }
}
