import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { boardCli, type BoardService } from '../src/board-service.js';
import type { Task } from '../src/board.js';
import type { Store } from '../src/store.js';
import type { DiscordAdapter } from '../src/discord.js';
import type { UploadedFile } from '../src/types.js';
import type { PilotForum } from './swarm-forum.js';
import { startPilotPipeline } from './swarm-run-guidance.js';

type Context = { adapter: DiscordAdapter; store: Store; forum: PilotForum; task: Task };
export async function submitJoinedPatch(ctx: Context, dir: string, signal: AbortSignal) {
  const key = join(dir, 'pilot-member.key');
  const command = (...args: string[]) => boardCli(dir, [...args, '--credential-file', key], signal).then(JSON.parse);
  const { agent } = await command('pair', ctx.forum.bot, 'joined-checkout');
  const run = await startPilotPipeline(ctx, { agent });
  const offered = await command('run-work', 'list', run);
  assert.deepEqual(
    offered.map((i: { task: string }) => i.task),
    [ctx.task.id]
  );
  const invitation = offered[0].invitation;
  const claim = await command('run-work', 'claim', invitation);
  let work = claim;
  while (!work.checkout) {
    signal.throwIfAborted();
    assert(['admitting', 'reserved', 'external'].includes(work.stage));
    await Bun.sleep(80);
    work = await command('run-work', 'status', invitation, claim.worker);
  }
  assert.equal(work.enrollment, agent);
  const digest = Bun.SHA256.hash(await readFile(join(work.checkout, 'receipt.txt')), 'hex');
  await writeFile(join(work.checkout, 'digest.txt'), digest + '\n', { flag: 'wx' });
  execFileSync('git', ['-C', work.checkout, 'add', '--', 'digest.txt']);
  const patch = execFileSync('git', ['-C', work.checkout, 'diff', '--cached', '--binary', '--', 'digest.txt']);
  const hash = Bun.SHA256.hash(patch, 'hex');
  await writeFile(join(work.checkout, work.candidate), patch, { flag: 'wx' });
  await command('run-work', 'renew', invitation, work.worker);
  for (let attempt = 0; attempt < 2; attempt++)
    {assert.equal((await command('run-work', 'submit', invitation, work.worker, hash)).submitted, hash);}
  return {
    run,
    agent,
    worker: work.worker,
    invitation,
    hash,
    bytes: patch.length,
    base: work.base,
    receiptDigest: digest
  };
}

export async function readJoinedPatch(
  ctx: Context,
  board: BoardService,
  guest: Awaited<ReturnType<typeof submitJoinedPatch>>
) {
  const task = await board.readTask(ctx.task.id);
  assert.equal(task.reviewedPatch?.hash, guest.hash);
  const entry = task.reviewedPatch.entry;
    const post = ctx.task.channel!;
  await ctx.adapter.deliverNativeCards();
  const receipt = ctx.store.db
    .query<
      { message: string },
      [string, number]
    >('SELECT message FROM board_managed_replies WHERE id=? AND entry=? AND delivered=1')
    .get(task.id, entry);
  assert(receipt?.message);
  const attached: UploadedFile[] = JSON.parse(ctx.store.getMeta('attachments:' + post + ':' + receipt.message) ?? '[]');
  assert.equal(attached.length, 1);
  assert.equal(attached[0]!.hash, guest.hash);
  const { bytes } = await ctx.forum.candidate(post, receipt.message, attached[0]!, guest.bytes);
  assert.equal(Bun.SHA256.hash(bytes, 'hex'), guest.hash);
  const review = ctx.store.db
    .query<{ thread: string; turn: string; cwd: string }, [string]>(
      `SELECT w.thread,w.turn,json_extract(w.spec,'$.cwd') AS cwd FROM board_worker_reviews r
    JOIN board_workers w ON w.id=r.reviewer WHERE r.implementer=? AND w.stage='ended'`
    )
    .get(guest.worker);
  assert(review?.thread && review.turn);
  // Apply the actual Discord bytes in a third checkout based on the exact inherited tree.
  const evaluator = join(ctx.store.binding(review.thread)!.cwd, '..', 'evaluator-joined');
  execFileSync('git', ['clone', '--quiet', '--no-hardlinks', review.cwd, evaluator]);
  execFileSync('git', ['-C', evaluator, 'checkout', '--quiet', '--detach', guest.base]);
  execFileSync('git', ['-C', evaluator, 'apply', '--index', '-'], { input: bytes });
  assert.equal(
    execFileSync('git', ['-C', evaluator, 'diff', '--cached', '--name-only'], { encoding: 'utf8' }).trim(),
    'digest.txt'
  );
  assert.equal(
    await readFile(join(evaluator, 'digest.txt'), 'utf8'),
    Bun.SHA256.hash(await readFile(join(evaluator, 'receipt.txt')), 'hex') + '\n'
  );
  return {
    ...guest,
    entry,
    message: receipt.message,
    attachment: attached[0]!.id,
    reviewer: review.thread,
    turn: review.turn
  };
}
