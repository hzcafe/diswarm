import { registryPath } from '../src/install.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { copyRegular, present } from '../src/board-backup.js';
import { BoardService } from '../src/board-service.js';
import { Store } from '../src/store.js';

const [fixture, binary] = process.argv.slice(2);
if (!fixture || !binary)
  throw new Error('Use bun scripts/verify-swarm-spaces-backup.ts PILOT_RESULT_DIRECTORY STANDALONE_BINARY');
const pilot = resolve(fixture),
  executable = resolve(binary);
const result = JSON.parse(await readFile(join(pilot, 'result.json'), 'utf8'));
const proof = result.spaceReceipt,
  forum = result.forumReceipt.forum;
assert(proof && proof.channel === result.forumReceipt.post && proof.reviewedPatchSha256 === result.sha256);
const owner = proof.actor.slice('discord:'.length),
  viewer = { member: owner };
const scratch = await mkdtemp(join(tmpdir(), 'dx-space-restore-')),
  config = join(scratch, 'discordex.config.json'),
  key = join(pilot, 'replacement-agent.key');
const native = join('board', 'spaces', forum);
async function restoreSnapshot() {
  const dir = await mkdtemp(join(scratch, 'state-'));
  await copyRegular(join(pilot, 'board.sqlite'), registryPath(dir));
  if (await present(join(pilot, 'board.sqlite-wal')))
    await copyRegular(join(pilot, 'board.sqlite-wal'), registryPath(dir) + '-wal');
  await copyRegular(join(pilot, native), join(dir, native));
  return dir;
}
async function withService(
  dir: string,
  enabled: boolean,
  work: (board: BoardService, read: (...args: string[]) => Promise<any>) => Promise<void>
) {
  await writeFile(
    config,
    JSON.stringify({
      guildId: result.forumReceipt.guild,
      channelId: proof.channel,
      boardForumId: forum,
      stateDir: dir,
      boardSpaces: enabled,
      boardOperatorUserIds: [owner],
      allowedUserIds: [owner],
      approverUserIds: [owner]
    })
  );
  const store = new Store(registryPath(dir));
  const board = new BoardService(
    store,
    forum,
    () => {},
    { projectRoots: [], boardNotes: false, boardSpaces: enabled, boardOperatorUserIds: [owner] },
    async (id) => id === owner
  );
  try {
    board.listen(dir);
    await work(board, async (...args) => {
      const cmd = Bun.spawn([executable, 'board', 'space', ...args, '--credential-file', key], {
        cwd: scratch,
        env: { PATH: '/usr/bin:/bin', DISWARM_CONFIG: config },
        stdout: 'pipe',
        stderr: 'pipe'
      });
      const [out, err, code] = await Promise.all([
        new Response(cmd.stdout).text(),
        new Response(cmd.stderr).text(),
        cmd.exited
      ]);
      if (code) throw new Error(err.trim());
      return JSON.parse(out);
    });
  } finally {
    await board.close();
    store.close();
  }
}
try {
  const recovered = await restoreSnapshot();
  const originalIds = [proof.evidence, proof.workerEntry, ...(proof.protocol ? [proof.protocol.reply] : [])];
  let newEntry: string;
  await withService(recovered, true, async (board, read) => {
    assert.equal((await board.spaces!.info(viewer, proof.board)).id, proof.boardId);
    if (result.watchersReceipt) {
      const { task, sha256, lane, source, generations, replies, origin } = result.watchersReceipt;
      const list = await board.spaces!.listWatchers(viewer, proof.board, lane);
      assert.equal(list.items.length, 2);
      const restoredReplies: string[] = [];
      for (const gen of generations) {
        const w = await board.spaces!.inspectWatcher(viewer, proof.board, lane, gen);
        assert.equal(w.state, 'stopped');
        assert.equal(w.effects.filter((e) => e.state === 'cycle' && e.acked).length, 1);
        const sent = w.effects.filter((e) => e.state === 'sent');
        assert.equal(sent.length, 2);
        for (const e of sent) {
          assert(e.acked && e.origin === origin && e.message);
          assert(e.source === source ? e.chain.length === 1 && !e.parent : e.chain.length === 2 && e.parent);
          const reply = await board.spaces!.message(viewer, proof.board, lane, e.message);
          assert.equal(reply.text, w.spec.reply);
          assert.equal(reply.channel, lane);
          restoredReplies.push(e.message);
        }
      }
      const original = await board.spaces!.message(viewer, proof.board, lane, source);
      assert.equal(original.text, 'Private watcher review ' + task + ' ' + sha256);
      assert.equal(new Set(restoredReplies).size, 4);
      assert.deepEqual(restoredReplies.sort(), [...replies].sort());
      const grants = await board.spaces!.grants(viewer, proof.board);
      assert(list.items.every((w) => !grants.some((g) => g.id === w.grant)));
      await assert.rejects(read('message', proof.board, lane, source), /unavailable/);
    }
    if (result.rulesReceipt) {
      const { revision, lane, message, task, sha256 } = result.rulesReceipt;
      const policy = await board.spaces!.rules(viewer, proof.board, lane);
      assert.equal(policy.version, revision);
      assert.deepEqual(
        policy.history.map((h) => h.version),
        [3, 2, 1]
      );
      const marker = 'Private rule review ' + task + ' ' + sha256;
      assert.equal((await board.spaces!.message(viewer, proof.board, lane, message)).text, marker);
      const sample = await board.spaces!.testRules(viewer, proof.board, lane, 'api', 'post', 'Reviewed: ' + marker);
      assert.equal(sample.text, marker);
      assert.equal(sample.labels.stage, 'verified');
      await assert.rejects(
        board.spaces!.post(viewer, proof.board, lane, 'Draft: ' + marker, 'verify-denial'),
        /Finish the draft/
      );
      await assert.rejects(read('message', proof.board, lane, message), /unavailable/);
    }
    if (result.scheduleReceipt) {
      const { schedule, lane, message, task, sha256 } = result.scheduleReceipt;
      const entries = await board.spaces!.schedules(viewer, proof.board, lane, undefined, true);
      assert.equal(entries.length, 1);
      assert.equal(entries[0]?.id, schedule);
      assert.equal(entries[0]?.state, 'done');
      assert.equal(entries[0]?.sent, 1);
      assert.equal(entries[0]?.last, message);
      const post = await board.spaces!.message(viewer, proof.board, lane, message);
      assert.equal(post.text, 'Private scheduled review ' + task + ' ' + sha256);
      assert.deepEqual(post.schedule, { id: schedule, n: 0 });
      await assert.rejects(read('message', proof.board, lane, message), /unavailable/);
    }
    if (result.integrationReceipt) {
      const { installation, grant, lane, message } = result.integrationReceipt;
      const [provider] = await board.spaces!.integrationStatus(viewer, proof.board, lane);
      assert(provider);
      assert.equal(provider.key, installation);
      assert.equal(provider.grant, null);
      assert.equal(provider.history.find((entry) => entry.grant === grant)?.handoffs.acked, 1);
      const imported = await board.spaces!.message(viewer, proof.board, lane, message);
      assert.equal(imported.text, 'Private provider receipt ' + result.task + ' ' + result.sha256);
      await assert.rejects(read('integration-access', proof.board, lane, installation), /unavailable/);
    }
    await assert.rejects(read('message', proof.board, proof.path, proof.workerEntry), /unavailable/);
    const original = await board.spaces!.message(viewer, proof.board, proof.path, proof.evidence);
    assert.equal(createHash('sha256').update(original.text).digest('hex'), proof.privateTextSha256);
    if (proof.protocol) {
      const restored = await board.spaces!.download(
        viewer,
        proof.board,
        proof.path,
        proof.protocol.reply,
        proof.protocol.file
      );
      assert.equal(restored.bytes.length, proof.protocol.bytes);
      assert.equal(createHash('sha256').update(restored.bytes).digest('hex'), result.sha256);
    }
    const submission = await board.spaces!.message(viewer, proof.board, proof.path, proof.workerEntry);
    await board.spaces!.grant(viewer, proof.board, proof.path, 'agent:' + proof.agent, 'writer', 'restore-grant');
    const replay = await read('post', proof.board, proof.path, submission.text, '--request-id', 'read-review');
    assert.equal(replay.id, proof.workerEntry);
    newEntry = (await read('post', proof.board, proof.path, 'Restore-only message', '--request-id', 'restore-send')).id;
  });
  await withService(recovered, false, async (board, read) => {
    assert(!board.spaces);
    await assert.rejects(read('list'), /enabled forum/);
  });
  await withService(recovered, true, async (_board, read) => {
    const ids: string[] = [];
    let cursor: string | null = '0';
    do {
      const page = await read('history', proof.board, proof.path, '--cursor', cursor);
      ids.push(...page.items.map((m: any) => m.id));
      cursor = page.next;
    } while (cursor);
    assert.deepEqual(ids, [...originalIds, newEntry]);
    assert.equal(
      (await read('post', proof.board, proof.path, 'Restore-only message', '--request-id', 'restore-send')).id,
      newEntry
    );
  });
  await withService(await restoreSnapshot(), true, async (board, read) => {
    const untouched = await board.spaces!.history(viewer, proof.board, proof.path, '0');
    assert.deepEqual(
      untouched.items.map((m) => m.id),
      originalIds
    );
    await assert.rejects(read('info', proof.board), /unavailable/);
  });
  console.log(
    JSON.stringify({
      board: proof.board,
      boardId: proof.boardId,
      originalMessages: originalIds.length,
      restoredMessages: originalIds.length + 1,
      sdkPatchSha256: proof.protocol?.sha256,
      revokedIntegration: result.integrationReceipt?.grant,
      completedSchedule: result.scheduleReceipt?.schedule,
      stoppedWatchers: result.watchersReceipt?.generations.length,
      postingRuleRevision: result.rulesReceipt?.revision,
      revokedBeforeRestoreGrant: true,
      duplicatePosts: 0,
      disabledAndReopened: true,
      originalSnapshotUnchanged: true
    })
  );
} finally {
  await rm(scratch, { recursive: true, force: true });
}
