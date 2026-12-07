import { expect, test } from 'bun:test';
import { regressionCommand, regressionReceipt } from '../src/issue-implementation.js';
import type { Turn } from '../src/types.js';

test('issue regression evidence requires the same approved check, checkout and ordered command executions', () => {
  const work = { kind: 'bug', command: 'bun test test/month.test.ts' } as const;
  const cwd = '/work/fixture';
  const red = {
    id: 'red',
    type: 'commandExecution',
    command: work.command,
    cwd,
    status: 'failed',
    exitCode: 1,
    startedAtMs: 100,
    completedAtMs: 110
  };
  const green = {
    ...red,
    id: 'green',
    command: "/bin/bash -lc '" + work.command + "'",
    status: 'completed',
    exitCode: 0,
    startedAtMs: 111,
    completedAtMs: 120
  };
  const run = (items: Turn['items']) =>
    regressionReceipt(work, { id: 'turn', status: 'completed', items }, cwd);
  expect(run([red, green])).toEqual({
    command: work.command,
    turn: 'turn',
    red: { item: 'red', exit: 1 },
    green: { item: 'green', exit: 0 }
  });
  for (const prefix of [
    { ...red, cwd: '/work/another' },
    { ...red, command: work.command + ' extra' },
    { ...red, type: 'agentMessage' },
    { ...red, completedAtMs: 112 },
    { ...red, id: green.id },
    { ...red, exitCode: 127 },
    { ...red, status: 'declined' }
  ])
    expect(() => run([prefix, green])).toThrow('failing run');
  expect(() => run([red, green, { ...red, id: 'again' }])).toThrow('successfully');
  expect(() => run([red, { ...green, command: work.command + ' || true' }])).toThrow('successfully');
  expect(() => regressionCommand('bun test; echo ok')).toThrow();
});
