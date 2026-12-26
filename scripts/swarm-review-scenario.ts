import { discordToken, registryPath } from '../src/install.js';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { Database } from 'bun:sqlite';
import { once } from 'node:events';
import { CodexClient } from '../src/codex.js';
import type { CodexPort, Thread, Turn } from '../src/types.js';
import type { Task } from '../src/board.js';
import { BoardService } from '../src/board-service.js';
import { Store } from '../src/store.js';
import { DiscordAdapter } from '../src/discord.js';
import { PilotForum } from './swarm-forum.js';
import { readConfig } from '../src/config.js';
import { writerHandoff } from '../src/board-writer-park.js';
import { discordDecisionAccess } from '../src/discord-decisions.js';
import { ReviewScenario } from '../src/review-scenario.js';
import type { Run } from '../src/swarm-runs.js';
import { observeProduction } from './swarm-isolation.js';
import { addPilotReviewArea, readPilotReview, startPilotReview } from './swarm-run-guidance.js';

function receipts(store: Store, run: string) {
  return store.db
    .query<
      {
        id: string;
        task: string;
        thread: string;
        turn: string;
        role: string;
        stage: string;
        input: string;
        epoch: number;
      },
      string[]
    >(
      `SELECT w.id,w.task,w.thread,w.turn,w.stage,w.epoch,json_extract(w.spec,'$.reviewRole') role,e.document input
     FROM board_review_results e JOIN board_workers w ON w.id=e.worker AND w.thread=e.thread AND w.turn=e.turn AND w.epoch=e.epoch
     WHERE e.run=? AND json_extract(w.spec,'$.readOnly')=1 ORDER BY w.rowid`
    )
    .all(run);
}

function checkReportSources(body: string, docs: ReturnType<typeof receipts>) {
  for (const w of docs) {
    assert(body.includes('worker ' + w.id + ' · session ' + w.thread + ' · turn ' + w.turn));
    const document = JSON.parse(w.input);
    if (w.role === 'find')
      {for (const finding of document) assert(body.includes(finding.observation) && body.includes(finding.evidence));}
    if (w.role === 'verify') for (const verdict of document) assert(body.includes('Verification · ' + verdict.reason));
    if (w.role === 'report' && !Array.isArray(document)) checkReportIssues(body, document);
  }
}

function checkReportIssues(body: string, document: { summary: string; issues: Array<{ fix: string; findings: string[] }> }) {
  assert(body.includes(document.summary));
  for (const issue of document.issues) {
    assert(body.includes('Suggested fix · ' + issue.fix));
    for (const id of issue.findings) assert(body.includes('[confirmed] ' + id + ' ·'));
  }
}

async function verifierReads(codex: CodexPort, workers: Array<{ role: string; id: string; thread: string; turn: string }>) {
  const reads = [];
  for (const w of workers.filter((x) => x.role === 'verify')) {
    const { thread } = await codex.request<{ thread: Thread }>('thread/read', { threadId: w.thread });
    assert.equal(thread.threadSource, 'discordex-swarm/' + w.id);
    let cursor: string | null = null;
      let turn: Turn | undefined;
    do {
      const page: { data: Turn[]; nextCursor?: string | null } = await codex.request('thread/turns/list', {
        threadId: w.thread,
        limit: 25,
        cursor,
        itemsView: 'full',
        sortDirection: 'desc'
      });
      turn = page.data.find((t) => t.id === w.turn);
      cursor = page.nextCursor ?? null;
    } while (!turn && cursor);
    assert(turn?.status === 'completed' && turn.items?.some((i) => i.type === 'userMessage' && i.clientId === w.id));
    const source = turn.items?.find(
      (i) =>
        i.type === 'commandExecution' &&
        i.exitCode === 0 && typeof i.aggregatedOutput === 'string' &&
        /^\s*(?:2\s+)?export const length = \(start: number, end: number\) => end - start \+ 1;\s*$/m.test(
          i.aggregatedOutput
        )
    );
    assert(source, 'The verifier turn must show the actual fixture source line.');
    reads.push({ worker: w.id, thread: w.thread, turn: w.turn, sourceRead: source.id });
  }
  assert(reads.length);
  return reads;
}

export async function verifyReviewScenario(
  ctx: { store: Store; board: BoardService; adapter: DiscordAdapter; forum: PilotForum; task: Task; codex: CodexPort },
  revision: string,
  directory: string,
  signal: AbortSignal
) {
  const { store, board, adapter, forum, task } = ctx;
  const run = await startPilotReview(ctx);
    const origin = task.channel!;
  console.log('Review run', run, 'in post', origin);
  await addPilotReviewArea(ctx, run, 'range.ts', 'Check the documented empty range against the implementation.');
  const key = 'board-run:' + forum.forum + ':' + run;
    const button = 'dx:run:report:' + run;
  let summary: string;
  for (;;) {
    signal.throwIfAborted();
    await adapter.deliverNativeCards();
    const r = store.db
      .query<
        { phase: string; reason: string | null; activity: string },
        string[]
      >('SELECT phase,reason,activity FROM board_runs WHERE id=?')
      .get(run)!;
    assert(['active', 'completed'].includes(r.phase), r.reason ?? r.phase);
    assert.notEqual(r.activity, 'Blocked', 'A read-only pilot worker asked for assistance.');
    const message = store.messageId(key);
    if (
      r.phase === 'completed' &&
      message &&
      JSON.stringify((await forum.read(origin, message)).components).includes(button)
    ) {
      summary = message;
      break;
    }
    await Bun.sleep(800);
  }
  const docs = receipts(store, run);
  assert.deepEqual(docs.map((w) => w.role).toSorted(), ['find', 'find', 'report', 'verify', 'verify']);
  assert.equal(new Set(docs.map((w) => w.thread)).size, 5);
  assert(docs.every((w) => w.stage === 'ended' && w.turn));
  const steps = store.db
    .query<
      { task: string; post: string },
      string[]
    >('SELECT task,post FROM board_pipeline_steps WHERE run=? ORDER BY position')
    .all(run);
  assert.equal(steps.length, 4);
  assert.deepEqual(docs.map((d) => d.task).toSorted(), [...steps.map((s) => s.task), task.id].toSorted());
  const messages = [origin, summary];
  for (const [index, s] of steps.entries()) {
    const child = await board.readTask(s.task);
    const worker = docs.find((w) => w.task === s.task)!;
    assert.equal(worker.role, index % 2 ? 'verify' : 'find');
    assert.equal(child.channel, s.post);
    assert.equal(child.recordAfter, s.post);
    assert.equal(child.holder, 'swarm:' + worker.id);
    assert.equal(child.epoch, worker.epoch);
    assert.equal(child.state, 'completed');
    assert.deepEqual(child.needs, index % 2 ? [steps[index - 1]!.task] : []);
    assert((await forum.read(s.post, s.post)).content.includes(run));
    const card = store.db
      .query<{ message: string }, string[]>('SELECT message FROM board_managed_cards WHERE id=?')
      .get(s.task)!.message;
    assert(JSON.stringify((await forum.read(s.post, card)).components).includes('completed'));
    messages.push(s.post, card);
  }
  const report = await readPilotReview(ctx, button);
    const body = report.toString();
  assert.match(body, /\[confirmed\] 1\.\d+ · (?:low|medium|high) · "range\.ts":2/);
  assert.match(body, /\[confirmed\] 2\.\d+ · (?:low|medium|high) · "range\.ts":2/);
  assert(body.includes('Issue 1 · 2 confirmed citations'));
  assert.match(body, /Suggested fix · [^\n]+/);
  assert(body.includes(revision));
  checkReportSources(body, docs);
  const inspected = await verifierReads(ctx.codex, docs);
  await writeFile(join(directory, 'review-report.txt'), report, { mode: 0o600 });
  return {
    run,
    origin,
    summary,
    revision,
    steps,
    workers: docs.map(({ input: _input, ...worker }) => worker),
    inspected,
    reportSha256: Bun.SHA256.hash(report, 'hex'),
    messages
  };
}

type Scenario = Awaited<ReturnType<typeof verifyReviewScenario>>;
/** A result saved before the daemon recheck existed carries no verifier reads. */
type SavedScenario = Omit<Scenario, 'inspected'> & Partial<Pick<Scenario, 'inspected'>>;

async function recheckDaemon(socketPath: string, saved: SavedScenario) {
  const client = new CodexClient(socketPath);
  try {
    const ready = once(client, 'ready', { signal: AbortSignal.timeout(15000) });
    client.start();
    await ready;
    const inspected = await verifierReads(client, saved.workers);
    if (saved.inspected) assert.deepEqual(inspected, saved.inspected);
    return inspected;
  } finally {
    client.stop();
  }
}

async function recheckRestored({ store, board, adapter, forum, saved, input, daemon, isolation }: {
  store: Store;
  board: BoardService;
  adapter: DiscordAdapter;
  forum: PilotForum;
  saved: SavedScenario;
  input: string;
  daemon?: string;
  isolation: ReturnType<typeof observeProduction>;
}) {
  adapter.client.rest.setToken(discordToken()!);
  await adapter.client.guilds.fetch(forum.guild);
  const run = store.db
    .query<Run, string[]>('SELECT * FROM board_runs WHERE id=? AND forum=? AND channel=?')
    .get(saved.run, forum.forum, saved.origin)!;
  assert.equal(run.revision, saved.revision);
  const review = new ReviewScenario(store.db, board);
  assert.equal(board.inThread(saved.origin)?.id, run.task);
  assert(await board.postAccess(forum.bot, run.channel, 'read'));
  assert(await review.audience(run, run.task, forum.bot));
  const report = review.report(run);
  const rows = receipts(store, run.id);
  assert.deepEqual(
    rows.map(({ input: _input, ...w }) => w),
    saved.workers
  );
  checkReportSources(report, rows);
  assert.equal(Bun.SHA256.hash(report, 'hex'), saved.reportSha256);
  assert.equal(Bun.SHA256.hash(await readFile(join(input, 'review-report.txt')), 'hex'), saved.reportSha256);
  assert(
    JSON.stringify((await forum.read(saved.origin, saved.summary)).components).includes('dx:run:report:' + run.id)
  );
  for (const s of saved.steps) assert((await forum.read(s.post, s.post)).content.includes(run.id));
  const inspected = daemon ? await recheckDaemon(daemon, saved) : undefined;
  console.log(
    JSON.stringify({
      run: run.id,
      roles: saved.workers.map((w) => w.role),
      inspected,
      sha256: saved.reportSha256,
      isolation: isolation?.(saved.workers, saved.messages)
    })
  );
}

if (import.meta.main) {
  const [directory, binary, history] = process.argv.slice(2);
  assert(directory && binary, 'Supply the Review evidence directory and the release executable.');
  assert(!history || history === '--daemon', 'Choose --daemon to recheck recorded Codex turns.');
  const input = resolve(directory);
    const saved = JSON.parse(await readFile(join(input, 'result.json'), 'utf8')) as SavedScenario;
  const live = await readConfig();
    const forum = await PilotForum.connect(live.guildId, live.boardForumId);
  const isolation = observeProduction(live.stateDir);
  const scratch = await mkdtemp(join(tmpdir(), 'dx-review-cold-'));
    const source = new Database(registryPath(input), { readonly: true });
  try {
    const park = writerHandoff(source, forum.forum);
    assert(park?.state === 'sealed' && park.directory && /^writer-[\w-]+$/.test(park.directory));
    assert(
      !source
        .query('SELECT 1 FROM board_tasks WHERE forum=? AND id=?')
        .get(forum.forum, saved.workers.find((w) => w.role === 'report')!.task)
    );
    const writer = join(input, 'board/task-writers', forum.forum, park.directory);
    const copy =
      await Bun.$`${resolve(binary)} board recover-task-delta ${input} ${join(writer, 'stage')} ${join(writer, 'upstream')} ${join(scratch, 'restored')}`
        .quiet()
        .json();
    const store = new Store(registryPath(copy.directory));
    const config = { ...live, stateDir: copy.directory, allowedUserIds: [forum.bot] };
    // The board's access callback runs only after the adapter below exists.
    const late: { adapter?: DiscordAdapter } = {};
    const board = new BoardService({
      store,
      forum: forum.forum,
      flush: () => {},
      config,
      discordAccess: (member, post, mode, id) =>
        late.adapter ? discordDecisionAccess(late.adapter.client, config, { owner: member, id: post, mode, message: id }) : Promise.resolve(false)
    });
    const adapter = new DiscordAdapter(config, store, board);
    late.adapter = adapter;
    try {
      await recheckRestored({ store, board, adapter, forum, saved, input, daemon: history ? live.socketPath : undefined, isolation });
    } finally {
      await board.close();
      await adapter.client.destroy();
      store.close();
    }
  } finally {
    source.close();
    await rm(scratch, { force: true, recursive: true });
  }
}
