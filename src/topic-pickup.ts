import type { BoardService } from './board-service.js';
import type { Bridge } from './bridge.js';
import { holdsLeaseAtEpoch, taskLeaseSeconds, taskText } from './board.js';
import { sha256Json } from './digest.js';
import { KeyedQueue } from './keyed-queue.js';
import { compact } from './render.js';
import { addColumns } from './sqlite-columns.js';
import type { Binding } from './types.js';

export interface TopicStarter { post: string; message: string; author: string; name: string; text: string }
type Pickup = {
  post: string; task: string; epoch: number; input: string; renewed: number;
  stage: 'create' | 'claim' | 'fork' | 'offer' | 'running'; origin: string | null; child: string | null;
};
type Sessions = {
  base(): Binding | undefined;
  fork(base: Binding, post: string, title: string): Promise<Binding>;
  tracksInput(threadId: string, inputId: string): boolean;
  starter(post: string): Promise<TopicStarter | undefined>;
};

export const topicPrincipal = (post: string) => 'swarm:topic-' + post;
const leaseMs = taskLeaseSeconds * 1000;
const outcomes = { complete: 'complete', failed: 'fail', interrupted: 'release' } as const;
const forkError = 'The Claude fork could not be confirmed. Check the post before retrying.';
const changed = 'The original topic, session or access changed before submission. Check the post before retrying.';

export class TopicPickup {
  private timer?: ReturnType<typeof setInterval>;
  private readonly posts = new KeyedQueue();
  private stopped = false;
  private readonly db;
  constructor(
    private readonly bridge: Pick<Bridge, 'store' | 'serial' | 'submit' | 'runtimes'>,
    private readonly board: Pick<BoardService, 'createTask' | 'workerControl' | 'inThread' | 'postAccess' | 'tasks'>,
    private readonly sessions: Sessions,
    private readonly clock: () => number = Date.now,
  ) {
    this.db = bridge.store.db;
    this.db.exec(`CREATE TABLE IF NOT EXISTS topic_pickups(post TEXT PRIMARY KEY, task TEXT NOT NULL, epoch INTEGER NOT NULL,
      input TEXT NOT NULL, renewed INTEGER NOT NULL)`);
    addColumns(this.db, 'topic_pickups', { stage: "TEXT NOT NULL DEFAULT 'running'", origin: 'TEXT', child: 'TEXT' });
  }

  start(): void {
    if (this.timer || this.stopped) return;
    const check = () => void this.settle().catch(error => console.error('Topic pickup:', error));
    // The harness reconciles interrupted turns during synchronous bridge startup.
    queueMicrotask(check);
    this.timer = setInterval(check, 30_000);
  }
  async stop(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    await this.posts.settled();
  }

  private fingerprint(base: Binding, topic: TopicStarter) {
    return sha256Json([this.board.tasks.forum, base.threadId, base.cwd, base.model, base.reasoningEffort, topic.author, topic.post, topic.message, topic.text]);
  }
  private save(p: Pickup) {
    this.db.query('INSERT OR REPLACE INTO topic_pickups(post,task,epoch,input,renewed,stage,origin,child) VALUES (?,?,?,?,?,?,?,?)')
      .run(p.post, p.task, p.epoch, p.input, p.renewed, p.stage, p.origin, p.child);
  }
  private forget(p: Pickup) {
    this.db.transaction(() => {
      // A later chat message drains unsent inputs, even after another worker takes the lease.
      if (p.child) this.db.query("DELETE FROM inputs WHERE id=? AND threadId=? AND state='new'").run(p.input, p.child);
      this.db.query('DELETE FROM topic_pickups WHERE post=?').run(p.post);
    })();
  }
  private held(p: Pickup) {
    const task = this.board.inThread(p.post);
    return task?.id === p.task && task.recordAfter === p.input && holdsLeaseAtEpoch(task, topicPrincipal(p.post), p.epoch);
  }

  /** A reply can reach the gateway while the SDK is still creating the post's session. */
  afterStarter(post: string, receive: () => Promise<void>): Promise<void> {
    const waiting = () => this.db.query(`SELECT 1 FROM topic_pickups p LEFT JOIN inputs i ON i.id=p.input
      WHERE p.post=? AND (i.id IS NULL OR i.state='new')`).get(post);
    if (!this.posts.busy(post) && !waiting()) return receive();
    return this.posts.run(post, async () => {
      if (waiting()) throw new Error('The topic starter is pending. Discord history will retry this reply.');
      await receive();
    });
  }

  pick(topic: TopicStarter): Promise<boolean> {
    return this.posts.run(topic.post, async () => {
      const base = this.sessions.base();
      if (this.stopped || !base || !this.bridge.runtimes.canUse(base, topic.author) || !topic.text.trim()) return false;
      if (this.db.query('SELECT 1 FROM topic_pickups WHERE post=?').get(topic.post) ||
          this.bridge.store.byChannel(topic.post) || this.board.inThread(topic.post)) return false;
      taskText(topic.text);
      if (!await this.board.postAccess(topic.author, topic.post, 'write')) return false;
      const p: Pickup = { post: topic.post, task: '', epoch: 0, input: topic.message, renewed: this.clock(),
        stage: 'create', origin: this.fingerprint(base, topic), child: null };
      this.save(p);
      await this.launch(p, topic, base);
      return true;
    });
  }

  private async launch(p: Pickup, topic: TopicStarter, base: Binding) {
    if (p.stage === 'create') {
      const task = await this.board.createTask({ actor: 'discord:' + topic.author, request: 'topic:' + p.post,
        create: { action: 'create', channel: p.post, recordAfter: p.input, text: topic.text, needs: [] }, claim: false });
      p.task = task.id;
      p.epoch = task.epoch + 1;
      p.stage = 'claim';
      this.save(p);
    }
    if (p.stage === 'claim') {
      if (!await this.claim(p, topic.author)) return this.forget(p);
      if (this.bridge.store.byChannel(p.post)) return this.finish(p, 'fail', changed);
      await this.fork(p, topic, base);
    }
    await this.offer(p, topic, base);
  }

  private async claim(p: Pickup, author: string) {
    const task = this.board.inThread(p.post);
    if (task?.id !== p.task || task.recordAfter !== p.input || task.owner !== 'discord:' + author) return false;
    if (task.state === 'ready' && task.epoch === p.epoch - 1) {
      await this.board.workerControl({ actor: topicPrincipal(p.post), request: 'topic-claim:' + p.post, action: 'claim', id: task.id, epoch: task.epoch });
    }
    return this.held(p);
  }

  private async fork(p: Pickup, topic: TopicStarter, base: Binding) {
    // The SDK assigns the child ID. An interrupted fork has no caller-supplied key to replay.
    p.stage = 'fork';
    this.save(p);
    try {
      const fork = await this.sessions.fork(base, p.post, compact(topic.text.split('\n')[0] ?? topic.text, 80));
      p.child = fork.threadId;
    } catch (error) {
      await this.finish(p, 'fail', forkError);
      throw error;
    }
    p.stage = 'offer';
    this.save(p);
  }

  private async offer(p: Pickup, topic: TopicStarter, base: Binding) {
    if (!await this.board.postAccess(topic.author, p.post, 'write')) return this.finish(p, 'fail', changed);
    await this.bridge.serial(async () => {
      const fork = this.bridge.store.byChannel(p.post);
      if (!this.held(p)) return this.forget(p);
      if (!fork || fork.threadId !== p.child || fork.threadId === base.threadId ||
          !this.bridge.runtimes.canUse(fork, topic.author) || this.bridge.store.inputs(fork.threadId).length)
        {return this.finish(p, 'fail', changed);}
      await this.bridge.submit({ channelId: p.post, id: p.input, userId: topic.author, name: topic.name, text: topic.text });
      p.stage = 'running';
      this.save(p);
    });
  }

  async settle(): Promise<void> {
    if (this.stopped) return;
    const rows = this.db.query<{ post: string }, []>('SELECT post FROM topic_pickups').all();
    const results = await Promise.allSettled(rows.map(({ post }) => this.posts.run(post, async () => {
      const p = this.db.query<Pickup, [string]>('SELECT * FROM topic_pickups WHERE post=?').get(post);
      if (p && !this.stopped) await this.reconcile(p);
    })));
    const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
    if (errors.length) throw new AggregateError(errors, 'Could not reconcile some forum topics');
  }

  private async source(p: Pickup) {
    const topic = await this.sessions.starter(p.post);
    const base = this.sessions.base();
    if (!topic || !base || this.fingerprint(base, topic) !== p.origin || !this.bridge.runtimes.canUse(base, topic.author)
      || !await this.board.postAccess(topic.author, p.post, 'write')) return undefined;
    return { topic, base };
  }

  private async resume(p: Pickup) {
    if (this.clock() - p.renewed >= leaseMs) return this.finish(p, 'fail', 'Topic pickup timed out before submission.');
    const source = await this.source(p);
    if (!source) return this.finish(p, 'fail', changed);
    return this.launch(p, source.topic, source.base);
  }

  private async reconcile(p: Pickup) {
    if (p.stage === 'fork') return this.finish(p, 'fail', forkError);
    if (p.stage === 'create' || p.stage === 'claim') return this.resume(p);
    if (!this.held(p)) return this.forget(p);
    if (p.stage === 'offer' && !this.bridge.store.hasInput(p.input)) return this.resume(p);
    return this.follow(p);
  }

  private async follow(p: Pickup) {
    const input = this.bridge.store.inputPreparation(p.input);
    const fork = this.bridge.store.byChannel(p.post);
    if (!fork || !input || input.threadId !== fork.threadId || (p.child && p.child !== fork.threadId))
      {return this.finish(p, 'fail', 'No matching session input was found for the topic.');}
    if (input.state === 'new') return this.drain(p, fork);
    return this.observe(p, fork);
  }

  private async drain(p: Pickup, fork: Binding) {
    const owner = fork.harness?.owner;
    if (!owner || !this.bridge.runtimes.canUse(fork, owner) || !(await this.source(p)))
      {return this.finish(p, 'fail', changed);}
    await this.bridge.serial(async () => {
      if (this.held(p) && this.bridge.store.byChannel(p.post)?.threadId === fork.threadId)
        {await this.bridge.runtimes.require(fork, owner).drain(fork);}
    });
  }

  private async observe(p: Pickup, fork: Binding) {
    const key = 'harness-reply:' + p.input;
    const receipt = this.db.query<{ status: keyof typeof outcomes }, [string]>(
      "SELECT status FROM response_receipts WHERE responseKey=? AND status IN ('complete','failed','interrupted') ORDER BY rowid DESC LIMIT 1").get(key);
    if (receipt) {
      const answer = this.answer(key);
      return this.finish(p, outcomes[receipt.status], compact(answer || `The agent's turn ${receipt.status}.`, 1800));
    }
    if (!this.sessions.tracksInput(fork.threadId, p.input))
      {return this.finish(p, 'fail', 'Claude has no active turn or scheduled continuation. Check the session before retrying.');}
    if (this.clock() - p.renewed >= leaseMs / 3) {
      await this.board.workerControl({ actor: topicPrincipal(p.post), request: `topic-renew:${p.post}:${this.clock()}`, action: 'renew', id: p.task, epoch: p.epoch });
      p.renewed = this.clock();
      this.save(p);
    }
  }

  private async finish(p: Pickup, outcome: typeof outcomes[keyof typeof outcomes], result: string) {
    if (this.held(p)) {await this.board.workerControl({ actor: topicPrincipal(p.post), request: `topic-${outcome}:${p.post}`, action: outcome, id: p.task, epoch: p.epoch,
      result: outcome === 'release' ? undefined : result });}
    this.forget(p);
  }
  private answer(key: string): string {
    const row = this.db.query<{ payload: string }, [string]>('SELECT payload FROM outbox WHERE key=?').get(key);
    const delivery: unknown = row && JSON.parse(row.payload);
    return delivery && typeof delivery === 'object' && 'content' in delivery && typeof delivery.content === 'string' ? delivery.content : '';
  }
}
