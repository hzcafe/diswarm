import type { Task } from './board.js';
import { profileActor } from './board-profiles.js';
import { BoardReportQueue } from './board-health.js';
import { Worker } from 'node:worker_threads';
import { analyticsCommandWindow, checkAnalyticsWindow } from './board-analytics-window.js';
import type { BoardService } from './board-service.js';
import type { AnalyticsQuery, AnalyticsRead, AnalyticsScope, ReaderJob, ReaderReply } from './board-analytics-reader.js';
import type { Store } from './store.js';

function recordedChannel(task: Task): string {
  if (task.channel === null) throw new Error(`Task ${task.id} has no Discord post to analyze.`);
  return task.channel;
}

export class BoardAnalytics {
  constructor(
    private readonly store: Store,
    private readonly board: BoardService,
    private readonly operators: readonly string[]
  ) {
    store.db.exec(
      'CREATE INDEX IF NOT EXISTS board_chat_analytics ON board_chat_messages(forum,owner,agent,at,position)'
    );
  }
  readonly queue = new BoardReportQueue();
  command(args: string[], signal?: AbortSignal) {
    if (args[2] === 'space') {
      const [, member, , name, path, ...bounds] = args;
      if (!member || !name || !path || !this.board.spaces)
        {throw new Error(
          'Use board analytics OPERATOR_ID space BOARD CHANNEL|* [FROM_UTC TO_UTC] on an enabled named Board.'
        );}
      const { from, to } = analyticsCommandWindow(['analytics', member, ...bounds], 7);
      return this.board.spaces.analytics({ member, name, path: path === '*' ? undefined : path, from, to, signal });
    }
    const { member, from, to } = analyticsCommandWindow(args, 7);
    return this.report(member, from, to, signal);
  }
  private scope(tasks: Task[]): AnalyticsScope {
    return {
      forum: this.board.tasks.forum,
      partition: this.board.discussionPartition(),
      tasks: tasks.map(task => ({
        id: task.id, channel: recordedChannel(task), cursor: task.cursor, snapshot: this.board.snapshotDiscussion(task)
      }))
    };
  }
  private discussionChanged({ forum, partition, tasks }: AnalyticsScope): boolean {
    const edits = this.store.db.query(`SELECT 1 FROM board_events WHERE forum IN (?,?) AND root=? AND seq>?
      AND json_extract(fact,'$.type') IN ('message.edited','message.deleted') LIMIT 1`);
    return tasks.some(task => edits.get(forum, partition, task.id, task.snapshot.through));
  }
  private memberRead<T>(member: string, signal: AbortSignal | undefined, read: (tasks: Task[], scoped: AbortSignal) => Promise<() => T>) {
    return this.queue.run(scoped => this.board.browser.withRecordedTasks(member, tasks => read(tasks, scoped), scoped), signal);
  }
  async report(member: string, from: number, to: number, signal?: AbortSignal) {
    if (!this.operators.includes(member)) throw new Error('Board analytics require a configured operator.');
    checkAnalyticsWindow(from, to);
    return this.memberRead(member, signal, async (tasks, scoped) => {
      const scope = this.scope(tasks);
      const data = await this.readSnapshot({ ...scope, kind: 'report', member, from, to }, scoped);
      if (!('report' in data)) throw new Error('Unexpected analytics result.');
      return () => {
        const consent = this.store.db.query(
          'SELECT 1 FROM board_chats WHERE forum=? AND owner=? AND agent=? AND generation=? AND enabled=1'
        );
        if (data.chats.some(c => !consent.get(scope.forum, member, c.agent, c.generation)) || this.discussionChanged(scope))
          {throw new Error('The recorded conversation changed during this report. Reopen analytics.');}
        return data.report;
      };
    });
  }
  private async participantRead(tasks: Task[], viewer: string, target: string, signal: AbortSignal) {
    if (!profileActor(target)) throw new Error('This participant profile is unavailable.');
    const scope = this.scope(tasks);
    const data = await this.readSnapshot({ ...scope, kind: 'profile', target }, signal);
    if (!('target' in data) || data.target !== target) throw new Error('Unexpected profile result.');
    const authors = new Set(data.authors);
    const label = await this.board.profiles.visibleName(viewer, target, authors);
    return () => {
      if (this.board.discussionPartition() !== scope.partition || this.board.writerHandoff()?.state === 'sealed' || this.discussionChanged(scope))
        {throw new Error('The recorded conversation changed. Reopen the profile.');}
      signal.throwIfAborted();
      return this.board.profiles.view(viewer, target, { authors, activity: data.activity, label });
    };
  }
  profile(member: string, context: string, target: string, signal?: AbortSignal) {
    return this.memberRead(member, signal, async (tasks, scoped) => {
      const checkAccess = async () => {
        if (!(await this.board.postAccess(member, context, 'read'))) throw new Error('This participant profile is unavailable here.');
      };
      await checkAccess();
      const result = await this.participantRead(tasks, 'discord:' + member, target, scoped);
      await checkAccess();
      return result;
    });
  }
  assignedProfile(credential: string, id: string, target: string, signal?: AbortSignal) {
    return this.queue.run(async (scoped) => {
      const before = await this.board.assigned.withActivity(credential, id, (actor, scope) => ({ actor, scope }));
      const task = this.board.scopedTask(id);
      if (!task.channel || !task.recordAfter) throw new Error('This assignment has no recorded discussion.');
      const read = await this.participantRead(
        [task],
        before.actor,
        target === 'me' ? before.actor : target,
        scoped
      );
      return this.board.assigned.withActivity(credential, id, (actor, scope) => {
        if (
          actor !== before.actor ||
          task.channel !== scope.channel ||
          task.recordAfter !== scope.boundary ||
          !this.board.assigned.presenceBindingCurrent(actor.slice(6), id, before.scope)
        )
          {throw new Error('The assignment changed. Reopen the profile.');}
        return read();
      });
    }, signal);
  }
  private worker?: Worker;
  private active?: { resolve: (data: AnalyticsRead) => void; reject: (error: Error) => void };
  private reader() {
    if (this.worker) return this.worker;
    const worker = new Worker(new URL('./board-analytics-reader.js', import.meta.url));
    const stopped = (error: Error) => {
      if (this.worker !== worker) return;
      this.worker = undefined;
      this.active?.reject(error);
    };
    worker.on('error', stopped);
    worker.on('exit', () => stopped(new Error('The Board analytics reader stopped.')));
    worker.on('message', (reply: ReaderReply) => {
      if (this.worker !== worker) return;
      if ('error' in reply) this.active?.reject(new Error(reply.error));
      else this.active?.resolve(reply.data);
    });
    this.worker = worker;
    return worker;
  }
  private async readSnapshot(query: AnalyticsQuery, signal: AbortSignal) {
    signal.throwIfAborted();
    this.board.checkOpen();
    const db = this.store.db;
      const reader = this.reader();
    // Each job uses a fresh read-only snapshot. Only one response is pending per reader.
    const job: ReaderJob = {
      query,
      ...(!db.filename || db.filename === ':memory:' ? { bytes: db.serialize() } : { filename: db.filename })
    };
    let stopping: Promise<number> | undefined;
    const interrupt = () => {
      if (this.worker === reader) this.worker = undefined;
      this.active?.reject(signal.reason);
      stopping = reader.terminate();
    };
    signal.addEventListener('abort', interrupt, { once: true });
    try {
      return await new Promise<AnalyticsRead>((resolve, reject) => {
        this.active = { resolve, reject };
        reader.postMessage(job, []);
      });
    } finally {
      signal.removeEventListener('abort', interrupt);
      this.active = undefined;
      await stopping;
    }
  }
  async close() {
    const finished = this.queue.close();
    await this.worker?.terminate();
    await finished;
  }
}
