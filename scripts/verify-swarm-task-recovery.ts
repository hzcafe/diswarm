import { registryPath } from '../src/install.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { BoardService } from '../src/board-service.js';
import { Store } from '../src/store.js';
import { openBoardAuthority } from '../src/board-authority.js';
import { present } from '../src/board-backup.js';
import { readConfig } from '../src/config.js';
import { PilotForum } from './swarm-forum.js';
import { observeProduction } from './swarm-isolation.js';

const [source, binary] = process.argv.slice(2);
assert(source && binary, 'Supply the stopped swarm pilot directory and compiled Diswarm binary.');
const pilot = resolve(source),
  executable = resolve(binary),
  root = await mkdtemp(join(tmpdir(), 'dx-reverse-forum-'));
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const result = JSON.parse(await readFile(join(pilot, 'result.json'), 'utf8')),
  receipt = result.forumReceipt;
const reviewed = result.fixtureReceipts.find((r: any) => r.task === result.task && r.candidateHash === result.sha256);
assert(
  reviewed &&
    reviewed.actor === 'fixture-approver' &&
    reviewed.reviewerThread !== reviewed.workerThread &&
    !reviewed.reviewerThread.startsWith('fixture-')
);
const config = await readConfig();
const checkProduction = observeProduction(config.stateDir);
assert.equal(receipt.guild, config.guildId);
assert.equal(receipt.forum, config.boardForumId);
const cli = async (...args: string[]) => {
  const child = Bun.spawn([executable, 'board', ...args], {
    cwd: root,
    env: { PATH: '/usr/bin:/bin' },
    stdout: 'pipe',
    stderr: 'pipe'
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited
  ]);
  assert.equal(code, 0, err);
  return JSON.parse(out);
};
const git = (dir: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-C', dir, ...args], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' }
  });
try {
  const backup = join(root, 'backup');
  await mkdir(backup);
  const pilotRegistry = join(pilot, 'board.sqlite'),
    originalHash = sha(await readFile(pilotRegistry));
  for (const suffix of ['', '-wal'])
    if (await present(pilotRegistry + suffix))
      await copyFile(pilotRegistry + suffix, registryPath(backup) + suffix);
  const forum = await PilotForum.connect(config.guildId, config.boardForumId);
  const initial = new Store(registryPath(backup));
  let uploaded;
  try {
    uploaded = JSON.parse(initial.getMeta('attachments:' + receipt.post + ':' + receipt.candidate) ?? '[]').find(
      (r: any) => r.id === receipt.attachment
    );
    assert.equal(uploaded.hash, result.sha256);
  } finally {
    initial.close();
  }
  const patch = await forum.candidate(receipt.post, receipt.candidate, uploaded, receipt.bytes);
  assert.equal(sha(patch.bytes), result.sha256);
  const verdict = await forum.read(receipt.post, receipt.verdict);
  assert(verdict.content.includes(result.sha256) && verdict.message_reference?.message_id === receipt.candidate);
  const evaluator = join(root, 'checkout');
  git(root, 'clone', '--no-local', '--no-checkout', join(pilot, 'seed'), evaluator);
  git(evaluator, 'checkout', '--detach', result.revision);
  const patchFile = join(root, 'candidate.patch');
  await writeFile(patchFile, patch.bytes, { mode: 0o600 });
  git(evaluator, 'apply', '--index', patchFile);
  assert.equal(git(evaluator, 'diff', '--cached', '--name-only').trim(), 'receipt.txt');
  assert.equal(sha(await readFile(join(evaluator, 'receipt.txt'))), result.receiptSha256);
  const staged = await cli('stage-tasks', backup, receipt.forum, join(root, 'stages'));
  const mf = JSON.parse(await readFile(join(staged.directory, 'manifest.json'), 'utf8'));
  assert.equal(mf.format, 3);
  const oldCopy = mf.discussion.copies.find((c: any) => c.task === result.task && c.message === receipt.candidate);
  assert(oldCopy && oldCopy.entry === result.candidateEntry && oldCopy.files.length === 1);
  assert.equal(oldCopy.files[0].discordId, receipt.attachment);
  assert.equal(oldCopy.files[0].hash, result.sha256);
  const initialCopies = mf.discussion.copies.length;
  const initialFiles = mf.discussion.copies.flatMap((c: any) => c.files);
  const stagedAnswer = mf.discussion.copies.find((c: any) => c.task === result.task && c.direction === 'incoming');
  assert(stagedAnswer, 'Missing recorded coordinator answer');
  const reviewedId = mf.mappings.find((m: any) => m.source === result.task).upstream;
  const branch = join(root, 'writer');
  await cp(join(staged.directory, 'upstream'), branch, { recursive: true });
  const native = await openBoardAuthority(branch),
    actor = 'local:' + process.getuid!() + '+recovery';
  const api = async (path: string, body: unknown) => {
    const r = await native.request(actor, path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    });
    assert(r.ok, path + ' ' + r.status);
    return r.json();
  };
  let newId: string, handoffId: string, attached: string, orphan: string;
  try {
    // Inspect the cold native thread and both copies of the evidence before making new work.
    const page = await native.request(actor, '/messages/' + reviewedId);
    assert(page.ok);
    const replies = (await page.json()).replies;
    assert(
      replies.some(
        (r: any) =>
          r.id === stagedAnswer.native &&
          r.text.includes('Expected receipt line') &&
          r.labels['discord.message'] === stagedAnswer.message
      )
    );
    assert(replies.some((r: any) => r.id === oldCopy.native && r.attachments[0].id === oldCopy.files[0].native));
    await api('/messages/' + oldCopy.native + '/reactions', { emoji: 'eyes' });
    const archived = await native.request(actor, '/attachments/' + oldCopy.files[0].native);
    assert(archived.ok);
    assert.equal(sha(new Uint8Array(await archived.arrayBuffer())), result.sha256);
    const { task } = await api('/tasks', {
      id: 'follow-up-after-review',
      channel: 'tasks/' + receipt.forum,
      noSync: true,
      text: 'Recheck delivered patch ' + result.sha256,
      needs: [reviewedId]
    });
    newId = task.id;
    const upload = async (profile: string) => {
      const sent = await native.request('local:' + process.getuid!() + '+' + profile, '/attachments', {
        method: 'POST',
        headers: { 'x-board-filename': 'reviewed.patch', 'content-type': 'application/octet-stream' },
        body: new Uint8Array(patch.bytes)
      });
      assert.equal(sent.status, 201);
      return (await sent.json()).attachment.id as string;
    };
    attached = await upload('recovery');
    orphan = await upload('private-uploader');
    assert.notEqual(attached, orphan);
    await api('/messages', {
      id: 'review-evidence',
      re: newId,
      noSync: true,
      text: 'Independent review evidence',
      attachments: [attached]
    });
    const handoff = await api('/tasks', {
      id: 'continue-after-recovery',
      channel: 'tasks/' + receipt.forum,
      noSync: true,
      text: 'Verify the recovered dependency',
      needs: [newId]
    });
    handoffId = handoff.task.id;
    assert.equal(handoff.task.task.state, 'waiting');
    const { claim } = await api('/tasks/' + newId + '/claim', {});
    await api('/tasks/' + newId + '/renew', { epoch: claim.epoch, token: claim.token });
    await api('/tasks/' + newId + '/complete', { epoch: claim.epoch, token: claim.token, result: result.sha256 });
    const temporary = await api('/tasks/' + handoffId + '/claim', {});
    await api('/tasks/' + handoffId + '/release', { epoch: temporary.claim.epoch, token: temporary.claim.token });
  } finally {
    await native.close();
  }
  const recover = () => cli('recover-task-delta', backup, staged.directory, branch, join(root, 'restores'));
  const recovery = await recover(),
    again = await recover();
  assert(again.reused && again.registrySha256 === recovery.registrySha256);
  const cold = join(root, 'cold');
  await mkdir(cold);
  await copyFile(registryPath(recovery.directory), registryPath(cold));
  const store = new Store(registryPath(cold)),
    board = new BoardService(store, receipt.forum, () => {});
  try {
    board.listen(cold);
    await writeFile(
      join(root, 'discordex.config.json'),
      JSON.stringify({
        stateDir: cold,
        guildId: receipt.guild,
        channelId: receipt.post,
        boardForumId: receipt.forum,
        allowedUserIds: [receipt.reactedBy],
        approverUserIds: [receipt.reactedBy]
      }),
      { mode: 0o600 }
    );
    const mapped = await cli('recovery-map', recovery.nativeOrigin, newId);
    const created = await cli('recovery-receipt', recovery.nativeOrigin, 'follow-up-after-review');
    assert.equal(created.task, mapped.task);
    const history = await cli('history', mapped.task);
    assert.deepEqual(
      history.filter((e: any) => e.type.startsWith('task.')).map((e: any) => e.type),
      ['task.created', 'task.ready', 'task.claimed', 'task.renewed', 'task.completed']
    );
    assert.deepEqual(board.tasks.get(mapped.task).needs, [result.task]);
    assert.equal(history.at(-1).result, result.sha256);
    const fileReceipt = await cli('recovery-receipt', recovery.nativeOrigin, 'review-evidence');
    assert.equal(fileReceipt.uploads[0].id, attached);
    assert.equal(fileReceipt.uploads[0].sha256, result.sha256);
    assert.equal(recovery.originalDiscussionCopies, initialCopies);
    const originalCopy = await cli('recovery-message', recovery.nativeOrigin, oldCopy.native);
    assert.equal(originalCopy.message, receipt.candidate);
    assert.equal(originalCopy.entry, result.candidateEntry);
    assert.equal(originalCopy.channel, receipt.post);
    const groups = await cli('reactions', result.task, '--entry', String(originalCopy.entry), '--profile', 'recovery');
    assert(groups.reactions.some((g: any) => g.emoji === 'eyes' && g.me && g.by.includes(actor)));
    assert.equal(
      board.tasks
        .events(0, result.task, true)
        .filter((e) => e.type === 'message.reacted' && e.actor === actor && e.entry === originalCopy.entry).length,
      1
    );
    assert.equal(recovery.uploads, initialFiles.length + 2);
    assert.equal(
      recovery.uploadBytes,
      initialFiles.reduce((n: number, f: any) => n + f.size, 0) + 2 * patch.bytes.length
    );
    const attachmentPath = join(root, 'native-evidence.patch'),
      privatePath = join(root, 'private.patch');
    const download = (id: string, profile: string, path: string) =>
      cli('recovery-file', recovery.nativeOrigin, id, '--output', path, '--profile', profile);
    await download(attached, 'recovery-reader', attachmentPath);
    await assert.rejects(download(orphan, 'recovery-reader', privatePath), /Recovered file unavailable/);
    assert.equal(await present(privatePath), false);
    await download(orphan, 'private-uploader', privatePath);
    assert.equal(sha(await readFile(privatePath)), result.sha256);
    assert.equal(sha(await readFile(attachmentPath)), result.sha256);
    const independent = join(root, 'recovered-checkout');
    git(root, 'clone', '--no-local', '--no-checkout', join(pilot, 'seed'), independent);
    git(independent, 'checkout', '--detach', result.revision);
    git(independent, 'apply', '--index', attachmentPath);
    assert.equal(git(independent, 'diff', '--cached', '--name-only').trim(), 'receipt.txt');
    assert.equal(sha(await readFile(join(independent, 'receipt.txt'))), result.receiptSha256);
    assert.equal(board.tasks.get(result.task).reviewedPatch?.hash, result.sha256);
    const recoveredPatch = join(root, 'recovered.patch');
    await cli('file', result.task, String(result.candidateEntry), result.sha256, '--output', recoveredPatch);
    assert.equal(sha(await readFile(recoveredPatch)), result.sha256);
    const handoff = await cli('recovery-map', recovery.nativeOrigin, handoffId);
    const held = await cli('claim', handoff.task, '--profile', 'rollback-worker', '--request-id', 'recovered-claim');
    assert.equal(held.epoch, 2);
    assert.deepEqual(held.needs, [mapped.task]);
    const complete = () =>
      cli(
        'complete',
        handoff.task,
        String(held.epoch),
        result.sha256,
        '--profile',
        'rollback-worker',
        '--request-id',
        'recovered-completion'
      );
    const done = await complete();
    assert.equal(done.state, 'completed');
    assert.deepEqual(await complete(), done);
    const finished = await cli('history', handoff.task);
    assert.equal(finished.filter((e: any) => e.type === 'task.completed').length, 1);
    const changes = store.db
      .query<
        { n: number },
        [string, string]
      >('SELECT COUNT(*) AS n FROM outbox WHERE instr(payload,?)>0 OR instr(payload,?)>0')
      .get(mapped.task, handoff.task)!.n;
    assert.equal(changes, 0);
    assert.equal(sha(await readFile(pilotRegistry)), originalHash);
    const isolation = checkProduction?.(result.workers, [
      receipt.starter,
      receipt.reply,
      receipt.verdict,
      ...mf.discussion.copies.map((c: any) => c.message)
    ]);
    const originalDelivery = store.db
      .query('SELECT message,pending,blocked,partial FROM outbox WHERE key=? AND channel=?')
      .get('board-entry:' + receipt.forum + ':' + String(result.candidateEntry), receipt.post);
    assert.deepEqual(originalDelivery, { message: receipt.candidate, pending: 0, blocked: 0, partial: 0 });
    console.log(
      JSON.stringify({
        fixture: basename(pilot),
        task: result.task,
        reviewer: reviewed.reviewerThread,
        forumPost: receipt.post,
        candidate: receipt.candidate,
        verdict: receipt.verdict,
        patchBytes: patch.bytes.length,
        patchSha256: result.sha256,
        checkoutMatches: true,
        recoveredUploadCheckoutMatches: true,
        stagedDiscussionCopies: initialCopies,
        recoveredCandidateReaction: true,
        stagedFiles: initialFiles.length,
        stagedDeferred: mf.discussion.deferred.length,
        stagedCandidateEntry: originalCopy.entry,
        stagedReceiptMessage: originalCopy.message,
        uploads: recovery.uploads,
        uploadBytes: recovery.uploadBytes,
        orphanDeniedToPeer: true,
        uploadInventorySha256: recovery.inventorySha256,
        nativeFollowup: newId,
        restoredFollowup: mapped.task,
        nativeBoundary: recovery.boundary,
        reclaimedEpoch: held.epoch,
        restoredCompletionCount: 1,
        nativeHead: recovery.head,
        localEvents: recovery.events,
        tasks: recovery.tasks,
        originalReceipts: recovery.originalReceipts,
        deliveryCheckpoints: recovery.deliveryCheckpoints,
        recoveryReused: again.reused,
        detachedDeliveries: changes,
        productionIsolation: isolation ?? null,
        candidateDeliveryUnchanged: true,
        sourceUnchanged: true
      })
    );
  } finally {
    await board.close();
    store.close();
  }
} finally {
  await rm(root, { recursive: true, force: true });
}
