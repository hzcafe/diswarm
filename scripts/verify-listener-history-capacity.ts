import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BoardService, boardCli } from '../src/board-service.js';
import { Store } from '../src/store.js';

// Generate a year of coverage with two independent private audiences and a one-day collection gap.
// The report is read through the normal Unix socket. This fixture supplies synthetic historical minutes.
const minute = 60000,
  day = 24 * 60 * minute;
const end = Math.floor(Date.now() / day) * day,
  start = end - 365 * day;
const owners = ['111111111111111111', '222222222222222222'],
  outsider = '333333333333333333',
  forum = '444444444444444444';
const dir = await mkdtemp(join(tmpdir(), 'diswarm-listener-year-'));
const store = new Store(join(dir, 'board.sqlite'));
const board = new BoardService(
  store,
  forum,
  () => {},
  { projectRoots: [], boardOperatorUserIds: [...owners, outsider] },
  async () => true
);
try {
  board.listen(dir);
  const intervals = store.db.query('INSERT INTO board_listener_runs VALUES(?,?,?,?,?,?)');
  for (let n = 0; n < 1000; n++) {
    const owner = owners[n % 2]!;
    const { agent } = board.decisions.pair(randomBytes(32).toString('base64url'), owner, 'load-' + n);
    await board.chats.toggle(owner, agent, 0, true, 'consent-' + n);
    intervals.run(forum, agent, owner, JSON.stringify({ kind: 'chat', generation: 1 }), start, end);
  }
  store.db
    .query(
      `WITH RECURSIVE minutes(at) AS (VALUES(?) UNION ALL SELECT at+60000 FROM minutes WHERE at+60000<?)
    INSERT INTO board_listener_minutes SELECT ?,at,at FROM minutes WHERE at<? OR at>=?`
    )
    .run(start, end, forum, start + day, start + 2 * day);
  const checks = [];
  for (const member of [owners[0]!, outsider]) {
    const began = performance.now();
    const raw = await boardCli(dir, ['listeners', member, new Date(start).toISOString(), new Date(end).toISOString()]);
    const durationMs = Math.round(performance.now() - began),
      expected = member === outsider ? 0 : 500;
    const report: Awaited<ReturnType<typeof board.listenerHistory.report>> = JSON.parse(raw);
    assert(report.series.length <= 1501);
    assert(report.series.some((b) => b.count === null && b.samples === 0));
    assert(
      report.series.every((b) => b.count === null || (b.count === expected && b.min === expected && b.max === expected))
    );
    assert.equal(
      report.series.reduce((sum, b) => sum + b.samples, 0),
      364 * 24 * 60
    );
    assert.equal(
      report.series.reduce((sum, b) => sum + b.expectedSamples, 0),
      365 * 24 * 60
    );
    checks.push({ visible: expected, buckets: report.series.length, durationMs });
  }
  console.log(
    JSON.stringify({
      days: 365,
      agents: 1000,
      intervals: 1000,
      sampledMinutes: 364 * 24 * 60,
      missingMinutes: 24 * 60,
      checks
    })
  );
} finally {
  await board.close();
  store.close();
  await rm(dir, { recursive: true, force: true });
}
