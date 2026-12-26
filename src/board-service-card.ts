import { basename } from 'node:path';
import type { Task } from './board.js';
import { swarmLaunchVersion, type SwarmConfig } from './config.js';
import { card } from './render.js';

const launchLabels = { launch: 'Launch worker', pair: 'Launch with review', review: 'Resume review' };
type CardLaunch = keyof typeof launchLabels;
export function isCardLaunch(action: string): action is CardLaunch {
  return Object.hasOwn(launchLabels, action);
}
const nativeButtonLabels = {
  claim: 'Claim', renew: 'Renew', release: 'Release', complete: 'Complete', fail: 'Fail',
  cancel: 'Cancel', reopen: 'Reopen', unblock: 'Unblock', ...launchLabels
};
export const nativeCardControls: ReadonlySet<string> = new Set(Object.keys(nativeButtonLabels).map(action => 'dx:board:' + action));
const cardLabels = { ...nativeButtonLabels, hold: 'Hold' };
type CardAction = keyof typeof cardLabels;

export interface CardMode { shareFiles?: boolean | undefined; managed?: boolean; draining?: boolean }

function cardLaunches(task: Task, swarm: SwarmConfig | undefined, shareFiles: boolean): CardLaunch[] {
  if (!task.review) return shareFiles ? ['launch', 'pair'] : ['launch'];
  return shareFiles && task.review.revision === swarm?.revision ? ['review'] : [];
}

function launchVersion(task: Task, swarm?: SwarmConfig) {
  return swarm && task.recordAfter && task.state === 'ready' && !task.assignee ? swarmLaunchVersion(swarm) : undefined;
}

function cardActions(launches: CardLaunch[], launch: string | undefined, managed: boolean, draining: boolean) {
  const accepting = !managed || !draining;
  const idle: CardAction[] = managed ? ['cancel'] : ['hold', 'cancel'];
  const ready: CardAction[] = accepting ? [...(launch ? launches : []), 'claim'] : [];
  return {
    waiting: idle, ready: [...ready, ...idle],
    claimed: ['renew', 'release', 'complete', 'fail', 'cancel'],
    blocked: ['unblock', 'cancel'], failed: ['reopen', 'cancel'], canceled: [], completed: []
  } satisfies Record<Task['state'], CardAction[]>;
}

function actionVersions(task: Task): Partial<Record<CardAction, string>> {
  const state = ':' + task.state;
  return {
    hold: state + ':' + (task.holdRevision ?? 0), cancel: state, reopen: state,
    unblock: task.holdRevision ? ':' + task.holdRevision : ''
  };
}

function launchDetails(swarm: SwarmConfig, launches: CardLaunch[]) {
  return [`Launch shares this brief and the discussion recorded in this post with the worker for ${basename(swarm.repository)} at ${swarm.revision.slice(0, 12)}. The worker has a linked Codex session. Its result is shared here. Total time limit: ${swarm.timeoutMinutes} min.`,
    ...(launches.includes('pair') ? ['Launch with review also shares the candidate patch here and with a second worker.'] : [])];
}

function patchDetails(task: Task) {
  const { review, reviewedPatch } = task;
  return [
    ...(review ? [`Review candidate from entry ${review.entry} · SHA-256 ${review.hash} · base ${(review.base ?? review.revision).slice(0, 12)}.`] : []),
    ...(reviewedPatch ? [`Reviewed patch · entry ${reviewedPatch.entry} · SHA-256 ${reviewedPatch.hash} · base ${(reviewedPatch.base ?? reviewedPatch.revision).slice(0, 12)}.`] : [])
  ];
}

function writerDetails(task: Task, managed: boolean, draining: boolean) {
  return [
    ...(task.recordAfter ? ['Contributor replies here are recorded in the task history.'] : []),
    ...(managed ? [draining ? 'Managed task writer · worker admission is drained.' : 'Managed task writer · accepting claims.'] : []),
    ...(task.question ? [task.holdKind ? `${task.holdKind} · ${task.question}` : task.question, 'The task creator can unblock it once the answer is recorded.'] : [])
  ];
}

function stateDetails(task: Task) {
  return [
    ...(task.reason ? [task.reason] : []),
    ...(task.needs.length ? [`Needs ${task.needs.join(', ')}`] : []),
    ...(task.assignee ? [`Assigned to ${task.assignee}`] : []),
    ...(task.holder ? [`${task.state === 'completed' ? 'Completed' : 'Claimed'} by ${task.holder}`] : []),
    ...(task.until ? [`Lease expires <t:${Math.floor(task.until / 1000)}:R>`] : []), ...(task.result ? [task.result] : [])
  ];
}

export function boardCard(forum: string, task: Task, swarm?: SwarmConfig, mode: CardMode = {}) {
  const { shareFiles = true, managed = false, draining = true } = mode;
  const launch = launchVersion(task, swarm);
  const launches = cardLaunches(task, swarm, shareFiles);
  const versions = actionVersions(task);
  const buttons = cardActions(launches, launch, managed, draining)[task.state].map(action => ({
    id: `dx:board:${action}:${task.id}:${task.epoch}` + (isCardLaunch(action) ? ':' + launch : versions[action] ?? ''),
    label: cardLabels[action], danger: action === 'cancel' || action === 'fail'
  }));
  const details = [task.text, `Created by ${task.owner}`,
    ...(launch && launches.length && swarm ? launchDetails(swarm, launches) : []),
    ...patchDetails(task), ...writerDetails(task, managed, draining), ...stateDetails(task)];
  return {
    ...card(details.join('\n'), { title: 'Board task', subtitle: task.state, footer: task.id }, 'task.txt', buttons),
    boardTask: { forum, id: task.id, state: task.state }
  };
}
