// The one way to verify a change, locally and in CI.
//
//   bun run verify              before calling a change done: types, rule checks, affected tests, repeat changed tests
//   bun run verify full         what CI's check job runs: types, every test, the build
//   bun run verify flake        repeat the changed test files to catch timing-dependent tests
//   bun run verify package [T]  build the release for target T (default: this machine) and smoke-test it
//   bun run verify live [NAME]  drive the real Claude SDK or Codex daemon with Discord faked (needs their logins)
import { existsSync } from 'node:fs';

/** Checks that state the project's rules. A failure here names a broken rule, so they run first. */
export const ruleChecks = ['test/prose.test.ts', 'test/invariants.test.ts', 'test/docs.test.ts', 'test/harness-parity.test.ts', 'test/lint.test.ts'];
const timeout = '--timeout=20000';

type Step = { name: string; command: string[] } | { name: string; skip: string };
export const tiers = {
  quick: () => [types(), rules(), affected(), repeated(3)],
  full: () => [types(), { name: 'every test', command: ['bun', 'test', timeout] }, { name: 'build', command: ['bun', 'run', 'build'] }],
  flake: () => [repeated(3)],
  package: (target?: string) => [
    { name: 'release build', command: ['bun', 'scripts/build-release.ts', ...(target ? [target] : [])] },
    { name: 'release smoke test', command: ['bun', 'scripts/smoke-release.ts'] },
  ],
  live: (name?: string) => [{ name: 'live checks', command: ['bun', 'scripts/live/run.ts', ...(name ? [name] : [])] }],
} satisfies Record<string, (argument?: string) => Step[]>;

const types = (): Step => ({ name: 'types', command: ['bun', 'run', 'check'] });
const rules = (): Step => ({ name: 'rule checks', command: ['bun', 'test', ...ruleChecks, timeout] });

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
  if (!(tier in tiers)) {
    console.error(`Unknown tier "${tier}". Use one of: ${Object.keys(tiers).join(', ')}.`);
    process.exit(2);
  }
  for (const step of tiers[tier as keyof typeof tiers](argument)) {
    if ('skip' in step) { console.log(`– ${step.name}: skipped, ${step.skip}`); continue; }
    const started = Date.now();
    console.log(`▶ ${step.name}: ${step.command.join(' ')}`);
    const { exitCode } = Bun.spawnSync(step.command, { stdout: 'inherit', stderr: 'inherit' });
    const seconds = ((Date.now() - started) / 1000).toFixed(0);
    if (exitCode !== 0) {
      console.error(`✗ ${step.name} failed after ${seconds}s. Rerun it alone with: ${step.command.join(' ')}`);
      process.exit(exitCode ?? 1);
    }
    console.log(`✓ ${step.name} (${seconds}s)`);
  }
}
