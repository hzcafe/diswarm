type Check = { name: string; command: string[] };

function step(name: string, script: string, ...args: string[]): Check {
  return { name, command: ['bun', script, ...args] };
}

const driver = 'scripts/live/forum.ts';
function pilotStep(mode: string, name = 'live forum conversation') {
  return [step(name, driver, mode)];
}

const checks: Record<string, Check[]> = {
  work: [step('native implementation and independent review', 'scripts/live/forum-work.ts')],
  handoff: [step('two-bot handoff rehearsal', 'scripts/live/forum-handoff.ts')],
  rounds: [step('concurrent author and reviewer', 'scripts/live/forum-rounds.ts')],
  contention: [step('concurrent pickup and recovery', 'scripts/stress-forum.ts')],
  results: [step('forum prerequisite results with real harnesses', 'scripts/live/forum-results.ts')],
  holds: [step('owner hold and reassignment through the Inbox', 'scripts/live/forum-decision.ts', '--reassign')],
  delegation: [step('answer delegated plan questions', 'scripts/live/forum-decision.ts', '--delegate')],
  decision: [step('reviewer choices through the personal Inbox', 'scripts/live/forum-decision.ts')],
  review: [step('native forum review', 'scripts/live/forum-review.ts')],
  images: [step('native forum images', 'scripts/live/forum-images.ts')],
  stop: [step('native forum chat stop and recovery', 'scripts/live/forum-stop.ts')],
  listener: [step('native forum listener', 'scripts/live/forum-listener.ts')],
  restart: [step('native forum conversations across CLI restarts', 'scripts/live/forum-restart.ts')],
  'native-questions': [step('native worker question through the phone Inbox', 'scripts/live/forum-native-questions.ts')],
  picker: [step('session questions with real harnesses', 'scripts/live/forum-picker.ts')],
  approvals: [step('forum approval buttons with real harnesses', 'scripts/live/forum-approvals.ts')],
  routing: [step('shared forum routing with real harnesses', 'scripts/live/forum-routing.ts')],
  directed: [step('addressed chat across worker restarts', 'scripts/live/forum-directed.ts')],
  mixed: [step('mixed forum plan with real agents and simulated Discord', 'scripts/live/forum-mixed.ts')],
  assembly: [step('rebuild the combined plan commit on a second clone', 'scripts/live/forum-planning.ts', '--scoped', '--mobile', '--decisions', '--assembly')],
  publishing: [step('publish a plan from Discord and recover the release', 'scripts/live/forum-planning.ts', '--scoped', '--mobile')],
  pin: [step('recover approved dependencies in fresh project clones', 'scripts/live/forum-pin.ts')],
  reopen: [step('recover a joined worker and reviewer after a phone retry', 'scripts/live/forum-reopen.ts')],
  pause: [step('pause new claims during independent review', 'scripts/live/forum-join.ts', '--pause')],
  idle: [step('wake waiting workers by Discord assignment', 'scripts/live/forum-idle.ts')],
  'follow-up-chat': [step('recover a follow-up listener in a fresh clone', 'scripts/live/forum-serve-listen.ts')],
  discussion: [step('author and reviewer replies from Discord evidence', 'scripts/live/forum-results-chat.ts')],
  replacement: [
    step('reviewer replacement after submission', 'scripts/live/forum-join.ts', '--replacement'),
    step('active reviewer replacement and stale verdicts', 'scripts/live/forum-replacement.ts')
  ],
  team: [step('named workers, independent reviewers and dependent handoff', 'scripts/live/forum-join.ts', '--team')],
  management: [step('replace an active author and independently review the new patch', 'scripts/live/forum-join.ts', '--management')],
  'follow-ups': [step('add a task during independent review', 'scripts/live/forum-join.ts', '--follow-ups')],
  'dependent-answers': [step('carry an Inbox answer into a reviewed dependent patch', 'scripts/live/forum-dependent-answers.ts')],
  'plan-answers': [step('recover a plan answer on another worker', 'scripts/live/forum-plan-answers.ts')],
  join: [step('join one plan from separate worker CLI processes', 'scripts/live/forum-join.ts')],
  usage: [step('worker and independent review usage on a confirmed proposal', 'scripts/live/forum-guidance.ts', '--usage')],
  deadline: [step('interrupt a plan author and reviewer at the time limit', 'scripts/live/forum-stopping.ts', '--deadline')],
  guidance: [step('operator guidance through pickup and independent review', 'scripts/live/forum-guidance.ts')],
  'check-on-report': [step('a reviewer checks the combined result on publication', 'scripts/live/forum-machines.ts', '--check')],
  machines: [step('independent CLI processes with real agents and simulated Discord', 'scripts/live/forum-machines.ts')],
  'read-recovery': [step('continuous forum roles recover from Discord read outages', 'scripts/live/forum-service.ts', '--outage')],
  limits: [
    step('timed task with public author and reviewer token counts', 'scripts/live/forum-lead.ts', '--timed'),
    step('timed task with reversed harnesses', 'scripts/live/forum-lead.ts', '--timed', '--reverse')
  ],
  operator: [
    step('phone controls for a delegated bot task after worker and bridge interruptions', 'scripts/live/forum-lead.ts', '--operator'),
    step('operator handoff with reversed harnesses', 'scripts/live/forum-lead.ts', '--operator', '--reverse')
  ],
  lead: [
    step('delegated bot task through the member Inbox, review and follow-up', 'scripts/live/forum-lead.ts'),
    step('delegated task with reversed harnesses', 'scripts/live/forum-lead.ts', '--reverse')
  ],
  pool: [
    step('forty workers share a tagged backlog', 'scripts/stress-pool.ts'),
    step('two tagged workers race for open work and recover the accepted claim', 'scripts/live/forum-pool.ts'),
    step('open work with the author and reviewer reversed', 'scripts/live/forum-pool.ts', '--reverse')
  ],
  'tagged-adoption': [
    step('tagged chat through adoption, recovery and result replies', 'scripts/live/forum-direct-service.ts', '--tagged'),
    step('tagged adoption with reversed harnesses', 'scripts/live/forum-direct-service.ts', '--tagged', '--reverse')
  ],
  'direct-replacement': [
    step('standalone reviewer replacement', 'scripts/live/forum-direct-service.ts', '--replacement'),
    step('standalone reviewer replacement with reversed harnesses', 'scripts/live/forum-direct-service.ts', '--replacement', '--reverse')
  ],
  'direct-replies': [
    step('standalone follow-ups on a verified result', 'scripts/live/forum-direct-service.ts', '--replies'),
    step('standalone follow-ups with reversed harnesses', 'scripts/live/forum-direct-service.ts', '--replies', '--reverse')
  ],
  'direct-service': [
    step('direct assignment across worker restarts', 'scripts/live/forum-direct-service.ts'),
    step('direct assignment with reversed harnesses', 'scripts/live/forum-direct-service.ts', '--reverse')
  ],
  service: [step('autonomous forum roles with real harnesses and simulated Discord', 'scripts/live/forum-service.ts')],
  drafting: [step('draft and release a phone goal through native planners', 'scripts/live/forum-drafting.ts')],
  'stop-panel': [step('interrupt a plan through the phone panel', 'scripts/live/forum-stopping.ts', '--phone')],
  withdrawal: [step('interrupt active work on proposal access loss', 'scripts/live/forum-withdrawal.ts')],
  stopping: [step('interrupt a plan author and reviewer', 'scripts/live/forum-stopping.ts')],
  decisions: [step('review a released plan through restarts', 'scripts/live/forum-planning.ts', '--scoped', '--decisions')],
  format: [step('retry malformed author and reviewer replies', 'scripts/live/forum-planning.ts', '--scoped', '--malformed')],
  scoped: [step('pick up and review by plan post', 'scripts/live/forum-planning.ts', '--scoped')],
  planning: [step('recover a plan and review dependent tasks', 'scripts/live/forum-planning.ts')],
  creation: [step('recover task creation and review across restarts', 'scripts/live/forum-creation.ts')],
  adoption: [step('chat starter to reviewed patch', 'scripts/live/forum-brief.ts', '--adopt')],
  project: [step('project pickup across author and reviewer restarts', 'scripts/live/forum-brief.ts', '--project')],
  'note-history': [step('shared Markdown recovery across worker restarts', 'scripts/live/forum-brief.ts', '--notes')],
  brief: [step('task attachments across author and reviewer restarts', 'scripts/live/forum-brief.ts')],
  'writing-rehearsal': [step('text task chain with real harnesses and simulated Discord', 'scripts/live/forum-text.ts')],
  long: [step('long answers across CLI restarts', 'scripts/live/forum-long.ts')],
  bridge: [step('linked forum conversations with real harnesses', 'scripts/live/forum-bridge.ts')],

  codex: pilotStep('codex'),
  claude: pilotStep('claude'),
  transfer: pilotStep('transfer'),
  writing: pilotStep('writing'),
  choices: pilotStep('choices'),
  'holds-pilot': pilotStep('pause', 'live task holds in swarm-pilot'),
  adopt: pilotStep('adopt'),
  create: pilotStep('create'),
  plan: pilotStep('plan'),
  'stop-plan': pilotStep('stop-plan'),
  notes: pilotStep('notes'),
  'result-link': pilotStep('result-link'),
  replan: pilotStep('replan'),
  cutover: pilotStep('cutover'),
  'cutover-codex': pilotStep('cutover-codex'),
  'cutover-claude': pilotStep('cutover-claude'),
  'handoff-codex': pilotStep('handoff-codex'),
  'handoff-claude': pilotStep('handoff-claude')
};

export const pilotCommands = new Set(Object.values(checks).flatMap(steps =>
  steps.flatMap(({ command }) => command[1] === driver ? command.slice(2) : [])));

export function forumChecks(mode: string) {
  if (mode === 'list') return [step('forum modes', 'scripts/forum-checks.ts')];
  const steps = Object.hasOwn(checks, mode) && checks[mode];
  if (!steps) throw new Error('Unknown forum check "' + mode + '". Run bun run verify forum list.');
  return steps;
}

export function forumGroups() {
  const names = Object.keys(checks).toSorted();
  const live = (name: string) => checks[name]?.some(({ command }) => command[1] === driver);
  return { simulated: names.filter(name => !live(name)), pilot: names.filter(live) };
}

export function forumList() {
  const { simulated, pilot } = forumGroups();
  return [
    'Simulated Discord · some checks use real agents',
    simulated.join(', '),
    'Live swarm-pilot · DISWARM_PILOT_FORUM_ID',
    pilot.join(', ')
  ].join('\n');
}

if (import.meta.main) console.log(forumList());
