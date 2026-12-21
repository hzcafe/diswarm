import {expect, test} from 'bun:test';
import {rehearsalEnvironment} from '../scripts/forum-acceptance.js';
import {forumGroups} from '../scripts/forum-checks.js';
import {tiers} from '../scripts/verify.js';

const directory = '/isolated fixture/auto-example';

test('acceptance checks the saved approval before running CI and the native rehearsals', () => {
  const [receipt, ...rest] = tiers.acceptance(directory);
  expect(receipt?.command).toEqual([
    'bun', 'scripts/live/forum-receipt.ts', directory,
  ]);
  expect(receipt).not.toHaveProperty('isolated');
  const full = tiers.full();
  expect(rest.slice(0, full.length).map(step => step.command.slice(2))).toEqual(
    full.map(step => step.command.slice(1))
  );
  expect(rest.slice(full.length)).toEqual(tiers.rehearsal());
  for (const step of rest) {
    expect(step).toHaveProperty('isolated', true);
    expect(step.command.slice(0, 2)).toEqual(['bun', '--no-env-file']);
  }
  for (const arg of [undefined, '', ' ', '--rehearsal']) {
    expect(() => tiers.acceptance(arg)).toThrow('saved auto-*');
  }
});

test('rehearsal exercises the cutover with real harnesses and no live forum commands', () => {
  const commands = tiers.rehearsal().map(step => step.command.slice(2));
  const simulated = [
    'bridge', 'routing', 'approvals', 'restart', 'handoff',
    'dependent-answers', 'check-on-report', 'limits', 'deadline',
  ];
  for (const mode of simulated) {
    for (const {command} of tiers.forum(mode)) {
      expect(commands).toContainEqual(command.slice(1));
    }
  }
  expect(commands).toContainEqual(['scripts/live/run.ts', 'pickup']);
  for (const mode of forumGroups().pilot) {
    for (const {command} of tiers.forum(mode)) {
      expect(commands).not.toContainEqual(command.slice(1));
    }
  }
});

test('simulated checks keep harness configuration and drop bot credentials and live target settings', () => {
  const harness = {PATH: '/path', HOME: '/home', CODEX_HOME: '/codex', CLAUDE_CONFIG_DIR: '/claude'};
  const env = {
    ...harness,
    DISWARM_CONFIG: 'real',
    DISWARM_PILOT_FORUM_ID: 'forum',
    DISWARM_PILOT_RESPONDER_ID: 'bot',
    DISWARM_AGENT_TOKEN_FILE: 'secret',
    DISCORDEX_DISCORD_TOKEN: 'secret',
    DISWARM_DISCORD_TOKEN: 'secret',
    DISCORD_TOKEN: 'secret',
  };
  expect(rehearsalEnvironment(env)).toEqual(harness);
  expect(env.DISWARM_AGENT_TOKEN_FILE).toBe('secret');
});

test('a missing archive or an extra argument stops verification before a paid or live step', () => {
  const script = Bun.fileURLToPath(new URL('../scripts/verify.ts', import.meta.url));
  for (const args of [
    ['acceptance'],
    ['acceptance', directory, 'extra'],
    ['rehearsal', 'cutover'],
  ]) {
    const result = Bun.spawnSync([process.execPath, '--no-env-file', script, ...args], {
      env: rehearsalEnvironment(process.env),
    });
    expect(result.exitCode).toBe(2);
    expect(result.stderr.toString()).toContain('verify acceptance DIR');
    expect(result.stdout.toString()).toBe('');
  }
});
