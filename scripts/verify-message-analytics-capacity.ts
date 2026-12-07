import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { boardCli, boardSocketRequest, BoardService } from '../src/board-service.js';
import { Store } from '../src/store.js';

// Exercise the socket, reader's forum grants and persisted task journal. Generate the historical rows
// directly so that this report benchmark excludes Discord, outbox and worker execution throughput.
const dir = await mkdtemp(join(tmpdir(), 'diswarm-message-capacity-'));
const forum = '7000',
  owner = '111111111111111111',
  memberViewer = '222222222222222222',
  hidden = '10174';
const store = new Store(join(dir, 'board.sqlite'));
const board = new BoardService(
  store,
  forum,
  () => {},
  { projectRoots: [], boardOperatorUserIds: [owner] },
  async (member, channel) => (member === owner || member === memberViewer) && channel !== hidden
);
const start = Date.UTC(2020, 0, 1),
  taskCount = 175,
  perTask = 1000;
try {
  board.listen(dir);
  const { agent } = board.decisions.pair(randomBytes(32).toString('base64url'), owner, 'capacity-reviewer');
  const reviewer = 'agent:' + agent,
    human = 'discord:' + owner;
  const question = JSON.stringify({ type: 'message.replied', text: 'Review @[' + reviewer + ']' });
  const answer = JSON.stringify({ type: 'message.replied', text: 'Checked.' });
  const insert = store.db.query(`WITH RECURSIVE entries(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM entries WHERE n+1<?1)
    INSERT INTO board_events(forum,root,actor,at,fact) SELECT ?2,?3,CASE WHEN n%2=0 THEN ?4 ELSE ?5 END,
    ?6+n*1000,CASE WHEN n%2=0 THEN ?7 ELSE ?8 END FROM entries`);
  for (let i = 0; i < taskCount; i++) {
    const channel = String(10000 + i);
    const task = board.act(human, 'task-' + channel, {
      action: 'create',
      text: 'Historic task',
      needs: [],
      channel,
      recordAfter: '100'
    });
    insert.run(perTask, forum, task.id, human, reviewer, start, question, answer);
  }
  const args = ['analytics', owner, new Date(start).toISOString(), new Date(start + perTask * 1000).toISOString()];
  const health = async () => JSON.parse(await boardCli(dir, ['health']));
  const state = async (active: number, queued: number) => {
    const stop = performance.now() + 15000;
    for (;;) {
      const { reports } = await health();
      if (reports.active === active && reports.queued === queued) return;
      assert(performance.now() < stop, 'The running and queued report counts did not settle');
      await Bun.sleep(10);
    }
  };
  const cancelable = (signal: AbortSignal) =>
    boardSocketRequest(dir, undefined, { args, profile: 'health', request: crypto.randomUUID() }, signal).then(
      () => false,
      () => true
    );
  const first = new AbortController(),
    second = new AbortController();
  const activeJob = cancelable(first.signal);
  await state(1, 0);
  await Bun.sleep(500);
  const queuedJob = cancelable(second.signal);
  await state(1, 1);
  second.abort();
  assert(await queuedJob);
  await state(1, 0);
  first.abort();
  assert(await activeJob);
  await state(0, 0);
  const read = async () => {
    const began = performance.now();
    const json = await boardCli(dir, args);
    const report: Awaited<ReturnType<typeof board.analytics.report>> = JSON.parse(json);
    return { report, durationMs: Math.round(performance.now() - began) };
  };
  let completed = false;
  const running = read().then((value) => {
    completed = true;
    return value;
  });
  await Bun.sleep(150);
  const probeStart = performance.now();
  await boardCli(dir, ['operations']);
  const operationsMs = Math.round(performance.now() - probeStart);
  assert(!completed, 'An unrelated operations request must finish while the report is running');
  const { report, durationMs } = await running,
    messages = (taskCount - 1) * perTask,
    requests = messages / 2;
  assert.equal(report.messages.messages, messages);
  assert.equal(report.messages.agents, requests);
  assert.equal(report.channels.length, taskCount - 1);
  assert(!report.channels.some((c) => c.channel === hidden));
  assert.equal(report.responses.requests, requests);
  assert.equal(report.responses.answered, requests);
  assert.equal(report.responses.medianSeconds, 1);
  assert.equal(report.responses.p90Seconds, 1);
  assert.equal(report.interactions.total, requests);
  const profileStart = performance.now();
  const profile = await board.analytics.profile(memberViewer, forum, reviewer);
  const profileMs = Math.round(performance.now() - profileStart);
  assert.equal(profile.activity.count, requests);
  assert.equal(profile.activity.channels.length, taskCount-1);
  assert(!profile.activity.channels.some(c=>c.channel===hidden));
  assert.equal(profile.activity.daily.reduce((count, day)=>count+day.count, 0),0);
  console.log(
    JSON.stringify({
      generated: taskCount * perTask,
      readable: messages,
      answered: requests,
      profileMessages: profile.activity.count,
      profileMs,
      visibleTasks: report.channels.length,
      durationMs,
      operationsMs,
      cancelledActiveAndQueued: true,
      reportCounters: (await health()).reports
    })
  );
} finally {
  await board.close();
  store.close();
  await rm(dir, { recursive: true, force: true });
}
