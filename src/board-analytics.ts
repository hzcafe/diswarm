import type { Task } from './board.js';
import { profileActor } from './board-profiles.js';
import { BoardReportQueue } from './board-health.js';
import { Worker } from 'node:worker_threads';
import { analyticsCommandWindow, checkAnalyticsWindow } from './board-analytics-window.js';
import type { BoardService } from './board-service.js';
import type { AnalyticsQuery, AnalyticsRead, ReaderJob, ReaderReply } from './board-analytics-reader.js';
import type { Store } from './store.js';

export class BoardAnalytics {
  constructor(
    private store: Store,
    private board: BoardService,
    private operators: readonly string[]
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
        throw Error(
          'Use board analytics OPERATOR_ID space BOARD CHANNEL|* [FROM_UTC TO_UTC] on an enabled named Board.'
        );
      const { from, to } = analyticsCommandWindow(['analytics', member, ...bounds], 7);
      return this.board.spaces.analytics(member, name, path === '*' ? undefined : path, from, to, signal);
    }
    const { member, from, to } = analyticsCommandWindow(args, 7);
    return this.report(member, from, to, signal);
  }
  async report(member: string, from: number, to: number, signal?: AbortSignal) {
    if (!this.operators.includes(member)) throw Error('Board analytics require a configured operator.');
    checkAnalyticsWindow(from, to);
    return this.queue.run(
      (scoped) =>
        this.board.browser.withRecordedTasks(
          member,
          async (tasks) => {
            const db = this.store.db,
              forum = this.board.tasks.forum,
              partition = this.board.discussionPartition();
            const query: AnalyticsQuery = {
              forum,
              partition,
              member,
              from,
              to,
              tasks: tasks.map((t) => ({
                id: t.id,
                channel: t.channel!,
                recordAfter: t.recordAfter!,
                cursor: t.cursor,
                snapshot: this.board.snapshotDiscussion(t)
              }))
            };
            const data = await this.readSnapshot(query, scoped);
            if (!('report' in data)) throw Error('Unexpected analytics result.');
            return () => {
              const consent = db.query(
                'SELECT 1 FROM board_chats WHERE forum=? AND owner=? AND agent=? AND generation=? AND enabled=1'
              );
              const edits = db.query(`SELECT 1 FROM board_events WHERE forum IN (?,?) AND root=? AND seq>?
          AND json_extract(fact,'$.type') IN ('message.edited','message.deleted') LIMIT 1`);
              if (
                data.chats.some((c) => !consent.get(forum, member, c.agent, c.generation)) ||
                query.tasks.some((t) => edits.get(forum, partition, t.id, t.snapshot.through))
              )
                throw Error('The recorded conversation changed during this report. Reopen analytics.');
              return data.report;
            };
          },
          scoped
        ),
      signal
    );
  }
  private async participantRead(tasks: Task[], viewer: string, target: string, signal: AbortSignal) {
    if (!profileActor(target)) throw Error('This participant profile is unavailable.');
    const forum = this.board.tasks.forum,
      partition = this.board.discussionPartition();
    const query: AnalyticsQuery = {
      forum,
      partition,
      member: viewer,
      from: 0,
      to: Date.now(),
      participant: target,
      tasks: tasks.map((t) => ({
        id: t.id,
        channel: t.channel!,
        recordAfter: t.recordAfter!,
        cursor: t.cursor,
        snapshot: this.board.snapshotDiscussion(t)
      }))
    };
    const data = await this.readSnapshot(query, signal);
    if (!('target' in data) || data.target !== target) throw Error('Unexpected profile result.');
    const authors = new Set(data.authors);
    this.board.profiles.visible(viewer, target, authors);
    const labels = target.startsWith('discord:') ? await this.board.directoryNames('actor', target.slice(8)) : [];
    return () => {
      const edits = this.store.db.query(`SELECT 1 FROM board_events WHERE forum IN (?,?) AND root=? AND seq>?
        AND json_extract(fact,'$.type') IN ('message.edited','message.deleted') LIMIT 1`);
      if (
        this.board.discussionPartition() !== partition ||
        this.board.writerHandoff()?.state === 'sealed' ||
        query.tasks.some((t) => edits.get(forum, partition, t.id, t.snapshot.through))
      )
        throw Error('The recorded conversation changed. Reopen the profile.');
      signal.throwIfAborted();
      return this.board.profiles.view(viewer, target, authors, data.activity, labels[0]);
    };
  }
  profile(member: string, context: string, target: string, signal?: AbortSignal) {
    return this.queue.run(
      (scoped) =>
        this.board.browser.withRecordedTasks(
          member,
          async (tasks) => {
            if (!(await this.board.postAccess(member, context, 'read')))
              throw Error('This participant profile is unavailable here.');
            const result = await this.participantRead(tasks, 'discord:' + member, target, scoped);
            if (!(await this.board.postAccess(member, context, 'read')))
              throw Error('This participant profile is unavailable here.');
            return result;
          },
          scoped
        ),
      signal
    );
  }
  assignedProfile(credential: string, id: string, target: string, signal?: AbortSignal) {
    return this.queue.run(async (scoped) => {
      const before = await this.board.assigned.withActivity(credential, id, (actor, scope) => ({ actor, scope }));
      const task = this.board.scopedTask(id);
      if (!task.channel || !task.recordAfter) throw Error('This assignment has no recorded discussion.');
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
          throw Error('The assignment changed. Reopen the profile.');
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
    worker.on('exit', () => stopped(Error('The Board analytics reader stopped.')));
    worker.on('message', (reply: ReaderReply) => {
      if (this.worker !== worker) return;
      if ('error' in reply) this.active?.reject(Error(reply.error));
      else this.active?.resolve(reply.data);
    });
    this.worker = worker;
    return worker;
  }
  private async readSnapshot(query: AnalyticsQuery, signal: AbortSignal) {
    signal.throwIfAborted();
    this.board.checkOpen();
    const db = this.store.db,
      reader = this.reader();
    // Each job uses a fresh read-only snapshot. Only one response is pending per reader.
    const job: ReaderJob = {
      query,
      filename: db.filename,
      bytes: !db.filename || db.filename === ':memory:' ? db.serialize() : undefined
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
        reader.postMessage(job);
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
