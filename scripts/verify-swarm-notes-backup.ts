import { registryPath } from '../src/install.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFile, cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { BoardService } from '../src/board-service.js';
import { Store } from '../src/store.js';

// Run on a closed notes pilot. All writable state and the installed binary live in the scratch directory.
const [fixture, binary] = process.argv.slice(2);
assert(fixture && binary, 'Usage: bun scripts/verify-swarm-notes-backup.ts COMPLETED_FIXTURE RELEASE_BINARY');
const pilot = resolve(fixture);
const {
  task,
  notesReceipt: notes,
  forumReceipt: forum,
  assignmentReceipt: assignment
} = await Bun.file(join(pilot, 'result.json')).json();
assert(notes?.version === 2 && forum?.forum && task);
const scratch = await mkdtemp(join(tmpdir(), 'dx-notes-'));
try {
  const executable = join(scratch, 'discordex');
  await copyFile(resolve(binary), executable);
  async function restore(complete: boolean) {
    const dir = join(scratch, complete ? 'restored' : 'incomplete');
    await mkdir(join(dir, 'board'), { recursive: true, mode: 0o700 });
    await copyFile(join(pilot, 'board.sqlite'), registryPath(dir));
    if (complete) await cp(join(pilot, 'board', 'upstream'), join(dir, 'board', 'upstream'), { recursive: true });
    const config = join(dir, 'discordex.config.json');
    await writeFile(
      config,
      JSON.stringify({
        stateDir: dir,
        guildId: forum.guild,
        channelId: forum.post,
        boardForumId: forum.forum,
        allowedUserIds: [forum.reactedBy],
        approverUserIds: [forum.reactedBy]
      })
    );
    const offline = Bun.spawn([executable, 'board', 'verify-notes-backup', dir], {
      cwd: scratch,
      env: { PATH: '/usr/bin:/bin' },
      stdout: 'pipe',
      stderr: 'pipe'
    });
    const [out, err, status] = await Promise.all([
      new Response(offline.stdout).text(),
      new Response(offline.stderr).text(),
      offline.exited
    ]);
    if (complete) {
      assert.equal(status, 0, err);
      assert.deepEqual(JSON.parse(out), { scopes: 1, versions: 2, bytes: notes.bytes + assignment.evidence.bytes });
    } else {
      assert.notEqual(status, 0);
      assert.match(err, /missing acknowledged notes/);
    }
    const store = new Store(registryPath(dir));
    const service = new BoardService(store, forum.forum, () => {});
    try {
      service.listen(dir);
      const read = async (...args: string[]) => {
        const cmd = Bun.spawn([executable, 'board', ...args], {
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
      };
      if (!complete) {
        await assert.rejects(read('notes', task), /matching Board backup/);
        const update = join(dir, 'update.md');
        await writeFile(update, 'Restore check');
        await assert.rejects(read('save-notes', task, notes.boundary, '0', '--file', update), /matching Board backup/);
        return;
      }
      for (const [version, digest, author] of [
        [1, notes.entrySha256, notes.scriptedDiscordAuthor],
        [2, notes.sha256, notes.workerAuthor]
      ]) {
        const restored = await read('notes', task, String(version));
        assert.equal(restored.version, version);
        assert.equal(restored.author, author);
        assert.equal(restored.boundary, notes.boundary);
        assert.equal(createHash('sha256').update(restored.body).digest('hex'), digest);
      }
      await assert.rejects(
        read('notes', task, '--credential-file', join(pilot, 'replacement-agent.key')),
        /unavailable/
      );
    } finally {
      await service.close();
      store.close();
    }
  }
  await restore(true);
  await restore(false);
  console.log(
    JSON.stringify({
      fixture: basename(pilot),
      task,
      restoredVersions: [1, 2],
      verifiedLatestSha256: notes.sha256,
      revokedWorkerDenied: true,
      incompleteBackupReadDenied: true,
      incompleteBackupWriteDenied: true,
      release: basename(binary)
    })
  );
} finally {
  await rm(scratch, { recursive: true, force: true });
}
