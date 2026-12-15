// The one way to verify a change, locally and in CI.
//
//   bun run verify              before calling a change done: types, rule checks, affected tests, repeat changed tests
//   bun run verify full         what CI's check job runs: types, every test, the build
//   bun run verify flake        repeat the changed test files to catch timing-dependent tests
//   bun run verify package [T]  build the release for target T (default: this machine) and smoke-test it
//   bun run verify live [NAME]  drive the real Claude SDK or Codex daemon with Discord faked (needs their logins)
//   bun run verify forum        offline checks for session posts, conversations and the task board
//   bun run verify forum MODE   rehearsals with simulated Discord, including real agents where applicable
//     Chat       bridge, routing, directed, images, listener, long, restart, stop, approvals, picker, native-questions
//     Tasks      direct-service, direct-replies, direct-replacement, work, review, rounds, handoff, contention, results, project, brief, creation, adoption,
//                note-history, writing-rehearsal, holds, delegation, decision, discussion, follow-up-chat
//     Plans      planning, scoped, assembly, publishing, drafting, mixed, service, read-recovery, machines, check-on-report, decisions, format,
//                guidance, usage, join, plan-answers, dependent-answers, team, pin, reopen, idle, replacement, management, follow-ups,
//                pause (plan pickup), deadline, stopping, stop-panel, withdrawal
//   Live swarm-pilot modes with DISWARM_PILOT_FORUM_ID
//     codex, claude, transfer, writing, choices, holds-pilot (task holds), adopt, create, plan,
//     stop-plan, notes, result-link, replan, cutover, cutover-codex, cutover-claude,
//     handoff-codex, handoff-claude
//   bun run verify performance  paired scans, replies and delivery lookups on local fixtures
//   DISWARM_PILOT_FORUM_ID=... bun run verify forum codex|claude    relay in swarm-pilot
//   DISWARM_PILOT_FORUM_ID=... DISWARM_PILOT_RESPONDER_ID=... bun run verify forum cutover
import { existsSync } from 'node:fs';

/** Checks that state the project's rules. A failure here names a broken rule, so they run first. */
export const ruleChecks = ['test/prose.test.ts', 'test/invariants.test.ts', 'test/docs.test.ts', 'test/harness-parity.test.ts', 'test/lint.test.ts'];
const timeout = '--timeout=20000';

type Step = { name: string; command: string[] } | { name: string; skip: string };
export const tiers = {
  quick: () => [types(), rules(), affected(), repeated(3)],
  full: () => [types(), { name: 'every test', command: ['bun', 'test', timeout] }, { name: 'build', command: ['bun', 'run', 'build'] }],
  flake: () => [repeated(3)],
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
  forum: (mode?: string) => mode === 'work'
    ? [{ name: 'native implementation and independent review', command: ['bun', 'scripts/live/forum-work.ts'] }]
    : mode === 'handoff'
    ? [{ name: 'two-bot handoff rehearsal', command: ['bun', 'scripts/live/forum-handoff.ts'] }]
    : mode === 'rounds'
    ? [{ name: 'concurrent author and reviewer', command: ['bun', 'scripts/live/forum-rounds.ts'] }]
    : mode === 'contention'
    ? [{ name: 'concurrent pickup and recovery', command: ['bun', 'scripts/stress-forum.ts'] }]
    : mode === 'results'
    ? [{ name: 'forum prerequisite results with real harnesses', command: ['bun', 'scripts/live/forum-results.ts'] }]
    : mode === 'holds-pilot'
    ? [{ name: 'live task holds in swarm-pilot', command: ['bun', 'scripts/live/forum.ts', 'pause'] }]
    : mode === 'holds'
    ? [{ name: 'owner hold and reassignment through the Inbox', command: ['bun', 'scripts/live/forum-decision.ts', '--reassign'] }]
    : mode === 'delegation'
    ? [{ name: 'answer delegated plan questions', command: ['bun', 'scripts/live/forum-decision.ts', '--delegate'] }]
    : mode === 'decision'
    ? [{ name: 'reviewer choices through the personal Inbox', command: ['bun', 'scripts/live/forum-decision.ts'] }]
    : mode === 'review'
    ? [{ name: 'native forum review', command: ['bun', 'scripts/live/forum-review.ts'] }]
    : mode === 'images'
    ? [{ name: 'native forum images', command: ['bun', 'scripts/live/forum-images.ts'] }]
    : mode === 'stop'
    ? [{ name: 'native forum chat stop and recovery', command: ['bun', 'scripts/live/forum-stop.ts'] }]
    : mode === 'listener'
    ? [{ name: 'native forum listener', command: ['bun', 'scripts/live/forum-listener.ts'] }]
    : mode === 'restart'
    ? [{ name: 'native forum conversations across CLI restarts', command: ['bun', 'scripts/live/forum-restart.ts'] }]
    : mode === 'native-questions'
    ? [{ name: 'native worker question through the phone Inbox', command: ['bun','scripts/live/forum-native-questions.ts'] }]
    : mode === 'picker'
    ? [{ name: 'session questions with real harnesses', command: ['bun','scripts/live/forum-picker.ts'] }]
    : mode === 'approvals'
    ? [{ name: 'forum approval buttons with real harnesses', command: ['bun', 'scripts/live/forum-approvals.ts'] }]
    : mode === 'routing'
    ? [{ name: 'shared forum routing with real harnesses', command: ['bun', 'scripts/live/forum-routing.ts'] }]
    : mode === 'directed'
    ? [{ name: 'addressed chat across worker restarts', command: ['bun', 'scripts/live/forum-directed.ts'] }]
    : mode === 'mixed'
    ? [{ name: 'mixed forum plan with real agents and simulated Discord', command: ['bun','scripts/live/forum-mixed.ts'] }]
    : mode === 'assembly'
    ? [{ name: 'rebuild the combined plan commit on a second clone', command: ['bun','scripts/live/forum-planning.ts','--scoped','--mobile','--decisions','--assembly'] }]
    : mode === 'publishing'
    ? [{ name: 'publish a plan from Discord and recover the release', command: ['bun', 'scripts/live/forum-planning.ts', '--scoped', '--mobile'] }]
    : mode === 'pin'
    ? [{ name: 'recover approved dependencies in fresh project clones', command: ['bun','scripts/live/forum-pin.ts'] }]
    : mode === 'reopen'
    ? [{ name: 'recover a joined worker and reviewer after a phone retry', command: ['bun','scripts/live/forum-reopen.ts'] }]
    : mode === 'pause'
    ? [{ name: 'pause new claims during independent review', command: ['bun','scripts/live/forum-join.ts','--pause'] }]
    : mode === 'idle'
    ? [{ name: 'wake waiting workers by Discord assignment', command: ['bun','scripts/live/forum-idle.ts'] }]
    : mode === 'follow-up-chat'
    ? [{ name: 'recover a follow-up listener in a fresh clone', command: ['bun','scripts/live/forum-serve-listen.ts'] }]
    : mode === 'discussion'
    ? [{ name: 'author and reviewer replies from Discord evidence', command: ['bun','scripts/live/forum-results-chat.ts'] }]
    : mode === 'replacement'
    ? [{ name: 'reviewer replacement after submission', command: ['bun','scripts/live/forum-join.ts','--replacement'] },
      { name: 'active reviewer replacement and stale verdicts', command: ['bun','scripts/live/forum-replacement.ts'] }]
    : mode === 'team'
    ? [{ name: 'named workers, independent reviewers and dependent handoff', command: ['bun','scripts/live/forum-join.ts','--team'] }]
    : mode === 'management'
    ? [{ name: 'replace an active author and independently review the new patch', command: ['bun','scripts/live/forum-join.ts','--management'] }]
    : mode === 'follow-ups'
    ? [{ name: 'add a task during independent review', command: ['bun','scripts/live/forum-join.ts','--follow-ups'] }]
    : mode === 'dependent-answers'
    ? [{ name: 'carry an Inbox answer into a reviewed dependent patch', command: ['bun','scripts/live/forum-dependent-answers.ts'] }]
    : mode === 'plan-answers'
    ? [{ name: 'recover a plan answer on another worker', command: ['bun','scripts/live/forum-plan-answers.ts'] }]
    : mode === 'join'
    ? [{ name: 'join one plan from separate worker CLI processes', command: ['bun','scripts/live/forum-join.ts'] }]
    : mode === 'usage'
    ? [{ name: 'worker and independent review usage on a confirmed proposal', command: ['bun','scripts/live/forum-guidance.ts','--usage'] }]
    : mode === 'deadline'
    ? [{ name: 'interrupt a plan author and reviewer at the time limit', command: ['bun','scripts/live/forum-stopping.ts','--deadline'] }]
    : mode === 'guidance'
    ? [{ name: 'operator guidance through pickup and independent review', command: ['bun','scripts/live/forum-guidance.ts'] }]
    : mode === 'check-on-report'
    ? [{ name: 'a reviewer checks the combined result on publication', command: ['bun','scripts/live/forum-machines.ts','--check'] }]
    : mode === 'machines'
    ? [{ name: 'independent CLI processes with real agents and simulated Discord', command: ['bun','scripts/live/forum-machines.ts'] }]
    : mode === 'read-recovery'
    ? [{ name: 'continuous forum roles recover from Discord read outages', command: ['bun','scripts/live/forum-service.ts','--outage'] }]
    : mode === 'direct-replacement'
    ? [{ name: 'standalone reviewer replacement', command: ['bun','scripts/live/forum-direct-service.ts','--replacement'] },
      { name: 'standalone reviewer replacement with reversed harnesses', command: ['bun','scripts/live/forum-direct-service.ts','--replacement','--reverse'] }]
    : mode === 'direct-replies'
    ? [{ name: 'standalone follow-ups on a verified result', command: ['bun','scripts/live/forum-direct-service.ts','--replies'] },
      { name: 'standalone follow-ups with reversed harnesses', command: ['bun','scripts/live/forum-direct-service.ts','--replies','--reverse'] }]
    : mode === 'direct-service'
    ? [{ name: 'direct assignment across worker restarts', command: ['bun','scripts/live/forum-direct-service.ts'] },
      { name: 'direct assignment with reversed harnesses', command: ['bun','scripts/live/forum-direct-service.ts','--reverse'] }]
    : mode === 'service'
    ? [{ name: 'autonomous forum roles with real harnesses and simulated Discord', command: ['bun','scripts/live/forum-service.ts'] }]
    : mode === 'drafting'
    ? [{ name: 'draft and release a phone goal through native planners', command: ['bun', 'scripts/live/forum-drafting.ts'] }]
    : mode === 'stop-panel'
    ? [{ name: 'interrupt a plan through the phone panel', command: ['bun', 'scripts/live/forum-stopping.ts', '--phone'] }]
    : mode === 'withdrawal'
    ? [{ name: 'interrupt active work on proposal access loss', command: ['bun','scripts/live/forum-withdrawal.ts'] }]
    : mode === 'stopping'
    ? [{ name: 'interrupt a plan author and reviewer', command: ['bun', 'scripts/live/forum-stopping.ts'] }]
    : mode === 'decisions'
    ? [{ name: 'review a released plan through restarts', command: ['bun', 'scripts/live/forum-planning.ts', '--scoped', '--decisions'] }]
    : mode === 'format'
    ? [{ name: 'retry malformed author and reviewer replies', command: ['bun', 'scripts/live/forum-planning.ts', '--scoped', '--malformed'] }]
    : mode === 'scoped'
    ? [{ name: 'pick up and review by plan post', command: ['bun', 'scripts/live/forum-planning.ts', '--scoped'] }]
    : mode === 'planning'
    ? [{ name: 'recover a plan and review dependent tasks', command: ['bun', 'scripts/live/forum-planning.ts'] }]
    : mode === 'creation'
    ? [{ name: 'recover task creation and review across restarts', command: ['bun', 'scripts/live/forum-creation.ts'] }]
    : mode === 'adoption'
    ? [{ name: 'chat starter to reviewed patch', command: ['bun', 'scripts/live/forum-brief.ts', '--adopt'] }]
    : mode === 'project'
    ? [{ name: 'project pickup across author and reviewer restarts', command: ['bun', 'scripts/live/forum-brief.ts', '--project'] }]
    : mode === 'note-history'
    ? [{ name: 'shared Markdown recovery across worker restarts', command: ['bun', 'scripts/live/forum-brief.ts', '--notes'] }]
    : mode === 'brief'
    ? [{ name: 'task attachments across author and reviewer restarts', command: ['bun', 'scripts/live/forum-brief.ts'] }]
    : mode === 'writing-rehearsal'
    ? [{ name: 'text task chain with real harnesses and simulated Discord', command: ['bun', 'scripts/live/forum-text.ts'] }]
    : mode === 'long'
    ? [{ name: 'long answers across CLI restarts', command: ['bun', 'scripts/live/forum-long.ts'] }]
    : mode === 'bridge'
    ? [{ name: 'linked forum conversations with real harnesses', command: ['bun', 'scripts/live/forum-bridge.ts'] }]
    : mode
    ? [{ name: 'live forum conversation', command: ['bun', 'scripts/live/forum.ts', mode] }]
    : [{ name: 'forum conversations', command: ['bun', 'test', 'test/forum-agent.test.ts', 'test/forum-create.test.ts', 'test/forum-plan.test.ts', 'test/forum-plan-scope.test.ts', 'test/forum-plan-decisions.test.ts', 'test/forum-plan-stop.test.ts', 'test/forum-plan-control.test.ts', 'test/forum-plan-phone.test.ts', 'test/forum-plans.test.ts', 'test/forum-publish.test.ts', 'test/forum-preview.test.ts', 'test/forum-draft.test.ts', 'test/forum-service.test.ts','test/forum-direct-service.test.ts','test/forum-direct-replies.test.ts', 'test/forum-direct-reviewer.test.ts','test/forum-withdrawal.test.ts','test/forum-machines.test.ts','test/forum-idle.test.ts','test/forum-pause.test.ts','test/forum-queue.test.ts','test/forum-reopen.test.ts','test/forum-pin.test.ts','test/forum-verify.test.ts', 'test/forum-guidance.test.ts', 'test/forum-deadline.test.ts', 'test/forum-workers.test.ts', 'test/forum-join.test.ts', 'test/forum-join-activity.test.ts', 'test/forum-additions.test.ts', 'test/forum-management.test.ts', 'test/forum-team.test.ts', 'test/forum-replacement.test.ts', 'test/forum-results-chat.test.ts', 'test/forum-plan-chat.test.ts', 'test/forum-plan-answers.test.ts', 'test/forum-dependent-answers.test.ts', 'test/forum-check-plan.test.ts', 'test/forum-check-report.test.ts', 'test/forum-serve-listen.test.ts', 'test/forum-report.test.ts', 'test/forum-assembly.test.ts', 'test/forum-mixed.test.ts', 'test/forum-approvals.test.ts', 'test/session-permissions.test.ts', 'test/forum-routing.test.ts', 'test/forum-directed.test.ts', 'test/forum-long.test.ts', 'test/forum-brief.test.ts','test/forum-instructions.test.ts', 'test/forum-evidence-gate.test.ts', 'test/forum-project.test.ts', 'test/forum-claims.test.ts', 'test/forum-listen.test.ts', 'test/forum-activity.test.ts', 'test/forum-review.test.ts', 'test/forum-verdict.test.ts', 'test/forum-work.test.ts', 'test/forum-writing.test.ts', 'test/forum-format.test.ts', 'test/forum-lease.test.ts', 'test/forum-interrupt.test.ts', 'test/forum-conversation.test.ts',
        'test/forum-rounds.test.ts', 'test/forum-handoff.test.ts', 'test/forum-questions.test.ts', 'test/forum-history.test.ts', 'test/forum-decisions.test.ts', 'test/forum-notes.test.ts', 'test/forum-delegation.test.ts', 'test/forum-tasks.test.ts', 'test/forum-answers.test.ts', 'test/forum-choices.test.ts', 'test/forum-review-decision.test.ts', 'test/forum-images.test.ts', 'test/forum-evidence.test.ts', 'test/forum-results.test.ts', 'test/forum-needs.test.ts', 'test/forum-adopt.test.ts', 'test/forum-holds.test.ts', 'test/forum-download.test.ts', 'test/forum-upload.test.ts', 'test/inbound-discord.test.ts', timeout] }],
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
