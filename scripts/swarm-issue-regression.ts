import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { Database } from 'bun:sqlite';
import type { PilotForum } from './swarm-forum.js';
import { regressionReceipt, type IssueWork } from '../src/issue-implementation.js';
import type { Turn, UploadedFile } from '../src/types.js';

const check =
  "import json\nfrom pathlib import Path\nexpected = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']\nactual = json.loads(Path(__file__).with_name('week.json').read_text())\nassert actual == expected, f'Week view should show all seven days: {actual}'\nprint('All seven days appear in order')\n";
export const checkCommand = 'python3 -I check_week.py';
const environment = {
  PATH: '/usr/bin:/bin',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_TERMINAL_PROMPT: '0'
};
function git(dir: string, ...args: string[]) {
  return execFileSync(
    'git',
    ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-C', dir, ...args],
    { encoding: 'utf8', env: environment }
  ).trim();
}
export function seedWeek(repository: string, revision = false) {
  writeFileSync(join(repository, 'week.json'), '["Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]\n');
  writeFileSync(join(repository, 'check_week.py'), check);
  if (revision) {
    writeFileSync(join(repository,'weekend.json'),'["Sat"]\n');
    writeFileSync(join(repository,'check_weekend.py'),"import json\nfrom pathlib import Path\nassert json.loads(Path('weekend.json').read_text()) == ['Sat', 'Sun'], 'Weekend must contain Saturday and Sunday'\n");
    git(repository,'add','weekend.json','check_weekend.py');
  }
  git(repository, 'add', 'week.json', 'check_week.py');
  git(
    repository,
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@localhost',
    '-c',
    'commit.gpgSign=false',
    'commit',
    '-qm',
    'Week view omits the last day'
  );
  return git(repository, 'rev-parse', 'HEAD');
}

export interface IssueRelease {
  task: string;
  post: string;
  message: string;
  setup: string;
  revision: string;
  implementation: string;
  candidate: { message: string; file: UploadedFile; size: number };
  sessions: string[];
}

export async function verifyWeekPilot(
  db: Database,
  directory: string,
  pilot: PilotForum,
  proof: IssueRelease
) {
  const { task, revision } = proof;
  const jobs = db
    .query<
      { id: string; thread: string; turn: string; spec: string },
      [string]
    >("SELECT id,thread,turn,spec FROM board_workers WHERE task=? AND stage='ended' ORDER BY rowid")
    .all(task);
  assert.equal(jobs.length, 3);
  assert(jobs.every((job) => job.thread && job.turn));
  assert.equal(new Set(jobs.map((job) => job.thread)).size, 3);
  const [, implementer, reviewer] = jobs;
  const pair = db
    .query<
      { reviewer: string; hash: string; candidate: string },
      [string]
    >('SELECT reviewer,hash,candidate FROM board_worker_reviews WHERE implementer=?')
    .get(implementer!.id);
  assert(pair?.reviewer === reviewer!.id && pair.hash === proof.candidate.file.hash);
  const work = db
    .query<IssueWork, [string]>('SELECT * FROM board_factory_issue_work WHERE id=?')
    .get(proof.implementation);
  assert(
    work &&
      work.kind === 'bug' &&
      work.command === checkCommand &&
      work.task === task &&
      work.channel === proof.post
  );
  const checks = [];
  for (const job of [implementer!, reviewer!]) {
    const spec = JSON.parse(job.spec);
    assert.equal(spec.triage.work, work.id);
    assert.equal(spec.revision, revision);
    assert.equal(spec.readOnly, undefined);
    const state = db
      .query<
        { state: string },
        [string, string]
      >('SELECT json AS state FROM turn_cards WHERE threadId=? AND turnId=?')
      .get(job.thread, job.turn);
    assert(state);
    const turn: Turn = JSON.parse(state.state).turn;
    assert(turn.id === job.turn && turn.status === 'completed');
    checks.push(regressionReceipt(work, turn, spec.cwd));
  }
  const candidate = await pilot.candidate(
    proof.post,
    proof.candidate.message,
    proof.candidate.file,
    proof.candidate.size
  );
  assert.equal(createHash('sha256').update(candidate.bytes).digest('hex'), pair.hash);
  assert(JSON.stringify((await pilot.read(proof.post, proof.message)).components).includes(pair.hash));
  const scratch = mkdtempSync(join(tmpdir(), 'diswarm-week-'));
  try {
    const clone = join(scratch, 'clone');
    git(scratch, 'clone', '--quiet', '--no-local', '--no-checkout', join(directory, 'issue-source'), clone);
    git(clone, 'checkout', '--quiet', '--detach', revision);
    const run = () =>
      spawnSync('/usr/bin/python3', ['-I', 'check_week.py'], {
        cwd: clone,
        encoding: 'utf8',
        env: environment
      });
    assert.equal(readFileSync(join(clone, 'check_week.py'), 'utf8'), check);
    const red = run();
    assert(red.status === 1 && red.stderr.includes('Week view should show all seven days'));
    const file = join(scratch, 'candidate.patch');
    writeFileSync(file, candidate.bytes);
    git(clone, 'apply', '--index', file);
    assert.equal(git(clone, 'diff', '--cached', '--name-status'), 'M\tweek.json');
    assert(git(clone, 'ls-files', '--stage', 'week.json').startsWith('100644 '));
    assert.equal(readFileSync(join(clone, 'check_week.py'), 'utf8'), check);
    const green = run();
    assert(green.status === 0 && green.stdout.trim() === 'All seven days appear in order');
    return {
      checks,
      task,
      jobs: jobs.map(({ id, thread, turn }) => ({ id, thread, turn })),
      sha256: pair.hash,
      baselineExit: red.status,
      patchedExit: green.status,
      attachment: candidate.attachment
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
