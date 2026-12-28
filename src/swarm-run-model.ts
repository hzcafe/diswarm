import type { WorkerSession } from './swarm-job.js';
import type { WorkerLauncher } from './worker-launcher.js';

export type StopOutcome = 'stopped' | 'timed-out' | 'failed';
type RunPhase =
  | { phase: 'active' | 'completed'; ending: null; reason: null }
  | { phase: 'failed'; ending: null; reason: string }
  | { phase: 'stopping'; ending: StopOutcome; reason: string }
  | { [P in StopOutcome]: { phase: P; ending: P; reason: string } }[StopOutcome];

export type RunChange = [action: 'activity', activity: string] | [action: 'halt', ending: StopOutcome, reason: string]
  | [action: 'finish-stop'] | [action: 'finish', phase: 'completed', reason: null] | [action: 'finish', phase: 'failed', reason: string];
const workersFinished = `NOT EXISTS (SELECT 1 FROM board_run_workers l JOIN board_workers w ON w.id=l.worker
  WHERE l.run=board_runs.id AND w.stage<>'ended')`;
export const transitions = {
  activity: "UPDATE board_runs SET activity=?2 WHERE id=?1 AND phase='active' AND activity<>?2",
  halt: "UPDATE board_runs SET phase='stopping',ending=?2,reason=?3 WHERE id=?1 AND phase='active'",
  'finish-stop': `UPDATE board_runs SET phase=ending WHERE id=?1 AND phase='stopping' AND ${workersFinished}`,
  finish: `UPDATE board_runs SET phase=?2, reason=?3 WHERE id=?1 AND phase='active'
  AND NOT EXISTS (SELECT 1 FROM board_run_tasks WHERE run=?1 AND outcome IS NULL) AND ${workersFinished}`
} satisfies Record<RunChange[0], string>;
export type Run = RunPhase & {
  id: string;
  forum: string;
  request: string;
  input: string;
  actor: string;
  task: string;
  channel: string;
  boundary: string;
  objective: string;
  repository: string;
  revision: string;
  version: string;
  slots: number;
  started: number;
  deadline: number;
  activity: string;
};
export type StepOutcome = 'completed' | 'failed';
export type Work = { task: string; channel: string; boundary: string; position: number; outcome: StepOutcome | null };
export type RunStart =
  | { mode: 'start'; tasks: string[]; agent?: string }
  | { mode: 'plan'; tasks?: never; agent?: never }
  | { mode: 'review'; tasks?: never; agent?: never };
export type RunWorkerMode = 'pair' | 'review' | 'plan' | 'inspect';

/** One worker launch: who asks, for which task card, and the run it joins. */
export interface WorkerLaunch {
  actor: string;
  request: string;
  channel: string;
  task: string;
  epoch: number;
  version: string | undefined;
  mode?: RunWorkerMode | 'launch';
  run?: string;
  attach?: (worker: string) => void;
}
export type RunWorkerLaunch<Mode extends RunWorkerMode = RunWorkerMode> = WorkerLaunch & { version: string; mode: Mode; run: string };
export type LaunchRunWorker<Mode extends RunWorkerMode = RunWorkerMode> = (launch: RunWorkerLaunch<Mode>) => void | Promise<void>;

/** A Discord member acting in one post. */
export interface RunMember { member: string; channel: string }
export interface WorkerProviders { of(threadId: string): WorkerLauncher; all(): WorkerLauncher[] }

export const unavailableRun = 'This run is unavailable in this post.';
export const denied = () => new Error(unavailableRun);
export const label = (r: Run) =>
  r.phase === 'active'
    ? r.activity
    : r.phase === 'timed-out'
      ? 'Timed out'
      : r.phase.charAt(0).toUpperCase() + r.phase.slice(1);

export type SessionAccess = (member: string, channel: string, mode?: 'read' | 'write') => Promise<boolean>;
export type RunWorker = WorkerSession & { id: string; cwd: string; role: string };
export type VisibleSession = Pick<RunWorker, 'role' | 'stage'> & { channel: string; steer?: string };
export const guidanceReceipts = (receipts: 'board_requests' | 'board_managed_requests') => `
      SELECT CAST(json_extract(r.response,'$.seq') AS INTEGER) AS seq,g.actor,g.request
      FROM board_run_guidance g JOIN ${receipts} r USING(forum,actor,request) WHERE g.run=?1 AND g.task=?2`;

export const runTables = `CREATE TABLE IF NOT EXISTS board_runs(
      id TEXT PRIMARY KEY, forum TEXT NOT NULL,request TEXT NOT NULL,input TEXT NOT NULL,actor TEXT NOT NULL,task TEXT NOT NULL,channel TEXT NOT NULL,boundary TEXT NOT NULL,
      objective TEXT NOT NULL, repository TEXT NOT NULL,revision TEXT NOT NULL,version TEXT NOT NULL,slots INTEGER NOT NULL,started INTEGER NOT NULL,deadline INTEGER NOT NULL,
      phase TEXT NOT NULL,ending TEXT,reason TEXT,activity TEXT NOT NULL,UNIQUE(forum,request));
      CREATE UNIQUE INDEX IF NOT EXISTS board_runs_active_post ON board_runs(forum,channel,boundary) WHERE phase IN ('active','stopping');
      CREATE TABLE IF NOT EXISTS board_run_tasks(run TEXT NOT NULL,task TEXT NOT NULL,channel TEXT NOT NULL,boundary TEXT NOT NULL,position INTEGER NOT NULL,outcome TEXT,PRIMARY KEY(run,task));
      CREATE INDEX IF NOT EXISTS board_run_task_owners ON board_run_tasks(task,run);
      CREATE TABLE IF NOT EXISTS board_run_workers(worker TEXT PRIMARY KEY,run TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS board_run_worker_scope ON board_run_workers(run);
      CREATE TABLE IF NOT EXISTS board_run_additions(forum TEXT NOT NULL,request TEXT NOT NULL,run TEXT NOT NULL,actor TEXT NOT NULL,tasks TEXT NOT NULL,PRIMARY KEY(forum,request));
      CREATE TABLE IF NOT EXISTS board_run_guidance(
        forum TEXT NOT NULL, interaction TEXT NOT NULL, run TEXT NOT NULL, task TEXT NOT NULL, actor TEXT NOT NULL,
        request TEXT NOT NULL UNIQUE, tip INTEGER NOT NULL, digest TEXT NOT NULL, PRIMARY KEY(forum,interaction));
      CREATE INDEX IF NOT EXISTS board_run_guidance_task ON board_run_guidance(run,task);`;
