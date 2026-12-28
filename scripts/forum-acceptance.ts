import {forumChecks, forumGroups} from './forum-checks.js';

type Check = {name: string; command: string[]};

const scenarios = [
  'bridge',
  'routing',
  'approvals',
  'restart',
  'handoff',
  'dependent-answers',
  'check-on-report',
  'limits',
  'deadline',
];

export function rehearsalEnvironment(env: NodeJS.ProcessEnv) {
  return Object.fromEntries(
    Object.entries(env).filter(
      ([key]) => !/^(?:DISWARM|DISCORDEX|DISCORD)_/i.test(key)
    )
  );
}

function isolated({name, command}: Check) {
  const [runtime, ...args] = command;
  if (runtime !== 'bun') throw new Error('Expected a Bun check.');
  return {name, command: [runtime, '--no-env-file', ...args], isolated: true};
}

export function rehearsal() {
  const {simulated} = forumGroups();
  const checks = scenarios.flatMap(mode => {
    if (!simulated.includes(mode)) {
      throw new Error('Expected simulated Discord for ' + mode);
    }
    return forumChecks(mode);
  });
  return [
    {name: 'topic pickup and restart', command: ['bun', 'scripts/live/run.ts', 'pickup']},
    ...checks,
  ].map(check => isolated({...check, name: 'Simulated Discord · ' + check.name}));
}

export function acceptance(full: Check[], directory?: string) {
  if (!directory?.trim() || directory.startsWith('-')) {
    throw new Error('Supply the saved auto-* directory from the approval fixture, or use bun run verify rehearsal for simulated Discord.');
  }
  return [
    {
      name: 'Read-only Discord pilot · scripted approval, independent review, patch and isolation',
      command: ['bun', 'scripts/live/forum-receipt.ts', directory],
    },
    ...full.map(isolated),
    ...rehearsal(),
  ];
}
