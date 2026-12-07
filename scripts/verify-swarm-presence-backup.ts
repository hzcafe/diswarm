import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { copyRegular, present } from '../src/board-backup.js';
import { BoardService } from '../src/board-service.js';
import { registryPath } from '../src/install.js';
import { Store } from '../src/store.js';

const [directory, binary] = process.argv.slice(2);
if (!directory || !binary) throw Error('Use verify-swarm-presence-backup.ts STOPPED_PILOT_DIRECTORY STANDALONE_BINARY');
const pilot = resolve(directory),
  executable = resolve(binary);
const {
  task,
  forumReceipt: forum,
  decisionReceipt: decision,
  activityReceipt: activity,
  publishedAnalytics
} = await Bun.file(join(pilot, 'result.json')).json();
const receipt = activity.presence;
assert(receipt.heldInOwnerPanel && receipt.advancedCursor > receipt.quietCursor);
const key = join(pilot, 'replacement-agent.key');

async function verify(active: boolean) {
  const dir = await mkdtemp(join(tmpdir(), 'dx-presence-'));
  try {
    const file = join(pilot, active ? 'assigned-presence.sqlite' : 'board.sqlite');
    await copyRegular(file, registryPath(dir));
    if (await present(file + '-wal')) await copyRegular(file + '-wal', registryPath(dir) + '-wal');
    const cfg = join(dir, 'diswarm.config.json');
    await writeFile(
      cfg,
      JSON.stringify({
        stateDir: dir,
        guildId: forum.guild,
        channelId: forum.post,
        boardForumId: forum.forum,
        allowedUserIds: [decision.owner],
        approverUserIds: [decision.owner]
      })
    );
    const store = new Store(registryPath(dir));
    const predatesHistory = !store.db
      .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='board_listener_minutes'")
      .get();
    let allow = true;
    const board = new BoardService(
      store,
      forum.forum,
      () => {},
      { projectRoots: [], boardOperatorUserIds: [decision.owner] },
      async (member, channel) =>
        member === decision.owner && (channel === forum.forum || (allow && channel === forum.post))
    );
    async function run(...args: string[]) {
      const proc = Bun.spawn([executable, 'board', ...args], {
        cwd: dir,
        env: { PATH: '/usr/bin:/bin', DISWARM_CONFIG: cfg },
        stdout: 'pipe',
        stderr: 'pipe'
      });
      const [out, err, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited
      ]);
      if (code) throw Error(err.trim());
      return JSON.parse(out);
    }
    const read = (credential: string) => run('presence', '--credential-file', credential);
    const verifyAnalytics = async (visible: boolean) => {
      const proof = activity.analytics;
      if (!proof) return;
      const stats = await run('analytics', decision.owner, ...proof.bounds);
      if (visible) {
        assert.equal(stats.messages.messages, proof.messages);
        assert.equal(stats.messages.words, proof.words);
        for (const section of ['responses', 'files', 'interactions']) assert.deepEqual(stats[section], proof[section]);
      } else {
        assert.deepEqual([stats.messages.messages, stats.responses.requests, stats.files.count, stats.interactions.total], [0, 0, 0, 0]);
      }
    };
    const verifyListeners = async (count: number) => {
      if (!activity.listeners) return;
      const { series } = await run('listeners', decision.owner, ...activity.listeners.bounds);
      assert.deepEqual(series, [
        { at: activity.listeners.sampledAt, count, min: count, max: count, samples: 1, expectedSamples: 1 }
      ]);
    };
    try {
      board.listen(dir);
      if (predatesHistory) {
        const original = new Date(receipt.checkedAt);
        const oldWindow = await run(
          'listeners',
          decision.owner,
          new Date(original.getTime() - 60_000).toISOString(),
          original.toISOString()
        );
        assert(
          oldWindow.series.every((b: { samples: number; count: number | null }) => b.samples === 0 && b.count === null)
        );
      }
      assert.deepEqual(await run('ready'), { ready: true });
      const health = await run('health', decision.owner), host = await run('health');
      assert(health.ready && health.storage.databaseBytes > 0);
      assert.equal(health.visibleHeldAgents, 0);
      assert(!('host' in health));
      assert.equal(host.host.waits, 0);
      assert.equal(host.reports.shed, 0);
      const observation = await read(key);
      assert.equal(observation.agent, decision.rotatedAgent);
      await verifyListeners(active ? 1 : 0);
      await verifyAnalytics(true);
      if (active) {
        assert.equal(observation.poll.scope.task, task);
        assert.equal(observation.poll.cursor, receipt.advancedCursor);
        assert.equal(observation.poll.polledAt, receipt.checkedAt);
        assert.equal(observation.poll.held, false);
        assert.equal(observation.poll.waiting, false);
        allow = false;
        await verifyListeners(0);
        await verifyAnalytics(false);
        assert.equal((await read(key)).poll, null);
        allow = true;
        board.act('discord:' + decision.owner, 'withdraw-assignment', { action: 'assign', id: task, assignee: null });
        board.act('discord:' + decision.owner, 'restore-assignment', {
          action: 'assign',
          id: task,
          assignee: 'agent:' + decision.rotatedAgent
        });
        assert.equal((await read(key)).poll, null);
        await verifyListeners(0);
        await verifyAnalytics(true);
      } else {
        if (publishedAnalytics) {
          const published = await run('analytics',decision.owner,...publishedAnalytics.bounds);
          assert.deepEqual(published.files,publishedAnalytics.files);
          assert(published.files.byUploader.some((row: {actor: string; bytes: number}) =>
            row.actor === publishedAnalytics.patchUploader && row.bytes === forum.bytes));
        }
        assert.equal(observation.poll, null);
        assert.equal((await board.presence.detail(decision.owner, decision.rotatedAgent)).poll, null);
      }
      await assert.rejects(read(join(pilot, 'fixture-agent.key')), /enrolled credential|unavailable/);
      return predatesHistory;
    } finally {
      await board.close();
      store.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
const assignedPredatesHistory = await verify(true);
const withdrawnPredatesHistory = await verify(false);
console.log(
  JSON.stringify({
    task,
    restoredCursor: receipt.advancedCursor,
    heldAfterRestart: false,
    restoredServiceHealth: {ready:true,held:0,refusedReports:0,pilotMeasuredHealth:!!activity.health},
    deniedAfterPermissionLoss: true,
    withdrawnAndReassignedScopeHidden: true,
    retiredKeyDenied: true,
    analytics: activity.analytics ? {answered:activity.analytics.responses.answered, patchBytes:publishedAnalytics.patchBytes, revokedScopeMessages:0} : undefined,
    ...(assignedPredatesHistory && withdrawnPredatesHistory ? { legacyWindowHasNoInventedSamples: true } : {}),
    listenerSample: activity.listeners
      ? { at: activity.listeners.sampledAt, visible: 1, revoked: 0, coveragePreserved: true }
      : undefined
  })
);
