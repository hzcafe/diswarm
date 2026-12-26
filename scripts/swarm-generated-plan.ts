import { registryPath } from '../src/install.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { Database } from 'bun:sqlite';
import type { Store } from '../src/store.js';
import type { BoardService } from '../src/board-service.js';
import type { DiscordAdapter } from '../src/discord.js';
import type { CodexPort, Thread, Turn, UploadedFile } from '../src/types.js';
import type { Task } from '../src/board.js';
import { PilotForum } from './swarm-forum.js';
import { choosePilotModel, startPilotPipeline } from './swarm-run-guidance.js';
import { reviewerFile } from '../src/swarm-provider.js';
import type { WorkerModel } from '../src/models.js';
import { CodexClient } from '../src/codex.js';
import { once } from 'node:events';
import { readConfig, type Config } from '../src/config.js';
import { writerHandoff } from '../src/board-writer-park.js';
import { observeProduction } from './swarm-isolation.js';

async function applyDownloadedPatch(seed: string, evaluator: string, base: string, bytes: Buffer) {
  execFileSync('git', ['clone', '--quiet', '--no-hardlinks', seed, evaluator]);
  execFileSync('git', ['-C', evaluator, 'checkout', '--quiet', '--detach', base]);
  execFileSync('git', ['-C', evaluator, 'apply', '--index', '-'], { input: bytes });
  assert.equal(
    execFileSync('git', ['-C', evaluator, 'diff', '--cached', '--name-only'], { encoding: 'utf8' }).trim(),
    'receipt.txt'
  );
  assert.equal(await readFile(join(evaluator, 'receipt.txt'), 'utf8'), 'Planned and reviewed\n');
}

async function checkWorkerModels(
  codex: CodexPort,
  workers: Array<{ id: string; thread: string; turn: string }>,
  choice: WorkerModel
) {
  const receipts = [];
  for (const w of workers) {
    const { thread } = await codex.request<{ thread: Thread }>('thread/read', { threadId: w.thread });
    assert.equal(thread.id, w.thread);
    assert.equal(thread.threadSource, 'discordex-swarm/' + w.id);
    assert.equal(thread.model, choice.model);
    assert.equal(thread.reasoningEffort, choice.effort);
    const history = await codex.request<{ data: Turn[]; nextCursor?: string | null }>('thread/turns/list', {
      threadId: w.thread,
      limit: 2,
      itemsView: 'full',
      sortDirection: 'asc'
    });
    assert(!history.nextCursor && history.data.length === 1);
    const t = history.data[0]!;
    assert.equal(t.id, w.turn);
    assert.equal(t.status, 'completed');
    assert(t.items?.some((i) => i.type === 'userMessage' && i.clientId === w.id));
    receipts.push({ worker: w.id, thread: w.thread, turn: t.id, model: thread.model, effort: thread.reasoningEffort });
  }
  return receipts;
}

export async function verifyGeneratedPlan({ ctx, seed, dir, signal, chooseModel = false }: {
  ctx: { store: Store; board: BoardService; adapter: DiscordAdapter; forum: PilotForum; task: Task; codex: CodexPort };
  seed: string;
  dir: string;
  signal: AbortSignal;
  chooseModel?: boolean;
}) {
  const { store, board, adapter, forum, task } = ctx;
  const workerModel = chooseModel ? await choosePilotModel(ctx) : undefined;
  const run = await startPilotPipeline(ctx, undefined, true, undefined, workerModel);
  console.log('Planning run', run, 'in post', task.channel);
  const key = 'board-run:' + forum.forum + ':' + run;
  for (;;) {
    signal.throwIfAborted();
    await adapter.deliverNativeCards();
    const current = store.db
      .query<{ phase: string; reason: string | null }, string[]>('SELECT phase,reason FROM board_runs WHERE id=?')
      .get(run)!;
    if (current.phase === 'completed') break;
    assert.equal(current.phase, 'active', current.reason ?? current.phase);
    const parent = await board.readTask(task.id);
    assert(!['blocked', 'failed', 'canceled'].includes(parent.state), parent.reason ?? parent.question ?? parent.state);
    await Bun.sleep(700);
  }
  const plan = store.db
    .query<
      { worker: string; thread: string; turn: string; document: string },
      string[]
    >('SELECT * FROM board_pipeline_plans WHERE run=?')
    .get(run)!;
  const steps = store.db
    .query<
      { position: number; post: string; task: string; title: string; brief: string },
      string[]
    >('SELECT * FROM board_pipeline_steps WHERE run=? ORDER BY position')
    .all(run);
  assert.equal(steps.length, 1, 'The fixture requested one independently reviewable change.');
  assert.deepEqual(
    JSON.parse(plan.document),
    steps.map(({ title, brief }) => ({ title, brief }))
  );
  const s = steps[0]!;
    const child = await board.readTask(s.task);
  assert.deepEqual(child.needs, [task.id]);
  assert.equal(child.state, 'completed');
  const patch = child.reviewedPatch!;
  assert(patch.hash && patch.entry);
  const history = await board.history(0, s.task);
  const evidence = history.find((e) => e.seq === patch.entry)!.files![0]!;
  const message = store.db
    .query<
      { message: string },
      Array<number | string>
    >('SELECT message FROM board_managed_replies WHERE id=? AND entry=? AND delivered=1')
    .get(s.task, patch.entry)!.message;
  const uploaded: UploadedFile[] = JSON.parse(store.getMeta('attachments:' + s.post + ':' + message)!);
  assert.equal(uploaded.length, 1);
  assert.equal(uploaded[0]!.hash, patch.hash);
  const delivered = await forum.candidate(s.post, message, uploaded[0]!, evidence.size);
  assert.equal(Bun.SHA256.hash(delivered.bytes, 'hex'), patch.hash);
  await applyDownloadedPatch(seed, join(dir, 'plan-verifier'), patch.base ?? patch.revision, delivered.bytes);
  const workers = store.db
    .query<
      { id: string; thread: string; turn: string; task: string; stage: string },
      string[]
    >('SELECT w.id,w.thread,w.turn,w.task,w.stage FROM board_run_workers m JOIN board_workers w ON w.id=m.worker WHERE m.run=? ORDER BY w.rowid')
    .all(run);
  assert.equal(workers.length, 3);
  assert(workers.every((w) => w.stage === 'ended' && w.thread && w.turn));
  assert.equal(new Set(workers.map((w) => w.thread)).size, 3);
  assert.deepEqual(
    workers.map((w) => w.task),
    [task.id, s.task, s.task]
  );
  assert.equal(workers[0]!.thread, plan.thread);
  assert.equal(workers[0]!.turn, plan.turn);
  assert.deepEqual(
    store.db.query('SELECT reviewer,hash FROM board_worker_reviews WHERE implementer=?').get(workers[1]!.id),
    { reviewer: workers[2]!.id, hash: patch.hash }
  );
  const card = store.db
    .query<{ message: string }, string[]>('SELECT message FROM board_managed_cards WHERE id=?')
    .get(s.task)!.message;
  const displayed = await forum.read(s.post, card);
  assert(JSON.stringify(displayed.components).includes('completed'));
  let summary: string | undefined;
  for (;;) {
    signal.throwIfAborted();
    summary = store.messageId(key) ?? undefined;
    if (summary && JSON.stringify((await forum.read(task.channel!, summary)).components).includes('Completed')) break;
    await Bun.sleep(400);
  }
  const modelReceipts = workerModel ? await checkWorkerModels(ctx.codex, workers, workerModel) : undefined;
  if (workerModel) {
    const components = JSON.stringify((await forum.read(task.channel!, summary)).components);
    assert(components.includes(workerModel.model) && components.includes(workerModel.effort!));
  }
  const starter = await forum.read(s.post, s.post);
  assert(starter.content.includes(run));
  return {
    run,
    ...(workerModel ? { workerModel, modelReceipts } : {}),
    origin: task.channel!,
    summary,
    planner: plan.thread,
    turn: plan.turn,
    workers,
    task: s.task,
    post: s.post,
    card,
    message,
    attachment: uploaded[0]!.id,
    sha256: patch.hash,
    bytes: delivered.bytes.length,
    reviewer: workers[2]!.thread
  };
}

type SavedPlan = Awaited<ReturnType<typeof verifyGeneratedPlan>> & { recoveredPlannedPost: string };

async function checkModelReplay({ db, forum, config, saved, workerModel }: {
  db: Database;
  forum: PilotForum;
  config: Config;
  saved: SavedPlan;
  workerModel: WorkerModel;
}) {
  const stored = db.query<{ input: string }, string[]>('SELECT input FROM board_runs WHERE id=?').get(saved.run)!;
  assert.deepEqual(JSON.parse(stored.input).workerModel, workerModel);
  const summary = JSON.stringify((await forum.read(saved.origin, saved.summary)).components);
  assert(summary.includes(workerModel.model) && summary.includes(workerModel.effort!));
  const daemon = new CodexClient(config.socketPath);
  try {
    const ready = once(daemon, 'ready', { signal: AbortSignal.timeout(15000) });
    daemon.start();
    await ready;
    assert.deepEqual(await checkWorkerModels(daemon, saved.workers, workerModel), saved.modelReceipts);
  } finally {
    daemon.stop();
  }
}

async function checkReviewerCheckout({ input, scratch, saved, patch, bytes }: {
  input: string;
  scratch: string;
  saved: SavedPlan;
  patch: NonNullable<Task['reviewedPatch']>;
  bytes: Uint8Array;
}) {
  const reviewer = saved.workers[2]!;
  assert.match(reviewer.id,/^[a-f0-9-]{36}$/);
  const cwd = join(input,'workers',reviewer.id);
  assert.equal(execFileSync('git',['-C',cwd,'rev-parse','HEAD'],{encoding:'utf8'}).trim(),patch.base ?? patch.revision);
  assert.deepEqual(await readFile(join(cwd,reviewerFile(saved.sha256,true))),bytes);
  assert.deepEqual(await readFile(join(cwd,'receipt.txt')),await readFile(join(scratch,'evaluator','receipt.txt')));
  assert.equal(execFileSync('git',['-C',cwd,'diff','--name-only','HEAD','--'],{encoding:'utf8'}).trim(),'receipt.txt');
  assert.equal(execFileSync('git',['-C',cwd,'ls-files','--others'],{encoding:'utf8'}).trim(),'');
}

async function replayRestored({ directory, input, scratch, saved, forum, config, isolation }: {
  directory: string;
  input: string;
  scratch: string;
  saved: SavedPlan;
  forum: PilotForum;
  config: Config;
  isolation: ReturnType<typeof observeProduction>;
}) {
  const db = new Database(registryPath(directory), { readonly: true });
  try {
    const root = db
      .query<
        { task: string; phase: string },
        string[]
      >('SELECT task,phase FROM board_runs WHERE id=? AND forum=? AND channel=?')
      .get(saved.run, forum.forum, saved.origin)!;
    assert.equal(root.phase, 'completed');
    const plan = db
      .query<
        { worker: string; thread: string; turn: string; document: string },
        string[]
      >('SELECT worker,thread,turn,document FROM board_pipeline_plans WHERE run=?')
      .get(saved.run)!;
    const [step] = JSON.parse(plan.document);
    assert.equal(plan.worker, saved.workers[0]!.id);
    assert.equal(plan.thread, saved.planner);
    assert.equal(plan.turn, saved.turn);
    assert.deepEqual(db.query('SELECT task,post,title,brief FROM board_pipeline_steps WHERE run=?').all(saved.run), [
      { task: saved.task, post: saved.post, ...step }
    ]);
    assert.equal(saved.post, saved.recoveredPlannedPost);
    assert.deepEqual(
      db.query('SELECT task,outcome FROM board_run_tasks WHERE run=? ORDER BY position').all(saved.run),
      [root.task, saved.task].map((task) => ({ task, outcome: 'completed' }))
    );
    assert.deepEqual(
      db
        .query(
          'SELECT w.id,w.thread,w.turn,w.task,w.stage FROM board_run_workers m JOIN board_workers w ON w.id=m.worker WHERE m.run=? ORDER BY w.rowid'
        )
        .all(saved.run),
      saved.workers
    );
    assert.deepEqual(
      db.query('SELECT reviewer,hash FROM board_worker_reviews WHERE implementer=?').get(saved.workers[1]!.id),
      { reviewer: saved.workers[2]!.id, hash: saved.sha256 }
    );
    if (saved.workerModel) await checkModelReplay({ db, forum, config, saved, workerModel: saved.workerModel });
    const child = JSON.parse(
      db
        .query<{ view: string }, string[]>('SELECT view FROM board_tasks WHERE forum=? AND id=?')
        .get(forum.forum, saved.task)!.view
    ) as Task;
    assert.deepEqual(child.needs, [root.task]);
    assert.equal(child.channel, saved.post);
    assert.equal(child.text, step.title + '\n\n' + step.brief);
    const patch = child.reviewedPatch!;
    assert.equal(patch.hash, saved.sha256);
    const uploads = JSON.parse(
      db
        .query<{ value: string }, string[]>('SELECT value FROM meta WHERE key=?')
        .get('attachments:' + saved.post + ':' + saved.message)!.value
    ) as UploadedFile[];
    assert.equal(uploads.length, 1);
    assert.equal(uploads[0]!.id, saved.attachment);
    assert.equal(uploads[0]!.hash, patch.hash);
    const { bytes } = await forum.candidate(saved.post, saved.message, uploads[0]!, saved.bytes);
    assert.equal(Bun.SHA256.hash(bytes, 'hex'), patch.hash);
    await applyDownloadedPatch(join(input, 'seed'), join(scratch, 'evaluator'), patch.base ?? patch.revision, bytes);
    if (saved.workerModel) await checkReviewerCheckout({ input, scratch, saved, patch, bytes });

    assert(JSON.stringify((await forum.read(saved.origin, saved.summary)).components).includes('Completed'));
    assert(JSON.stringify((await forum.read(saved.post, saved.card)).components).includes('completed'));
    assert((await forum.read(saved.post, saved.post)).content.includes(saved.run));
    console.log(
      JSON.stringify({
        run: saved.run,
        planner: plan.thread,
        reviewer: saved.reviewer,
        attachment: saved.attachment,
        sha256: patch.hash,
        isolation: isolation?.(saved.workers, [saved.origin, saved.summary, saved.post, saved.card, saved.message])
      })
    );
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  const [directory, executable] = process.argv.slice(2);
  assert(directory && executable, 'Supply the planning pilot directory and a release executable.');
  const input = resolve(directory);
    const saved = JSON.parse(await readFile(join(input, 'result.json'), 'utf8')) as SavedPlan;
  const config = await readConfig();
    const forum = await PilotForum.connect(config.guildId, config.boardForumId);
  const isolation = observeProduction(config.stateDir);
  const scratch = await mkdtemp(join(tmpdir(), 'dx-plan-replay-'));
  const original = new Database(registryPath(input), { readonly: true });
  try {
    const park = writerHandoff(original, forum.forum);
    assert(park?.state === 'sealed' && park.directory && /^writer-[\w-]+$/.test(park.directory));
    assert(!original.query('SELECT 1 FROM board_tasks WHERE forum=? AND id=?').get(forum.forum, saved.task));
    const writer = join(input, 'board/task-writers', forum.forum, park.directory);
    const restored =
      await Bun.$`${resolve(executable)} board recover-task-delta ${input} ${join(writer, 'stage')} ${join(writer, 'upstream')} ${join(scratch, 'restored')}`
        .quiet()
        .json();
    await replayRestored({ directory: restored.directory, input, scratch, saved, forum, config, isolation });
  } finally {
    original.close();
    await rm(scratch, { recursive: true, force: true });
  }
}
