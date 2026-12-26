import { sha256Json } from './digest.js';
import { matchesFields } from './validation.js';
import { addColumns, hasTable } from './sqlite-columns.js';
import { writerAvailable } from './board-writer-park.js';
import { z } from 'zod';
import { outputSchema, workerReport } from './worker-report.js';
import type { Database } from 'bun:sqlite';
import { taskEnded, type Task } from './board.js';
import type { BoardService } from './board-service.js';
import type { Run } from './swarm-runs.js';

export interface PlanPost {
  title: string;
  marker: string;
  origin: string;
  launcher: string;
  buttons?: Array<{ id: string; label: string }>;
}
// begin() records the send attempt before the external write and returns false on replay.
export type PublishPlanPost = (post: PlanPost, begin: () => boolean, authorize: () => Promise<void>) => Promise<string>;
export interface PipelineForum {
  check(origin: string, launcher: string): Promise<void>;
  publish: PublishPlanPost;
}
const planStep = z.strictObject({ title: z.string().trim(), brief: z.string().trim() });
type Step = z.infer<typeof planStep>;
function createChild(post: string, needs: string[], step: Step) {
  return {
    action: 'create' as const,
    text: step.title + '\n\n' + step.brief,
    needs,
    channel: post,
    recordAfter: post
  };
}
export type StepPost = { task: null; post: string | null } | { task: string; post: string };
type StepRow = Step & StepPost & { dependency: number | null; position: number };
type PlanResult<T> = { worker: T; thread: T; turn: T; document: T };
type Plan = PlanResult<null> | PlanResult<string>;
const adopted = (child: Task, post: string, needs: string[]) => matchesFields(child, { channel: post, recordAfter: post, needs });
export class InvalidPipelinePlan extends Error {}
export class RejectedForumPost extends InvalidPipelinePlan {}
export class UnconfirmedPlanPost extends Error {}
export const taskLimit = (slots: number) => Math.min(20, Math.max(3, slots * 2));

/** A finished planner turn and the tasks it proposed. */
export interface PlannerTurn { worker: string; thread: string; turn: string; tasks: unknown }
/** How publication checks the planner's lease and access, and hands each created child back. */
export interface PublishControls { check: () => void; authorize: () => Promise<void>; attach: (task: Task) => void }

const storedChild = z.custom<Task>(value => z.looseObject({
  id: z.string(), channel: z.string().nullable(), needs: z.array(z.string()),
}).safeParse(value).success);

export function planSchema(slots: number) {
  return outputSchema(workerReport.extend({ tasks: planStep.array().max(taskLimit(slots)) }));
}

const validStep = ({ title, brief }: Step) =>
  Boolean(title) && title.length <= 100 && !/[\r\n]/.test(title) && Boolean(brief) && title.length + brief.length + 2 <= 2000;

function stepsFrom(input: unknown, slots: number): Step[] {
  if (!Array.isArray(input) || !input.length || input.length > taskLimit(slots))
    {throw new InvalidPipelinePlan('The planner returned an empty or oversized work plan.');}
  const titles = new Set<string>();
  const parsed = planStep.array().safeParse(input);
  if (!parsed.success) throw new InvalidPipelinePlan('The planner returned a task without a valid title and brief.');
  for (const s of parsed.data) {
    if (!validStep(s) || titles.has(s.title.toLowerCase()))
      {throw new InvalidPipelinePlan(
        'Planned work needs distinct titles and briefs of at most 2,000 combined characters.'
      );}
    titles.add(s.title.toLowerCase());
  }
  return parsed.data;
}

export class PipelinePlanner {
  constructor(
    private readonly db: Database,
    private readonly board: BoardService,
    private readonly forum?: PipelineForum
  ) {
    db.exec(
      'CREATE TABLE IF NOT EXISTS board_pipeline_plans(run TEXT PRIMARY KEY,worker TEXT,thread TEXT,turn TEXT,document TEXT);' +
        'CREATE TABLE IF NOT EXISTS board_pipeline_steps(run TEXT NOT NULL,position INTEGER NOT NULL,title TEXT NOT NULL,brief TEXT NOT NULL,' +
        'attempted INTEGER NOT NULL DEFAULT 0,post TEXT,task TEXT,PRIMARY KEY(run,position),UNIQUE(post),UNIQUE(task));' +
        'CREATE INDEX IF NOT EXISTS board_pipeline_pending_post ON board_pipeline_steps(run,post) WHERE task IS NULL AND post IS NOT NULL;'
    );
    addColumns(db, 'board_pipeline_steps', { dependency: 'INTEGER' });
  }
  // Pipeline steps wait for the planner. Review finders have no dependency and verifiers wait for their finder.
  private needs(run: string, root: string, dependency: number | null) {
    if (dependency === null) return [root];
    if (dependency === -1) return [];
    const prior = this.db.query<{task:string|null}, [string,number]>('SELECT task FROM board_pipeline_steps WHERE run=? AND position=?').get(run,dependency);
    if (!prior?.task) throw new InvalidPipelinePlan('The generated task lost its prerequisite.');
    return [prior.task];
  }
  register(run: string) {
    this.db.query('INSERT INTO board_pipeline_plans(run) VALUES(?)').run(run);
  }
  async canStart(origin: string, launcher: string) {
    if (!this.forum) throw new Error('Forum post publication is unavailable on this host.');
    await this.forum.check(origin, launcher);
  }
  plan(run: string) {
    return this.db.query<Plan, string[]>('SELECT * FROM board_pipeline_plans WHERE run=?').get(run);
  }
  reserved(run: string, slots: number) {
    const plan = this.plan(run);
    if (!plan) return 0;
    if (!plan.document) return taskLimit(slots);
    return this.db
      .query<{ n: number }, string[]>('SELECT COUNT(*) AS n FROM board_pipeline_steps WHERE run=? AND task IS NULL')
      .get(run)?.n ?? 0;
  }
  // A stop can land after Board commits a child but before the planner receives its acknowledgement.
  // The Board's saved receipt for that creation then names the child.
  private receiptSource(): { native: false } | { native: true; ticket: string } | undefined {
    if (!this.db.query('SELECT 1 FROM board_pipeline_steps WHERE task IS NULL AND post IS NOT NULL LIMIT 1').get())
      {return undefined;}
    const park = this.board.writerHandoff();
    if (!writerAvailable(park)) return undefined;
    if (park?.state !== 'native') return { native: false };
    return hasTable(this.db, 'board_managed_requests') ? { native: true, ticket: park.ticket } : undefined;
  }
  recoverStopped(attach: (run: string, child: Task) => void) {
    const source = this.receiptSource();
    if (!source) return;
    const { native } = source;
    const receiptTable = native ? 'board_managed_requests' : 'board_requests';
    const pending = this.db
      .query<
        Step & { run: string; position: number; dependency: number | null; post: string; root: string; digest: string; response: string },
        string[]
      >(
        `
      SELECT s.run,s.position,s.dependency,s.post,s.title,s.brief,r.task AS root,a.digest,a.response FROM board_pipeline_steps s
      JOIN board_runs r ON r.id=s.run JOIN ${receiptTable} a ON a.forum=r.forum AND a.actor='discord:'||r.actor AND a.request=s.post
      WHERE r.forum=? AND r.phase<>'active' AND s.task IS NULL AND s.post IS NOT NULL AND a.response IS NOT NULL
      ${native ? 'AND a.ticket=?' : ''}`
      )
      .all(this.board.tasks.forum, ...(source.native ? [source.ticket] : []));
    for (const row of pending) {
      const needs = this.needs(row.run,row.root,row.dependency);
      if (row.digest !== sha256Json(createChild(row.post, needs, row))) continue;
      const child = storedChild.parse(JSON.parse(row.response));
      if (adopted(child, row.post, needs)) this.bind(row.run, row.position, child, t => attach(row.run, t));
    }
  }
  private bind(run: string, position: number, child: Task, attach: (child: Task) => void) {
    this.db
      .transaction(() => {
        const bound = this.db
          .query('UPDATE board_pipeline_steps SET task=? WHERE run=? AND position=? AND task IS NULL')
          .run(child.id, run, position);
        if (bound.changes) attach(child);
      })
      .immediate();
  }
  completed(r: Run, t: Task) {
    const plan = this.plan(r.id);
    return (
      !!plan?.turn &&
      !!plan.document &&
      t.state === 'completed' &&
      t.holder === 'swarm:' + plan.worker &&
      !!this.db
        .query('SELECT 1 FROM board_workers WHERE id=? AND forum=? AND task=? AND epoch=? AND thread=? AND turn=?')
        .get(plan.worker, r.forum, r.task, t.epoch, plan.thread, plan.turn) &&
      !this.db.query('SELECT 1 FROM board_pipeline_steps WHERE run=? AND task IS NULL').get(r.id)
    );
  }
  prerequisite(r: Run, task: Task): 'waiting' | 'lost' | 'ready' {
    const planned = this.db
      .query<{ post: string }, string[]>('SELECT post FROM board_pipeline_steps WHERE run=? AND task=? AND dependency IS NULL')
      .get(r.id, task.id);
    if (!planned) return 'ready';
    const root = this.board.boundTask(r.task, r.channel, r.boundary);
    if (!root || task.channel !== planned.post || task.recordAfter !== planned.post || !task.needs.includes(r.task))
      {return 'lost';}
    if (this.completed(r, root)) return 'ready';
    return taskEnded(root.state) ? 'lost' : 'waiting';
  }
  private record(r: Run, planner: PlannerTurn) {
    const { worker, thread, turn } = planner;
    const steps = stepsFrom(planner.tasks, r.slots);
    const result = { document: JSON.stringify(steps), worker, thread, turn };
    this.db
      .transaction(() => {
        const saved = this.plan(r.id);
        if (!saved) throw new Error('Planner run is unavailable.');
        if (saved.document !== null) {
          if (!matchesFields(saved, result))
            {throw new InvalidPipelinePlan('The planner result differs from the accepted turn.');}
          return;
        }
        this.db
          .query('UPDATE board_pipeline_plans SET worker=?,thread=?,turn=?,document=? WHERE run=?')
          .run(worker, thread, turn, result.document, r.id);
        const insert = this.db.query('INSERT INTO board_pipeline_steps(run,position,title,brief) VALUES(?,?,?,?)');
        steps.forEach((s, i) => insert.run(r.id, i, s.title, s.brief));
      })
      .immediate();
  }
  // The planner retains its original lease while the children are created. Each child waits for it on Board.
  async expand(r: Run, planner: PlannerTurn, controls: PublishControls) {
    controls.check();
    this.record(r, planner);
    return this.publishSteps(r, controls);
  }
  async publishSteps(r: Run, controls: PublishControls) {
    const steps = this.db
      .query<StepRow, string[]>('SELECT * FROM board_pipeline_steps WHERE run=? ORDER BY position')
      .all(r.id);
    for (const s of steps) {
      const needs = this.needs(r.id,r.task,s.dependency);
      if (s.task) {
        this.verifyBound(r, s, needs);
        continue;
      }
      await controls.authorize();
      const post = s.post ?? await this.publishPost(r, s, controls);
      await this.createStepTask(r, { step: s, post, needs }, controls);
      // Return to worker reconciliation between posts so a long expansion can renew its Board lease.
      return false;
    }
    await controls.authorize();
    controls.check();
    return true;
  }
  private verifyBound(r: Run, s: StepRow & { task: string; post: string }, needs: string[]) {
    const child = this.board.boundTask(s.task, s.post, s.post);
    if (!child || (s.dependency===null ? !child.needs.includes(r.task) : JSON.stringify(child.needs)!==JSON.stringify(needs)))
      {throw new InvalidPipelinePlan('A generated task lost its original post or planning prerequisite.');}
  }
  private async publishPost(r: Run, s: StepRow, { check, authorize }: PublishControls): Promise<string> {
    const marker = (s.dependency===null ? 'Pipeline ' : 'Review ') + r.id + ' · task ' + (s.position + 1);
    if (!this.forum) throw new Error('The forum publisher is unavailable.');
    const post = await this.forum.publish(
      { title: s.title, marker, origin: r.channel, launcher: r.actor },
      () => {
        check();
        return !!this.db
          .query('UPDATE board_pipeline_steps SET attempted=1 WHERE run=? AND position=? AND attempted=0')
          .run(r.id, s.position).changes;
      },
      authorize
    );
    if (!/^[1-9]\d{0,19}$/.test(post)) throw new Error('Invalid planned forum post receipt.');
    const bound = this.db
      .query('UPDATE board_pipeline_steps SET post=? WHERE run=? AND position=? AND (post IS NULL OR post=?)')
      .run(post, r.id, s.position, post);
    if (!bound.changes) throw new InvalidPipelinePlan('The planned forum post differs from its original receipt.');
    return post;
  }
  private async createStepTask(r: Run, planned: { step: StepRow; post: string; needs: string[] }, controls: PublishControls) {
    const { step: s, post, needs } = planned;
    const { check, authorize, attach } = controls;
    const checkDestination = async () => {
      if (!(await this.board.postAccess(r.actor, post, 'write')))
        {throw new InvalidPipelinePlan('The launcher cannot write to a generated task post.');}
      await authorize();
      check();
    };
    await checkDestination();
    const owner = 'discord:' + r.actor; const command = createChild(post, needs, s);
    const linked = this.board.inThread(post);
    if (linked && !matchesFields(linked, { recordAfter: post, owner, text: command.text, needs }))
      {throw new InvalidPipelinePlan('Another task has adopted the planned forum post.');}
    const child = await this.board.createTask({ actor: owner, request: post, create: command, claim: false, guard: checkDestination });
    this.db
      .transaction(() => {
        check();
        if (!adopted(child, post, needs) || this.board.inThread(post)?.id !== child.id)
          {throw new InvalidPipelinePlan('Generated task adoption changed.');}
        this.bind(r.id, s.position, child, attach);
      })
      .immediate();
  }
}
