import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import acceptance from '../docs/board-acceptance.json';
import { forumGroups, forumList, pilotCommands } from '../scripts/forum-checks.js';
import { tiers } from '../scripts/verify.js';

test('the documented task hold pilot stays separate from the plan pause rehearsal',async()=>{
  const evidence = await Bun.file(new URL('../docs/forum-evidence.json',import.meta.url)).json();
  const pilot = /bun run verify forum ([\w-]+)/.exec(evidence.taskHolds.pilot)?.[1];
  expect(pilot).toBe('holds-pilot');
  expect(tiers.forum(pilot)[0]?.command).toEqual(['bun','scripts/live/forum.ts','pause']);
  expect(evidence.pickupPause['bun run verify forum pause']).toBeDefined();
  expect(tiers.forum('pause')[0]?.command).toEqual(['bun','scripts/live/forum-join.ts','--pause']);
  expect(tiers.forum('holds')[0]?.command).toEqual(['bun','scripts/live/forum-decision.ts','--reassign']);
});

test('forum rehearsal names select their own local scripts',()=>{
  expect(tiers.forum('picker')[0]?.command).toEqual(['bun','scripts/live/forum-picker.ts']);
  expect(tiers.forum('native-questions')[0]?.command).toEqual(['bun','scripts/live/forum-native-questions.ts']);
  expect(tiers.forum('work')[0]?.command).toEqual(['bun','scripts/live/forum-work.ts']);
  expect(tiers.forum('scoped')[0]?.command).toEqual(['bun','scripts/live/forum-planning.ts','--scoped']);
  expect(tiers.forum('withdrawal')[0]?.command).toEqual(['bun','scripts/live/forum-withdrawal.ts']);
  expect(tiers.forum('join')[0]?.command).toEqual(['bun','scripts/live/forum-join.ts']);
  expect(tiers.forum('plan-answers')[0]?.command).toEqual(['bun','scripts/live/forum-plan-answers.ts']);
  expect(tiers.forum('dependent-answers')[0]?.command).toEqual(['bun','scripts/live/forum-dependent-answers.ts']);
  expect(tiers.forum('team')[0]?.command).toEqual(['bun','scripts/live/forum-join.ts','--team']);
  expect(tiers.forum('read-recovery')[0]?.command).toEqual(['bun','scripts/live/forum-service.ts','--outage']);
  expect(tiers.forum('service')[0]?.command).toEqual(['bun','scripts/live/forum-service.ts']);
  expect(tiers.forum()[0]?.command).toContain('test/forum-check-report.test.ts');
  expect(tiers.forum('check-on-report')[0]?.command).toEqual(['bun','scripts/live/forum-machines.ts','--check']);
  expect(tiers.forum()[0]?.command).toContain('test/forum-serve-listen.test.ts');
  expect(tiers.forum('follow-up-chat')[0]?.command).toEqual(['bun','scripts/live/forum-serve-listen.ts']);
  expect(tiers.forum()[0]?.command).toContain('test/forum-direct-service.test.ts');
  expect(tiers.forum()[0]?.command).toContain('test/forum-limits.test.ts');
  expect(tiers.forum('limits').map(t=>t.command)).toEqual([
    ['bun','scripts/live/forum-lead.ts','--timed'],['bun','scripts/live/forum-lead.ts','--timed','--reverse']
  ]);
  expect(tiers.forum()[0]?.command).toContain('test/forum-operator.test.ts');
  expect(tiers.forum('operator').map(t=>t.command)).toEqual([
    ['bun','scripts/live/forum-lead.ts','--operator'],['bun','scripts/live/forum-lead.ts','--operator','--reverse']
  ]);
  expect(tiers.forum()[0]?.command).toContain('test/forum-lead.test.ts');
  expect(tiers.forum('lead').map(t=>t.command)).toEqual([
    ['bun','scripts/live/forum-lead.ts'],['bun','scripts/live/forum-lead.ts','--reverse']
  ]);
  expect(tiers.forum()[0]?.command).toContain('test/forum-pool.test.ts');
  expect(tiers.forum('pool').map(t=>t.command)).toEqual([
    ['bun','scripts/stress-pool.ts'],
    ['bun','scripts/live/forum-pool.ts'],['bun','scripts/live/forum-pool.ts','--reverse']
  ]);
  expect(tiers.forum()[0]?.command).toContain('test/forum-tagged-adoption.test.ts');
  expect(tiers.forum('tagged-adoption').map(t=>t.command)).toEqual([
    ['bun','scripts/live/forum-direct-service.ts','--tagged'],['bun','scripts/live/forum-direct-service.ts','--tagged','--reverse']
  ]);
  expect(tiers.forum()[0]?.command).toContain('test/forum-direct-reviewer.test.ts');
  expect(tiers.forum('direct-replacement').map(t=>t.command)).toEqual([
    ['bun','scripts/live/forum-direct-service.ts','--replacement'],['bun','scripts/live/forum-direct-service.ts','--replacement','--reverse']
  ]);
  expect(tiers.forum()[0]?.command).toContain('test/forum-direct-replies.test.ts');
  expect(tiers.forum('direct-replies').map(t=>t.command)).toEqual([
    ['bun','scripts/live/forum-direct-service.ts','--replies'],['bun','scripts/live/forum-direct-service.ts','--replies','--reverse']
  ]);
  expect(tiers.forum('direct-service').map(t=>t.command)).toEqual([
    ['bun','scripts/live/forum-direct-service.ts'],['bun','scripts/live/forum-direct-service.ts','--reverse']
  ]);
  expect(tiers.forum('machines')[0]?.command).toEqual(['bun','scripts/live/forum-machines.ts']);
  expect(tiers.forum('pin')[0]?.command).toEqual(['bun','scripts/live/forum-pin.ts']);
});

test('each forum mode lists the right destination and a runnable, distinct command sequence', () => {
  const { simulated, pilot } = forumGroups();
  const names = [...simulated, ...pilot];
  const list = forumList().split('\n');
  expect(list[1]?.split(', ')).toEqual(simulated);
  expect(list[3]?.split(', ')).toEqual(pilot);
  expect(pilot).toContain('holds-pilot');
  expect(simulated).toContain('pause');
  const routes = names.map(name => {
    const commands = tiers.forum(name).map(step => step.command);
    expect(commands.length).toBeGreaterThan(0);
    for (const [runner, script, argument] of commands) {
      expect(runner).toBe('bun');
      expect(script && existsSync(new URL('../' + script, import.meta.url))).toBe(true);
      expect(script === 'scripts/live/forum.ts').toBe(pilot.includes(name));
      if (pilot.includes(name)) expect(argument && pilotCommands.has(argument)).toBe(true);
    }
    return JSON.stringify(commands);
  });
  expect(new Set(routes).size).toBe(names.length);
  for (const name of ['unknown-mode', 'constructor', '__proto__']) expect(() => tiers.forum(name)).toThrow('verify forum list');
});

test('the recorded forum checks and the acceptance index point to available commands and test files', async () => {
  const modes = new Set<string>();
  const evidence = await Bun.file(new URL('../docs/forum-evidence.json', import.meta.url)).text();
  JSON.parse(evidence, (key, value: unknown) => {
    const prefix = 'bun run verify forum ';
    if (key.startsWith(prefix)) modes.add(key.slice(prefix.length));
    return value;
  });
  expect(modes.has('pause')).toBe(true);
  for (const mode of modes) expect(tiers.forum(mode).length).toBeGreaterThan(0);
  const offline = new Set(tiers.forum()[0]?.command);
  for (const area of acceptance.areas) {
    expect([area.area, area.tests.length === 0]).toEqual([area.area, !!area.excluded]);
    expect(new Set(area.tests).size).toBe(area.tests.length);
    for (const name of area.tests) {
      const path = 'test/' + name + '.test.ts';
      expect([name, existsSync(new URL('../' + path, import.meta.url))]).toEqual([name, true]);
      if (name.startsWith('forum-')) expect(offline.has(path)).toBe(true);
    }
  }
});

function rows(...ranges: Array<[number, number]>) {
  return ranges.flatMap(([from, to]) => Array.from({ length: to - from + 1 }, (_, offset) => from + offset));
}

test('the acceptance index assigns every pinned feature row to one area', () => {
  // Shallow CI checkouts lack the historical Markdown tables.
  expect(acceptance.source.commit).toBe('20537f9c8fcde027b407ad129aaa1074292910c6');
  expect(acceptance.areas.flatMap(area => area.board).toSorted((a, b) => a-b)).toEqual(
    rows([25,34],[44,49],[57,65],[73,78],[86,94],[102,104],[114,120],[126,130]));
  expect(acceptance.areas.flatMap(area => area.msgboard).toSorted((a, b) => a-b)).toEqual(
    rows([11,16],[30,35],[43,49],[57,66],[74,78],[86,90],[98,104],[114,118],[131,141],[147,153]));
});
