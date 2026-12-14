import type { BoardService } from './board-service.js';
import type { Bridge } from './bridge.js';
import { taskLeaseSeconds, type Task } from './board.js';
import { compact } from './render.js';
import type { Binding } from './types.js';

/** The first message of a new forum topic, as Discord delivered it. */
export interface TopicStarter { post: string; message: string; author: string; name: string; text: string }
type Pickup = { post: string; task: string; epoch: number; input: string; renewed: number };
type Settled = 'complete' | 'fail' | 'release';

/** The board identity a topic's claim is held under. */
export const topicPrincipal = (post: string) => 'swarm:topic-' + post;
const renewEveryMs = taskLeaseSeconds * 1000 / 3;
const outcomes: Record<string, Settled> = { complete: 'complete', failed: 'fail', interrupted: 'release' };

/**
 * A new topic in the board forum is a board task that a persistent agent picks up: the bridge claims it with a lease,
 * forks the pickup session into the topic's post and passes the topic text to it as it was written. Replies in the post
 * continue that fork. The agent's harness decides everything else; this only routes and keeps the claim.
 */
export class TopicPickup {
  private timer?: ReturnType<typeof setInterval>;
  constructor(
    private bridge: Pick<Bridge, 'store' | 'serial' | 'submit' | 'runtimes'>,
    private board: Pick<BoardService, 'createTask' | 'workerControl' | 'inThread'>,
    private sessions: { base(): Binding | undefined; fork(base: Binding, post: string, title: string): Promise<Binding> },
    private clock: () => number = Date.now,
  ) {
    bridge.store.db.exec(`CREATE TABLE IF NOT EXISTS topic_pickups(post TEXT PRIMARY KEY, task TEXT NOT NULL, epoch INTEGER NOT NULL,
      input TEXT NOT NULL, renewed INTEGER NOT NULL)`);
  }
  start(): void { this.timer = setInterval(() => void this.settle().catch(error => console.error('Topic pickup:', error)), 30_000); }
  stop(): void { clearInterval(this.timer); }

  private row(post: string) {
    return this.bridge.store.db.query<Pickup, [string]>('SELECT * FROM topic_pickups WHERE post=?').get(post) ?? undefined;
  }

  /** Claim a new topic for the pickup session. Returns false for a post that is already a session or a task. */
  async pick(topic: TopicStarter): Promise<boolean> {
    const base = this.sessions.base();
    if (!base || !this.bridge.runtimes.canUse(base, topic.author) || !topic.text.trim()) return false;
    if (this.row(topic.post) || this.bridge.store.byChannel(topic.post) || this.board.inThread(topic.post)) return false;
    const created = await this.board.createTask('discord:' + topic.author, 'topic:' + topic.post,
      { action: 'create', channel: topic.post, recordAfter: topic.message, text: topic.text, needs: [] }, false);
    const claimed: Task = await this.board.workerControl(topicPrincipal(topic.post), 'topic-claim:' + topic.post, 'claim', created.id, created.epoch);
    this.bridge.store.db.query('INSERT INTO topic_pickups(post,task,epoch,input,renewed) VALUES (?,?,?,?,?)')
      .run(topic.post, claimed.id, claimed.epoch, topic.message, this.clock());
    await this.sessions.fork(base, topic.post, compact(topic.text.split('\n')[0] ?? topic.text, 80));
    await this.bridge.serial(() => this.bridge.submit(topic.post, topic.message, topic.author, topic.name, topic.text));
    return true;
  }

  /** Renew each held claim, and settle it with the agent's own answer once the topic's first turn ends. */
  async settle(): Promise<void> {
    for (const pickup of this.bridge.store.db.query<Pickup, []>('SELECT * FROM topic_pickups').all()) {
      const receipt = this.bridge.store.db.query<{ status: string }, [string]>('SELECT status FROM response_receipts WHERE responseKey=?')
        .get('harness-reply:' + pickup.input);
      const outcome = receipt && outcomes[receipt.status];
      const principal = topicPrincipal(pickup.post);
      if (outcome) {
        const answer = this.answer(pickup.input);
        await this.board.workerControl(principal, `topic-${outcome}:${pickup.post}`, outcome, pickup.task, pickup.epoch,
          outcome === 'release' ? undefined : compact(answer || `The agent's turn ${receipt.status}.`, 1800));
        this.bridge.store.db.query('DELETE FROM topic_pickups WHERE post=?').run(pickup.post);
      } else if (this.clock() - pickup.renewed >= renewEveryMs) {
        await this.board.workerControl(principal, `topic-renew:${pickup.post}:${this.clock()}`, 'renew', pickup.task, pickup.epoch);
        this.bridge.store.db.query('UPDATE topic_pickups SET renewed=? WHERE post=?').run(this.clock(), pickup.post);
      }
    }
  }
  private answer(input: string): string {
    const row = this.bridge.store.db.query<{ payload: string }, [string]>('SELECT payload FROM outbox WHERE key=?').get('harness-reply:' + input);
    const delivery: unknown = row && JSON.parse(row.payload);
    return delivery && typeof delivery === 'object' && 'content' in delivery && typeof delivery.content === 'string' ? delivery.content : '';
  }
}
