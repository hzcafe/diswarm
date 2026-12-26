import { z } from 'zod';
import type { Run } from './swarm-runs.js';
import type { Task } from './board.js';
import type { runWorkArguments } from './board-request.js';
import { candidateFile, discussionFile } from './swarm-provider.js';

export type Invitation = {
  id: string;
  run: string;
  task: string;
  agent: string;
  owner: string;
  accepted: number;
  revoked: number;
  launcher: string;
  origin: string;
  originTask: string;
  originBoundary: string;
  channel: string;
  boundary: string;
  phase: Run['phase'];
  deadline: number;
  version: string;
  revision: string;
};
export type Guest = { worker: string; invitation: string; heartbeat: number; hash: string | null };
export type GuestJob = Guest & { stage: string; spec: string; epoch: number };
export type Slot = { deadline: number; origin: string; originTask: string; originBoundary: string; channel: string; boundary: string };
export type WorkCommand = NonNullable<ReturnType<typeof runWorkArguments>>;
/** One invitation to offer: the run task, the enrolled agent, the launching member and the request that asked. */
export interface Offer { run: string; task: string; agent: string; member: string; request: string }

export class InvitationUnavailable extends Error {
  constructor() {
    super('This run invitation or task is unavailable.');
  }
}
export const unavailable = () => new InvitationUnavailable();
export const inviteQuery = `SELECT i.*,r.actor AS launcher,r.channel AS origin,r.task AS originTask,r.boundary AS originBoundary,
  r.phase,r.deadline,r.version,r.revision,t.channel,t.boundary FROM board_run_invites i
  JOIN board_runs r ON i.run=r.id JOIN board_run_tasks t ON t.run=i.run AND t.task=i.task WHERE r.forum=?`;
export const slotQuery = `SELECT r.deadline,r.channel AS origin,r.task AS originTask,r.boundary AS originBoundary,t.channel,t.boundary
  FROM board_run_tasks t JOIN board_runs r ON r.id=t.run WHERE r.forum=? AND r.id=? AND t.task=? AND t.outcome IS NULL`;
export const jobQuery = `SELECT g.*,w.stage,w.spec,w.epoch FROM board_run_guests g JOIN board_workers w ON w.id=g.worker WHERE invitation=? AND w.forum=?`;
// How long a joined worker's claim lasts after it claims or renews. The host renews the Board lease separately.
export const heartbeatMs = 5 * 60_000;

/** Runs `work`, and answers undefined when the invitation turned out to be unavailable. */
export async function unlessUnavailable<T>(work: () => Promise<T> | T): Promise<T | undefined> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof InvitationUnavailable) return undefined;
    throw error;
  }
}

export const workListing = (i: Invitation, task: Task) => ({
  invitation: i.id, run: i.run, task: i.task, title: task.text, launcher: i.launcher, owner: task.owner, state: task.state, revision: i.revision,
});

export const invitationListing = (i: Invitation, task: Task) => ({
  id: i.id, agent: i.agent, task: i.task, title: task.text, author: task.owner, launcher: i.launcher, accepted: !!i.accepted, owner: i.owner,
});

const workerCheckout = z.looseObject({ cwd: z.string().optional(), checkoutRevision: z.string().optional() });

export function workReceipt(receipt: { saved: GuestJob; agent: string; i: Invitation; fresh: Invitation; task: Task; live: boolean }) {
  const { saved, agent, i, fresh, task, live } = receipt;
  const spec = workerCheckout.parse(JSON.parse(saved.spec));
  return {
    worker: saved.worker,
    enrollment: agent,
    task: i.task,
    run: i.run,
    stage: saved.stage,
    epoch: saved.epoch,
    submitted: saved.hash,
    ...(live && !saved.hash
      ? {
          checkout: spec.cwd,
          base: spec.checkoutRevision,
          discussion: discussionFile,
          author: task.owner,
          launcher: i.launcher,
          candidate: candidateFile(saved.worker),
          renewBefore: Math.min(saved.heartbeat, fresh.deadline)
        }
      : {})
  };
}
