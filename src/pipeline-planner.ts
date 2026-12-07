import type { Database } from 'bun:sqlite';
import type { Task } from './board.js';
import type { BoardService } from './board-service.js';
import type { Run } from './swarm-runs.js';

export interface PlanPost {
  title: string;
  marker: string;
  origin: string;
  launcher: string;
  buttons?: { id: string; label: string }[];
}
// begin() records the send attempt before the external write and returns false on replay.
export type PublishPlanPost = (post: PlanPost, begin: () => boolean, authorize: () => Promise<void>) => Promise<string>;
export interface PipelineForum {
  check(origin: string, launcher: string): Promise<void>;
  publish: PublishPlanPost;
}
type Step = { title: string; brief: string };
function createChild(post: string, needs: string[], step: Step) {
  return {
    action: 'create' as const,
    text: step.title + '\n\n' + step.brief,
    needs,
    channel: post,
    recordAfter: post
  };
}
type StepRow = Step & { dependency: number | null; position: number; attempted: number; post: string | null; task: string | null };
type Plan = { worker: string | null; thread: string | null; turn: string | null; document: string | null };
export class InvalidPipelinePlan extends Error {}
export class RejectedForumPost extends InvalidPipelinePlan {}
export class UnconfirmedPlanPost extends Error {}
export const taskLimit = (slots: number) => Math.min(20, Math.max(3, slots * 2));

export function planSchema(slots: number) {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['status', 'summary', 'tasks'],
    properties: {
      status: { type: 'string', enum: ['completed', 'blocked', 'failed'] },
      summary: { type: 'string' },
      tasks: {
        type: 'array',
        maxItems: taskLimit(slots),
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['title', 'brief'],
          properties: { title: { type: 'string' }, brief: { type: 'string' } }
        }
      }
    }
  };
}

function stepsFrom(input: unknown, slots: number): Step[] {
  if (!Array.isArray(input) || !input.length || input.length > taskLimit(slots))
    throw new InvalidPipelinePlan('The planner returned an empty or oversized work plan.');
  const titles = new Set<string>();
  return input.map((item) => {
    if (
      !item ||
      typeof item !== 'object' ||
      Object.keys(item).some((k) => k !== 'title' && k !== 'brief') ||
      typeof item.title !== 'string' ||
      typeof item.brief !== 'string'
    )
      throw new InvalidPipelinePlan('The planner returned a task without a valid title and brief.');
    const title = item.title.trim(),
      brief = item.brief.trim();
    if (
      !title ||
      title.length > 100 ||
      /[\r\n]/.test(title) ||
      !brief ||
      title.length + brief.length + 2 > 2000 ||
      titles.has(title.toLowerCase())
    )
      throw new InvalidPipelinePlan(
        'Planned work needs distinct titles and briefs of at most 2,000 combined characters.'
      );
    titles.add(title.toLowerCase());
    return { title, brief };
  });
}

export class PipelinePlanner {
  constructor(
    private db: Database,
    private board: BoardService,
    private forum?: PipelineForum
  ) {
    db.exec(
      'CREATE TABLE IF NOT EXISTS board_pipeline_plans(run TEXT PRIMARY KEY,worker TEXT,thread TEXT,turn TEXT,document TEXT);' +
        'CREATE TABLE IF NOT EXISTS board_pipeline_steps(run TEXT NOT NULL,position INTEGER NOT NULL,title TEXT NOT NULL,brief TEXT NOT NULL,' +
        'attempted INTEGER NOT NULL DEFAULT 0,post TEXT,task TEXT,PRIMARY KEY(run,position),UNIQUE(post),UNIQUE(task));' +
        'CREATE INDEX IF NOT EXISTS board_pipeline_pending_post ON board_pipeline_steps(run,post) WHERE task IS NULL AND post IS NOT NULL;'
    );
    db.transaction(() => {
      if (!db.query("SELECT 1 FROM pragma_table_info('board_pipeline_steps') WHERE name='dependency'").get())
        db.exec('ALTER TABLE board_pipeline_steps ADD COLUMN dependency INTEGER');
    }).immediate();
  }
  // Pipeline steps wait for the planner. Review finders have no dependency and verifiers wait for their finder.
  private needs(run: string, root: string, dependency: number | null) {
    if (dependency === null) return [root];
    if (dependency === -1) return [];
    const step = this.db.query<{task:string|null}, [string,number]>('SELECT task FROM board_pipeline_steps WHERE run=? AND position=?').get(run,dependency);
    if (!step?.task) throw new InvalidPipelinePlan('The generated task lost its prerequisite.');
    return [step.task];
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
      .get(run)!.n;
  }
  // A stop can land after Board commits a child but before the planner receives its acknowledgement.
  // Reflect only accepted creation receipts. Reading a receipt cannot create a task or restart a run.
  recoverStopped(attach: (run: string, child: Task) => void) {
    if (!this.db.query('SELECT 1 FROM board_pipeline_steps WHERE task IS NULL AND post IS NOT NULL LIMIT 1').get())
      return;
    const park = this.board.writerHandoff();
    if (this.board.sourceFenced() && park?.state !== 'native') return;
    const native = park?.state === 'native';
    const receiptTable = native ? 'board_managed_requests' : 'board_requests';
    if (
      native &&
      !this.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='board_managed_requests'").get()
    )
      return;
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
      .all(this.board.tasks.forum, ...(native ? [park.ticket] : []));
    for (const row of pending) {
      const needs = this.needs(row.run,row.root,row.dependency);
      if (row.digest !== Bun.SHA256.hash(JSON.stringify(createChild(row.post, needs, row)), 'hex')) continue;
      const child = JSON.parse(row.response) as Task;
      if (
        child.channel !== row.post ||
        child.recordAfter !== row.post ||
        JSON.stringify(child.needs) !== JSON.stringify(needs)
      )
        continue;
      this.bind(row.run, row.position, child, (t) => attach(row.run, t));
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
    const step = this.db
      .query<{ post: string }, string[]>('SELECT post FROM board_pipeline_steps WHERE run=? AND task=? AND dependency IS NULL')
      .get(r.id, task.id);
    if (!step) return 'ready';
    const root = this.board.inThread(r.channel);
    if (
      task.channel !== step.post ||
      task.recordAfter !== step.post ||
      !task.needs.includes(r.task) ||
      root?.id !== r.task ||
      root.recordAfter !== r.boundary
    )
      return 'lost';
    if (this.completed(r, root)) return 'ready';
    return ['completed', 'failed', 'canceled'].includes(root.state) ? 'lost' : 'waiting';
  }
  private record(r: Run, worker: string, thread: string, turn: string, tasks: unknown) {
    const steps = stepsFrom(tasks, r.slots);
    const doc = JSON.stringify(steps);
    this.db
      .transaction(() => {
        const saved = this.plan(r.id);
        if (!saved) throw new Error('Planner run is unavailable.');
        if (saved.document !== null) {
          if (saved.document !== doc || saved.worker !== worker || saved.thread !== thread || saved.turn !== turn)
            throw new InvalidPipelinePlan('The planner result differs from the accepted turn.');
          return;
        }
        this.db
          .query('UPDATE board_pipeline_plans SET worker=?,thread=?,turn=?,document=? WHERE run=?')
          .run(worker, thread, turn, doc, r.id);
        const insert = this.db.query('INSERT INTO board_pipeline_steps(run,position,title,brief) VALUES(?,?,?,?)');
        steps.forEach((s, i) => insert.run(r.id, i, s.title, s.brief));
      })
      .immediate();
  }
  // The planner retains its original lease while the children are created. Each child waits for it on Board.
  async expand(
    r: Run,
    worker: string,
    thread: string,
    turn: string,
    tasks: unknown,
    check: () => void,
    authorize: () => Promise<void>,
    attach: (task: Task) => void
  ) {
    check();
    this.record(r, worker, thread, turn, tasks);
    return this.publishSteps(r,check,authorize,attach);
  }
  async publishSteps(r: Run, check: () => void, authorize: () => Promise<void>, attach: (task: Task) => void) {
    const steps = this.db
      .query<StepRow, string[]>('SELECT * FROM board_pipeline_steps WHERE run=? ORDER BY position')
      .all(r.id);
    for (const s of steps) {
      const needs = this.needs(r.id,r.task,s.dependency);
      if (s.task) {
        const child = this.board.inThread(s.post!);
        if (child?.id !== s.task || child.recordAfter !== s.post || (s.dependency===null ? !child.needs.includes(r.task) : JSON.stringify(child.needs)!==JSON.stringify(needs)))
          throw new InvalidPipelinePlan('A generated task lost its original post or planning prerequisite.');
        continue;
      }
      await authorize();
      let post = s.post;
      if (!post) {
        const marker = (s.dependency===null ? 'Pipeline ' : 'Review ') + r.id + ' · task ' + (s.position + 1);
        if (!this.forum) throw new Error('The forum publisher is unavailable.');
        post = await this.forum.publish(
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
      }
      const checkDestination = async () => {
        if (!(await this.board.postAccess(r.actor, post, 'write')))
          throw new InvalidPipelinePlan('The launcher cannot write to a generated task post.');
        await authorize();
        check();
      };
      await checkDestination();
      const linked = this.board.inThread(post);
      if (
        linked &&
        (linked.recordAfter !== post ||
          linked.owner !== 'discord:' + r.actor ||
          linked.text !== s.title + '\n\n' + s.brief ||
          JSON.stringify(linked.needs) !== JSON.stringify(needs))
      )
        throw new InvalidPipelinePlan('Another task has adopted the planned forum post.');
      const child = await this.board.createTask(
        'discord:' + r.actor,
        post,
        createChild(post, needs, s),
        false,
        checkDestination
      );
      this.db
        .transaction(() => {
          check();
          if (
            child.channel !== post ||
            child.recordAfter !== post ||
            JSON.stringify(child.needs) !== JSON.stringify(needs) ||
            this.board.inThread(post)?.id !== child.id
          )
            throw new InvalidPipelinePlan('Generated task adoption changed.');
          this.bind(r.id, s.position, child, attach);
        })
        .immediate();
      // Return to worker reconciliation between posts so a long expansion can renew its Board lease.
      return false;
    }
    await authorize();
    check();
    return true;
  }
}
