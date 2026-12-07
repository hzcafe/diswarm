import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { copyRegular, present } from '../src/board-backup.js';
import { BoardService } from '../src/board-service.js';
import { Store } from '../src/store.js';
import { registryPath } from '../src/install.js';

const [fixture, binary] = process.argv.slice(2);
if (!fixture || !binary)
  throw Error('Use bun scripts/verify-inbox-backup.ts STOPPED_PILOT_DIRECTORY STANDALONE_BINARY');
const pilot = resolve(fixture),
  executable = resolve(binary);
const r = JSON.parse(await readFile(join(pilot, 'result.json'), 'utf8'));
const proof = r.delegatedInbox,
  forum = r.forumReceipt.forum,
  original = join(pilot, 'board.sqlite');
assert(proof.withdrawn && proof.task === r.task && proof.post === r.forumReceipt.post && proof.hash === r.sha256);
const scratch = await mkdtemp(join(tmpdir(), 'dx-inbox-restore-'));
const digest = async (path: string) =>
  createHash('sha256')
    .update(await readFile(path))
    .digest('hex');
const before = await digest(original);
const config = join(scratch, 'config.json'),
  file = join(scratch, 'delivered.patch'),
  workerKey = join(pilot, 'inbox-helper.key');
async function run(work: (board: BoardService, call: (...args: string[]) => Promise<any>) => Promise<void>) {
  const store = new Store(registryPath(scratch));
  const board = new BoardService(
    store,
    forum,
    () => {},
    { projectRoots: [], allowedUserIds: [proof.owner] },
    async (id) => id === proof.owner
  );
  try {
    board.listen(scratch);
    const call = async (...args: string[]) => {
      const proc = Bun.spawn([executable, 'board', 'inbox', ...args, '--credential-file', workerKey], {
        cwd: scratch,
        env: { PATH: '/usr/bin:/bin', DISWARM_CONFIG: config },
        stdout: 'pipe',
        stderr: 'pipe'
      });
      const [out, err, status] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited
      ]);
      if (status) throw Error(err.trim() || out.trim());
      return JSON.parse(out);
    };
    await work(board, call);
  } finally {
    await board.close();
    store.close();
  }
}
try {
  await copyRegular(original, registryPath(scratch));
  if (await present(original + '-wal')) await copyRegular(original + '-wal', registryPath(scratch) + '-wal');
  await writeFile(
    config,
    JSON.stringify({
      guildId: r.forumReceipt.guild,
      channelId: proof.post,
      boardForumId: forum,
      stateDir: scratch,
      allowedUserIds: [proof.owner],
      approverUserIds: [proof.owner]
    })
  );
  await run(async (board, call) => {
    assert.equal((await call('search', proof.title)).count, 0);
    await assert.rejects(call('get', String(proof.item)), /unavailable/);
    const grant = await board.decisions.link(proof.owner, proof.agent, proof.post, 'restore-delegate');
    const toggle = board.decisions.delegateControl(proof.owner, proof.post, grant.grantId);
    assert.equal(toggle.enabled, false);
    await board.decisions.confirmDelegation(proof.owner, proof.post, toggle.token);
  });
  await run(async (board, call) => {
    const view = await call('get', String(proof.item));
    assert.equal(view.title, proof.title);
    const replay = await call('done', String(proof.item), '1', '--request-id', 'helper-close');
    assert.equal(replay.state, 'done');
    assert.equal(replay.version, 2);
    assert.equal(view.state, 'open');
    await assert.rejects(call('get', String(proof.hiddenItem)), /unavailable/);
    const downloaded = await call(
      'file',
      String(proof.item),
      proof.task,
      String(proof.source),
      proof.hash,
      '--output',
      file
    );
    assert.equal(downloaded.bytes, proof.bytes);
    assert.equal(await digest(file), proof.hash);
    assert((await readFile(file)).equals(await readFile(join(pilot, 'candidate.patch.txt'))));
    const grant = await board.decisions.link(proof.owner, proof.agent, proof.post, 'restore-delegate');
    await board.decisions.confirmDelegation(
      proof.owner,
      proof.post,
      board.decisions.delegateControl(proof.owner, proof.post, grant.grantId).token
    );
    await assert.rejects(call('done', String(proof.item), '1', '--request-id', 'helper-close'), /unavailable/);
  });
  assert.equal(await digest(original), before);
  console.log(
    JSON.stringify({
      task: proof.task,
      bytes: proof.bytes,
      sha256: proof.hash,
      withdrawalRestored: true,
      historicalReceiptRestored: true,
      enableSurvivedRestart: true,
      privateQuoteDenied: true,
      oldReceiptDenied: true,
      originalUnchanged: true
    })
  );
} finally {
  await rm(scratch, { recursive: true, force: true });
}
