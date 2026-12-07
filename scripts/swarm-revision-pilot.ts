import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { Database } from 'bun:sqlite';
import type { Turn, UploadedFile } from '../src/types.js';
import type { RevisionRequest } from '../src/pr-revisions.js';
import { regressionReceipt } from '../src/issue-implementation.js';
import type { PilotForge } from './swarm-forge-fixture.js';
import type { PilotForum } from './swarm-forum.js';

export async function readRevisionPilot(
  db: Database,
  pilot: PilotForum,
  forge: PilotForge,
  r: RevisionRequest,
  native: boolean
) {
  assert(r.post && r.task && r.nextHead && r.comment && r.state === 'published');
  const jobs = db
    .query<
      { id: string; thread: string; turn: string; spec: string },
      [string]
    >("SELECT id,thread,turn,spec FROM board_workers WHERE task=? AND stage='ended' ORDER BY rowid")
    .all(r.task);
  assert.equal(jobs.length, 2);
  assert(jobs[0]!.thread !== jobs[1]!.thread && jobs.every((j) => j.thread && j.turn));
  const checks = jobs.map((job) => {
    const s = JSON.parse(job.spec);
    assert(s.revision === r.head && s.revisionWork === r.id);
    const v = db
      .query<{ json: string }, [string, string]>('SELECT json FROM turn_cards WHERE threadId=? AND turnId=?')
      .get(job.thread, job.turn);
    const turn: Turn = JSON.parse(v!.json).turn;
    assert(turn.id === job.turn && turn.status === 'completed');
    const answer = turn.items?.findLast((item) => item.type === 'agentMessage' && item.phase !== 'commentary');
    assert(answer && JSON.parse(answer.text).status === 'completed');
    return regressionReceipt({ kind: 'bug', command: r.command }, turn, s.cwd);
  });
  const candidate = JSON.parse(jobs[1]!.spec).candidate;
  assert(candidate.hash && candidate.revision === r.head);
  const pair = db
    .query<{ reviewer: string; hash: string }, [string]>('SELECT reviewer,hash FROM board_worker_reviews WHERE implementer=?')
    .get(jobs[0]!.id);
  assert(pair?.reviewer === jobs[1]!.id && pair.hash === candidate.hash);
  const message = native
    ? db
        .query<
          { message: string },
          [string, number]
        >('SELECT message FROM board_managed_replies WHERE id=? AND entry=? AND delivered=1')
        .get(r.task, candidate.entry)?.message
    : db
        .query<{ message: string }, [string]>('SELECT message FROM outbox WHERE key=? AND pending=0')
        .get('board-entry:' + pilot.forum + ':' + candidate.entry)?.message;
  assert(message);
  const registry = db
    .query<{ value: string }, [string]>('SELECT value FROM meta WHERE key=?')
    .get('attachments:' + r.post + ':' + message);
  const file = (JSON.parse(registry!.value) as UploadedFile[]).find((x) => x.hash === candidate.hash)!;
  const { bytes } = await pilot.candidate(r.post, message, file);
  assert.equal(Bun.SHA256.hash(bytes, 'hex'), candidate.hash);
  assert.equal(forge.git('rev-parse', r.nextHead + '^'), r.head);
  const journal = forge.snapshot();
  assert.equal(journal.pulls.length, 1);
  assert.equal(forge.git('rev-parse', journal.pulls[0]!.head), r.nextHead);
  const marker = '<!-- diswarm revision ' + r.id + ' patch ' + candidate.hash + ' -->';
  const comments = journal.comments.filter((c) => c.number === r.number && c.comment.body.split('\n')[0] === marker);
  assert.equal(comments.length, 1);
  const verdict = comments[0]!.comment;
  assert(verdict.id === r.comment && verdict.user.id === forge.config.botUserId && verdict.body.includes(r.nextHead));
  const receiptText =
    'Published independently reviewed revision ' +
    r.nextHead +
    ' · https://github.com/' +
    forge.config.repository +
    '/pull/' +
    r.number +
    '#issuecomment-' +
    r.comment;
  const notes = native
    ? db
        .query<
          { message: string },
          [string, string, string]
        >("SELECT message FROM board_managed_replies WHERE id=? AND post=? AND delivered=1 AND json_extract(payload,'$.content')=?")
        .all(r.originTask, r.channel, receiptText)
    : db
        .query<
          { message: string },
          [string, string]
        >("SELECT message FROM outbox WHERE channel=? AND pending=0 AND json_extract(payload,'$.content')=?")
        .all(r.channel, receiptText);
  assert.equal(notes.length, 1);
  const originMessage = notes[0]!.message;
  const posted = await pilot.read(r.channel, originMessage);
  assert(
    JSON.stringify(posted.components).includes(r.nextHead) &&
      JSON.stringify(posted.components).includes('#issuecomment-' + r.comment)
  );
  const tmp = mkdtempSync(join(tmpdir(), 'revision-readback-'));
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', tmp, '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8' }).trim();
  try {
    git('init', '-q', '--template=');
    git('fetch', '--quiet', '--no-tags', '--', forge.bare, r.head);
    git('checkout', '--quiet', '--detach', r.head);
    const run = () => spawnSync('/usr/bin/python3', ['-I', 'check_weekend.py'], { cwd: tmp, encoding: 'utf8' });
    const red = run();
    assert.equal(red.status, 1);
    assert(red.stderr.includes('Weekend must contain'));
    writeFileSync(join(tmp, '.git', 'candidate.patch'), bytes);
    git('apply', '--index', '--binary', '--', '.git/candidate.patch');
    assert.equal(git('diff', '--cached', '--name-only'), 'weekend.json');
    assert.equal(run().status, 0);
    assert.equal(git('write-tree'), forge.git('rev-parse', r.nextHead + '^{tree}'));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return {
    id: r.id,
    post: r.post,
    task: r.task,
    head: r.head,
    nextHead: r.nextHead,
    comment: r.comment,
    sha256: candidate.hash,
    jobs: jobs.map(({ id, thread, turn }) => ({ id, thread, turn })),
    checks,
    originMessage,
    messages: [message]
  };
}
