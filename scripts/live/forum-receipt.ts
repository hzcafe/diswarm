import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { ChannelType, REST, Routes, type APIChannel } from 'discord.js';
import { z } from 'zod';
import { CodexClient, readTurns } from '../../src/codex.js';
import { readConfig } from '../../src/config.js';
import { sha256Hex } from '../../src/digest.js';
import { ForumAgent } from '../../src/forum-agent.js';
import { getMessage, messageVersion } from '../../src/forum-api.js';
import { forumCommand } from '../../src/forum-cli.js';
import { discordToken } from '../../src/install.js';
import { prepareWorkerCheckout } from '../../src/swarm-provider.js';
import { reviewedCommandReceipts } from '../swarm-approval-receipts.js';
import { observeProduction } from '../swarm-isolation.js';

const id = z.string().regex(/^[1-9]\d{16,19}$/);
const worker = z.object({ id: z.string(), thread: z.string(), turn: z.string(), stage: z.literal('ended') });
const zeroLeaks = { bindings: 0, inputs: 0, approvals: 0, routedMessages: 0 };
const pilot = z.object({
  task: z.string(), revision: z.string().regex(/^[a-f0-9]{40}$/), workers: z.tuple([worker, worker]),
  sha256: z.string(), receiptSha256: z.string(), verdict: z.string().min(1), candidateEntry: z.number(),
  forumReceipt: z.object({ guild: id, forum: id, post: id, starter: id, reply: id, candidate: id, attachment: id,
    verdict: id, bytes: z.number().int().positive() }),
  isolation: z.object({ production: z.record(z.string(), z.number()), unrelated: z.object({ before: z.number(), after: z.number() }) })
});
type Pilot = z.infer<typeof pilot>;

function verifyApproval(root: string, result: Pilot) {
  const db = new Database(join(root, 'board.sqlite'), { readonly: true });
  try {
    const f = result.forumReceipt;
    const receipts = reviewedCommandReceipts(db, f.forum);
    assert.equal(receipts.length, 1);
    const [receipt] = receipts;
    assert(receipt && receipt.actor === 'fixture-approver' && receipt.itemId === 'receipt-copy');
    assert.equal(receipt.commandSha256, sha256Hex('cp -- ../../fixture-receipt.txt receipt.txt'));
    const [workerJob, reviewer] = result.workers;
    assert.equal(receipt.task, result.task);
    assert.equal(receipt.entry, result.candidateEntry);
    assert.equal(receipt.revision, result.revision);
    assert.equal(receipt.post, f.post);
    assert.equal(receipt.candidateMessage, f.candidate);
    assert.equal(receipt.candidateAttachment, f.attachment);
    assert.equal(receipt.candidateHash, result.sha256);
    assert.equal(receipt.workerThread, workerJob.thread);
    assert.equal(receipt.workerTurn, workerJob.turn);
    assert.equal(receipt.reviewerThread, reviewer.thread);
    assert.equal(receipt.reviewerTurn, reviewer.turn);
    assert.notEqual(workerJob.id, reviewer.id);
    assert.notEqual(workerJob.thread, reviewer.thread);
  } finally { db.close(); }
}

async function verifyReviewer(socket: string, result: Pilot) {
  const [, job] = result.workers;
  const codex = new CodexClient(socket);
  const ready = once(codex, 'ready', { signal: AbortSignal.timeout(15_000) });
  codex.start();
  try {
    await ready;
    const page = await readTurns(codex, job.thread, { limit: 2, sortDirection: 'desc', itemsView: 'full' });
    assert(!page.nextCursor && page.data.length === 1);
    const [turn] = page.data;
    assert(turn?.id === job.turn && turn.status === 'completed' && turn.items);
    assert.deepEqual(turn.items.filter(m => m.type === 'userMessage').map(m => m.clientId), [job.id]);
    const final = turn.items.findLast(m => m.type === 'agentMessage' && m.phase !== 'commentary');
    assert(typeof final?.text === 'string' && final.text.includes(result.verdict), 'Pilot verdict differs from the reviewer response.');
    const checks = turn.items.filter(m => m.type === 'commandExecution' && m.exitCode === 0);
    assert(checks.length && checks.some(m => typeof m.command === 'string' && m.command.includes('receipt.txt')));
    return { thread: job.thread, turn: turn.id, successfulCommands: checks.length };
  } finally { codex.stop(); }
}

const wrong = (digest: string) => (digest.startsWith('0') ? '1' : '0') + digest.slice(1);

async function verifyDelivery(agent: ForumAgent, root: string, result: Pilot, version: string) {
  const f = result.forumReceipt; const view = await agent.inspect(f.post);
  const get = (message: string) => {
    const entry = view.messages.find(m => m.id === message);
    assert(entry && entry.author === agent.me && entry.bot && !entry.edited);
    return entry;
  };
  assert.equal(f.starter, f.post);
  get(f.starter);
  const verdict = get(f.verdict); const reply = get(f.reply);
  assert.equal(verdict.replyTo, f.candidate);
  assert.equal(reply.replyTo, f.starter);
  assert(verdict.text.includes(result.sha256) && verdict.text.includes(result.verdict.slice(0, 1100)));
  assert(get(f.candidate).files.some(file => file.id === f.attachment && file.size === f.bytes));
  const dir = await mkdtemp(join(tmpdir(), 'diswarm-receipt-'));
  try {
    const patch = join(dir, 'candidate.patch');
    const download = (hash: string, expected: string) => forumCommand(agent, [
      'file', f.post, f.candidate, f.attachment, '--output', patch, '--sha256', hash, '--version', expected
    ]);
    await assert.rejects(download(result.sha256, wrong(version)), /message version changed/);
    await assert.rejects(download(wrong(result.sha256), version), /digest mismatch/);
    assert.deepEqual(await readdir(dir), []);
    const saved = await download(result.sha256, version);
    assert.deepEqual(saved, { path: patch, sha256: result.sha256, bytes: f.bytes });
    const cwd = join(dir, 'checkout');
    await prepareWorkerCheckout({ id: result.task, repository: join(root, 'seed'), revision: result.revision, cwd });
    const git = (...args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
      cwd, env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }
    }).toString().trim();
    git('apply', '--index', '--', patch);
    assert.equal(git('diff', '--cached', '--name-status'), 'M\treceipt.txt');
    assert.match(git('ls-files', '--stage', 'receipt.txt'), /^100644 /);
    const bytes = await readFile(join(cwd, 'receipt.txt'));
    assert.equal(sha256Hex(bytes), result.receiptSha256);
    assert.deepEqual(bytes, await readFile(join(root, 'fixture-receipt.txt')));
    const expected = /^Expected receipt line \(follow with one newline\)\n(forum-[a-f0-9-]+)$/.exec(reply.text);
    assert(expected);
    assert.deepEqual(bytes, Buffer.from(expected[1] + '\n'));
  } finally { await rm(dir, { recursive: true, force: true }); }
}

const source = process.argv[2];
assert(source, 'Pass the auto-* directory from bun scripts/smoke-swarm.ts --forum-approval-fixture');
const root = await realpath(source);
const config = await readConfig(); const token = discordToken();
const result = pilot.parse(await Bun.file(join(root, 'result.json')).json());
const f = result.forumReceipt;
assert(token && f.forum === config.boardForumId && f.guild === config.guildId);
assert.deepEqual(result.isolation.production, zeroLeaks);
assert.equal(result.isolation.unrelated.before, result.isolation.unrelated.after);
verifyApproval(root, result);
const isolation = observeProduction(config.stateDir);
assert(isolation, 'Production registry unavailable');
const rest = new REST({ retries: 0 }).setToken(token);
const parent = await rest.get(Routes.channel(f.forum)) as APIChannel;
assert(parent.type === ChannelType.GuildForum && parent.name === 'swarm-pilot' && parent.guild_id === f.guild);
const agent = await ForumAgent.connect({ get: rest.get.bind(rest), async post() { throw new Error('Read-only check'); } }, f.forum);
const reviewer = await verifyReviewer(config.socketPath, result);
const version = messageVersion(await getMessage(rest, f.post, f.candidate));
await verifyDelivery(agent, root, result, version);
const current = isolation(result.workers, [f.starter, f.reply, f.candidate, f.verdict]);
assert.deepEqual(current.production, zeroLeaks);
console.log(JSON.stringify({ checkedAt: new Date(), task: result.task, approval: 'scripted', reviewer,
  ...f, sha256: result.sha256, receiptSha256: result.receiptSha256, production: current.production,
  unrelatedDuringPilot: result.isolation.unrelated, download: { version, staleVersionDenied: true, wrongHashDenied: true,
    filesAfterDenials: 0, verifiedRetry: true } }, null, 2));
