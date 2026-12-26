// The one way to verify a change, locally and in CI.
//
//   bun run verify              before calling a change done: types, rule checks, affected tests, repeat changed tests
//   bun run verify full         what CI's check job runs: types, every test, the build
//   bun run verify flake        repeat the changed test files to catch timing-dependent tests
//   bun run verify lint         lint with no findings allowed, as CI's lint job does
//   bun run verify package [T]  build the release for target T (default: this machine) and smoke-test it
//   bun run verify live [NAME]  drive the real Claude SDK or Codex daemon with Discord faked (needs their logins)
//   bun run verify forum        offline checks for session posts, conversations and the task board
//   bun run verify forum MODE   run one rehearsal or live pilot
//   bun run verify forum list   show every mode and which ones contact swarm-pilot
//   bun run verify rehearsal    exercise both harnesses with simulated Discord
//   bun run verify acceptance DIR  recheck a saved pilot, run full verification and rehearse
//   bun run verify performance  paired scans, replies and delivery lookups on local fixtures
//   DISWARM_PILOT_FORUM_ID=... bun run verify forum codex|claude    relay in swarm-pilot
//   DISWARM_PILOT_FORUM_ID=... DISWARM_PILOT_RESPONDER_ID=... bun run verify forum cutover
import { existsSync, readdirSync } from 'node:fs';
import { acceptance, rehearsal, rehearsalEnvironment } from './forum-acceptance.js';
import { forumChecks } from './forum-checks.js';

/** Checks that state the project's rules. A failure here names a broken rule, so they run first. */
export const ruleChecks = ['test/prose.test.ts', 'test/invariants.test.ts', 'test/docs.test.ts', 'test/harness-parity.test.ts', 'test/lint.test.ts'];
const timeout = '--timeout=20000';

type Step = { name: string; command: string[] } | { name: string; skip: string };
const types = () => ({ name: 'types', command: ['bun', 'run', 'check'] });
const rules = (): Step => ({ name: 'rule checks', command: ['bun', 'test', ...ruleChecks, timeout] });
const full = () => [types(), { name: 'every test', command: ['bun', 'test', timeout] }, { name: 'build', command: ['bun', 'run', 'build'] }];

export const tiers = {
  quick: () => [types(), rules(), affected(), repeated(3)],
  full,
  flake: () => [repeated(3)],
  lint: () => [{ name: 'lint', command: ['bun', 'scripts/lint.ts'] }, { name: 'lint rule checks', command: ['bun', 'test', 'test/lint.test.ts', timeout] }],
  rehearsal,
  acceptance: (directory?: string) => acceptance(full(), directory),
  performance: () => [
    { name: 'Board CLI startup', command: ['bun', 'scripts/bench-cli.ts', '--preload-board'] },
    { name: 'forum scan', command: ['bun', 'scripts/bench-forum.ts'] },
    { name: 'idle worker and publisher scans', command: ['bun','scripts/bench-service.ts'] },
    { name: 'queue and single-post pickup', command: ['bun', 'scripts/bench-pickup.ts'] },
    { name: 'personal Inbox', command: ['bun', 'scripts/bench-inbox.ts'] },
    { name: 'task prerequisites', command: ['bun', 'scripts/bench-prerequisites.ts'] },
    { name: 'reviewed patch chains', command: ['bun', 'scripts/bench-checkout.ts'] },
    { name: 'worker file reads and staging', command: ['bun', 'scripts/bench-work.ts'] },
    { name: 'first automatic reply', command: ['bun', 'scripts/bench-listener.ts'] },
    { name: 'attachment reuse across follow-ups', command: ['bun', 'scripts/bench-followup.ts'] },
    { name: 'ordinary posts', command: ['bun', 'scripts/bench-reply.ts', '5', 'post'] },
    { name: 'replies to a specific message', command: ['bun', 'scripts/bench-reply.ts', '5', 'answer'] },
    { name: 'delivery lookups', command: ['bun', 'scripts/bench-store.ts'] },
  ],
  package: (target?: string) => [
    { name: 'release build', command: ['bun', 'scripts/build-release.ts', ...(target ? [target] : [])] },
    { name: 'release smoke test', command: ['bun', 'scripts/smoke-release.ts'] },
  ],
  forum: (mode?: string) => mode ? forumChecks(mode) : offlineForum(),
  live: (name?: string) => [{ name: 'live checks', command: ['bun', 'scripts/live/run.ts', ...(name ? [name] : [])] }],
} satisfies Record<string, (argument?: string) => Step[]>;

function offlineForum() {
  const tests = readdirSync(new URL('../test/', import.meta.url))
    .filter(name => name.startsWith('forum-') && name.endsWith('.test.ts')).toSorted().map(name => 'test/' + name);
  return [{ name: 'forum conversations', command: ['bun', 'test', ...tests,
    'test/session-permissions.test.ts', 'test/inbound-discord.test.ts', timeout] }];
}

function git(...args: string[]): string {
  const result = Bun.spawnSync(['git', ...args]);
  return result.exitCode === 0 ? result.stdout.toString().trim() : '';
}
/** What the change is measured against: the pull request's base in CI, else where this branch left master. */
function base(): string {
  const named = process.env.VERIFY_BASE || 'origin/master';
  return git('merge-base', 'HEAD', named) || named;
}
function affected(): Step {
  return { name: 'tests affected by the change', command: ['bun', 'test', '--changed=' + base(), timeout] };
}
/** A test that passes once can still depend on the clock or on timing. Changed test files run several times over. */
function repeated(times: number): Step {
  const changed = [...git('diff', '--name-only', '--diff-filter=d', base(), '--', 'test').split('\n'),
    ...git('ls-files', '--others', '--exclude-standard', '--', 'test').split('\n')]
    .filter(file => file.endsWith('.test.ts') && existsSync(file));
  const files = [...new Set(changed)];
  return files.length ? { name: `changed tests, ${times} times each`, command: ['bun', 'test', ...files, '--rerun-each=' + times, timeout] }
    : { name: 'changed tests, repeated', skip: 'no test file changed' };
}

if (import.meta.main) {
  const [tier = 'quick', argument] = process.argv.slice(2);
  if (!Object.hasOwn(tiers, tier)) {
    console.error(`Unknown tier "${tier}". Use one of: ${Object.keys(tiers).join(', ')}.`);
    process.exit(2);
  }
  if ((tier === 'acceptance' && process.argv.length !== 4) || (tier === 'rehearsal' && argument !== undefined)) {
    console.error('Use bun run verify acceptance DIR or bun run verify rehearsal.');
    process.exit(2);
  }
  const steps = tiers[tier as keyof typeof tiers](argument);
  for (const step of steps) {
    if ('skip' in step) { console.log(`– ${step.name}: skipped, ${step.skip}`); continue; }
    const started = Date.now();
    console.log(`▶ ${step.name}: ${step.command.join(' ')}`);
    const env = 'isolated' in step && step.isolated ? rehearsalEnvironment(process.env) : process.env;
    const { exitCode } = Bun.spawnSync(step.command, { env, stdout: 'inherit', stderr: 'inherit' });
    const seconds = ((Date.now() - started) / 1000).toFixed(0);
    if (exitCode !== 0) {
      console.error(`✗ ${step.name} failed after ${seconds}s. Rerun it alone with: ${step.command.join(' ')}`);
      process.exit(exitCode || 1);
    }
    console.log(`✓ ${step.name} (${seconds}s)`);
  }
  if (tier === 'acceptance' || tier === 'rehearsal') {
    console.log(JSON.stringify({
      tier, passed: steps.map(step => step.name),
      discord: tier === 'acceptance' ? 'saved pilot read-back and simulated Discord' : 'simulated Discord',
      approval: 'scripted', liveTwoBotCutover: 'untested',
    }));
  }
}
