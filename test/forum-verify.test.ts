import { expect, test } from 'bun:test';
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
