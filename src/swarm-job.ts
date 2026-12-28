import { outputSchema, workerReport } from './worker-report.js';
import { planSchema, taskLimit } from './pipeline-planner.js';
import { reviewInstructions, reviewSchema, type ReviewRole } from './review-evidence.js';
import { holdsLeaseAtEpoch, type DiscussionSnapshot, type ReviewCandidate, type Task } from './board.js';
import { candidateFile, reviewerFile, type WorkerSpec } from './swarm-provider.js';
import type { Turn } from './types.js';

export type WorkerSession =
  | { stage: 'admitting'; thread: null; turn: null }
  | { stage: 'external'; thread: null; turn: null }
  | { stage: 'reserved'; thread: null; turn: null }
  | { stage: 'starting'; thread: null; turn: null }
  | { stage: 'bound'; thread: string; turn: string | null }
  | { stage: 'sent'; thread: string; turn: string | null }
  | { stage: 'ended'; thread: string | null; turn: string | null };

export type Job = WorkerSession & {
  id: string; request: string; forum: string; task: string; epoch: number; actor: string; channel: string; spec: string; deadline: number; renewAt: number;
  stop: string | null; ticket: string | null; retriedDispatch: number;
};
export type JobAt<Stage extends Job['stage']> = Job & { stage: Stage };
export interface Review { implementer: string; reviewer: string | null; hash: string | null; candidate: string | null }
export type Prerequisite = ReviewCandidate & { task: string; post?: {channel:string;recordAfter:string} };
export type LaunchSpec = WorkerSpec & { discussion?: DiscussionSnapshot; candidate?: ReviewCandidate; prerequisites?: Prerequisite[]; checkoutRevision?: string; planner?: number; reviewRole?: ReviewRole; reviewFormat?: 2 };
/** The fields a job row keeps besides its spec and request. */
export type JobFields = Pick<Job, 'actor' | 'task' | 'channel' | 'epoch' | 'deadline' | 'ticket'>;

// The spec column holds the JSON this bridge wrote when it reserved the job.
export function launchSpec(j: Pick<Job, 'spec'>): LaunchSpec {
  const spec: LaunchSpec = JSON.parse(j.spec);
  return spec;
}

export function resultMessage(turn: Turn, spec: LaunchSpec) {
  return turn.items?.findLast(item => item.type === 'agentMessage' &&
    (spec.planner || spec.reviewRole ? item.phase === 'final_answer' : item.phase !== 'commentary'));
}
const resultSchema = outputSchema(workerReport);
export const principal = (id: string) => 'swarm:' + id;
export function holdsLease(job: Job, task: Task) {
  return holdsLeaseAtEpoch(task, principal(job.id), job.epoch);
}
export const renewAt = (until: number) => Math.floor((Date.now() + until) / 2);

/** The lease end a board claim reports. */
export function leaseEnd(claim: { until?: number | null }): number {
  if (claim.until === undefined || claim.until === null) throw new Error('The board granted a claim without a lease end.');
  return claim.until;
}

/** What a worker is asked to do, from the job it belongs to. */
export interface AssignmentContext {
  spec: LaunchSpec;
  submission: ReviewCandidate | undefined;
  review: Review | undefined;
  id: string;
  base: string;
}

const plannerInstructions = (limit: number) => 'Act as the planner. Inspect this checkout and split the goal into 1 to '+limit+' independently implementable changes. Return tasks with a distinct short title and self-contained brief including an acceptance check that can be repeated against the submitted patch in a fresh checkout. The standard worker checkout allows working-tree edits and protects Git metadata. Give the reviewer acceptance checks that work within those permissions. Implementers check their changes before writing the separate patch file for handoff. Diswarm publishes each as a forum post and assigns an implementer and an independent reviewer. For a blocked or failed plan return an empty tasks array.';

function pairInstructions({ spec, submission, review, id, base }: AssignmentContext): string {
  if (submission) return `Independently review the submitted patch in ${reviewerFile(submission.hash,spec.reviewInMetadata)} (SHA-256 ${submission.hash}). Your checkout starts at ${base}. Check that the patch applies, inspect it against the task and run relevant checks in this checkout. Under the standard worker profile, use the working tree for patch application and testing. Git metadata is protected. Report completed only if the submitted candidate passes as supplied. Report failed with findings if it needs changes.`;
  if (review) return `Prepare a code change against ${base}. Complete the repository acceptance checks, including checks for unintended files, before creating the handoff file. Then save the full Git patch, including intended new files and binary changes, as ${candidateFile(id)} in the checkout root. This file carries the submission and stays outside the patch. Keep the repository’s ignore settings intact. Diswarm shares the file and your summary for independent review.`;
  return '';
}

export function workerAssignment(context: AssignmentContext) {
  const { spec } = context;
  if (spec.reviewRole) {return {
    instructions: reviewInstructions(spec.reviewRole, spec.reviewFormat),
    schema: reviewSchema(spec.reviewRole, spec.reviewFormat),
  };}
  if (spec.planner) {return {
    instructions: plannerInstructions(taskLimit(spec.planner)),
    schema: planSchema(spec.planner),
  };}
  return { instructions: pairInstructions(context), schema: resultSchema };
}
