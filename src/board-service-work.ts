import type { TaskFilter } from './board-labels.js';
import type { OwnerControl } from './board-managed-writer.js';
import { replyTip } from './board-reply-tip.js';
import { isLeaseAction } from './board-request.js';
import { BoardServiceBase } from './board-service-base.js';
import { workerLauncher } from './board-supervised-claims.js';
import type { BoardCommand, LeaseControl, ReviewCandidate, Task } from './board.js';
import { defaultArtifacts } from './config.js';
import type { UploadFile } from './types.js';

type Create = Extract<BoardCommand, { action: 'create' }>;
export type ReadyCaller = { actor: string } | { credential: string };
export interface WorkStep { action: string; id: string; epoch?: number | undefined; result?: string | undefined; review?: ReviewCandidate | undefined }
export interface ReadyRequest { request: string; from: string[]; wait: boolean; signal: AbortSignal; filter: TaskFilter }
// Labeled tuples keep the positional call shape that callers across the bridge, swarm and tests already use.
type CreateArgs = [actor: string, request: string, create: Create, claim?: boolean, guard?: () => Promise<void>];
type HistoryArgs = [member: string, channel: string, id?: string, boundary?: string, before?: number];
type WorkerPostArgs = [
  actor: string, request: string, input: unknown, id: string, text: string, files: () => Promise<UploadFile[]>, authorize?: () => Promise<void>
];
type ReserveArgs = [actor: string, request: string, id: string, epoch: number, record: (task: Task) => void, predecessor?: string];
type WorkArgs = [actor: string, request: string, action: string, id: string, epoch?: number, result?: string, review?: ReviewCandidate];
type ControlArgs = [
  actor: string, request: string, action: string, id: string, epoch?: number, result?: string,
  authorize?: () => Promise<void>, review?: ReviewCandidate
];
type ReadyArgs = [actor: string, request: string, owners: string[], id: string | undefined, filter: TaskFilter];
type LeaseArgs = [actor: string, id: string, epoch: number, signal: AbortSignal, authorize?: () => Promise<void>];
interface Review { id: string; epoch: number; predecessor?: string | undefined }

/** Task creation, lease control and admission, routed to the native writer once a handoff has moved the task records. */
export abstract class BoardServiceWork extends BoardServiceBase {
  async createTask(...[actor, request, create, claim = false, guard]: CreateArgs) {
    const park = this.activeNativeWriter();
    if (!park) {
      if (guard) await guard();
      return claim ? this.createClaimed(actor, request, create) : this.act(actor, request, create);
    }
    const { channel } = create;
    const authorize = channel
      ? async () => {
          if (!actor.startsWith('discord:') || !(await this.postAccess(actor.slice(8), channel, 'write')))
            {throw new Error('The task post is unavailable to its creator.');}
          await guard?.();
        }
      : undefined;
    return this.managed.create(park, { actor, request, input: create, claim, authorize });
  }
  async readTask(id: string) {
    const handoff = this.activeNativeWriter();
    return handoff ? this.managed.read(handoff, id) : this.tasks.get(id);
  }
  async history(after: number, id?: string, currentDiscussion = false, before?: number) {
    const park = this.activeNativeWriter();
    return park
      ? this.managed.history(park, { after, id, currentDiscussion, before })
      : this.tasks.events(after, id, { currentDiscussion, before });
  }
  async readReplyTip(id: string) {
    const park = this.activeNativeWriter();
    return park
      ? this.managed.replyTip(park, id)
      : replyTip(this.store.db, this.tasks.forum, this.tasks.get(id));
  }
  private historyTarget(channel: string, id?: string, boundary?: string) {
    const original = this.inThread(channel);
    if (!original?.recordAfter || (id && original.id !== id) || (boundary && original.recordAfter !== boundary))
      {throw new Error('Open history in its current task post.');}
    return { id: original.id, boundary: original.recordAfter };
  }
  async postHistory(...[member, channel, id, boundary, before = Number.MAX_SAFE_INTEGER]: HistoryArgs) {
    const original = this.historyTarget(channel, id, boundary);
    const check = async () => {
      if (!(await this.postAccess(member, channel, 'read'))) throw new Error('This task post is unavailable.');
      if (!this.boundTask(original.id, channel, original.boundary))
        {throw new Error('The task post changed. Open its history again.');}
    };
    await check();
    const rows = await this.history(0, original.id, true, before);
    await check();
    return { ...original, entries: rows.slice(0, 8), older: rows.length > 8 };
  }
  ownerControl(actor: string, request: string, command: OwnerControl, authorize?: () => Promise<void>) {
    return this.taskControl(actor, request, command, authorize);
  }
  private async taskControl(actor: string, request: string, command: OwnerControl | LeaseControl, authorize?: () => Promise<void>) {
    const handoff = this.activeNativeWriter();
    if (!handoff) {
      if (authorize) await authorize();
      return this.act(actor, request, command);
    }
    try {
      return await this.managed.control(handoff, { actor, request, command, authorize });
    } finally {
      this.schedule();
    }
  }
  async canDeliverManagedReply(id: string, event: string) {
    const park = this.writerHandoff();
    if (park?.state !== 'native') return false;
    const row = this.store.db
      .query<
        { actor: string },
        [string, string, string, string]
      >("SELECT actor FROM board_managed_requests WHERE forum=? AND ticket=? AND event=? AND json_extract(command,'$.id')=? AND json_extract(command,'$.action')='post'")
      .get(this.tasks.forum, park.ticket, event, id);
    if (!row) return false;
    return !row.actor.startsWith('swarm:') || this.workerCanPost(park.ticket, row.actor, id);
  }
  private async workerCanPost(ticket: string, actor: string, id: string) {
    const task = this.scopedTask(id);
    const member = workerLauncher({ db: this.store.db, forum: this.tasks.forum, ticket }, actor, task);
    return !!(member && task.channel && this.config?.swarm?.launcherUserIds.includes(member) &&
      await this.postAccess(member, task.channel, 'write'));
  }
  reserveNativeWorker(id: string, prepare: (task: Task, ticket: string, draining: boolean) => void) {
    const park = this.writerHandoff();
    if (park?.state !== 'native') throw new Error('The native task writer is unavailable.');
    return this.managed.reserve(park, id, prepare);
  }
  postWorker(...[actor, request, input, id, text, files, authorize]: WorkerPostArgs) {
    const park = this.writerHandoff();
    if (park?.state !== 'native') throw new Error('The native task writer is unavailable.');
    return this.managed.post(park, {
      actor, request, id, text, input, limits: this.config?.artifacts ?? defaultArtifacts, files, authorize: async () => {
        if (!(await this.workerCanPost(park.ticket, actor, id))) throw new Error('The launcher or original task post is unavailable.');
        await authorize?.();
        return undefined;
      }
    });
  }
  private reviewHandoff(request: string, { id, epoch, predecessor }: Review) {
    return predecessor !== undefined && request === predecessor + '-review' && Boolean(
      this.store.db
        .query(`
        SELECT 1 FROM board_workers w JOIN board_worker_reviews r ON r.implementer=w.id
        WHERE w.forum=? AND w.task=? AND w.epoch=? AND w.id=? AND w.stage='ended' AND r.reviewer IS NULL`)
        .get(this.tasks.forum, id, epoch, predecessor)
    );
  }
  reserveWorker(...[actor, request, id, epoch, record, predecessor]: ReserveArgs): void {
    const review = { id, epoch, predecessor };
    this.transaction(() => {
      // Only the already-admitted pair can replace its implementer with a reviewer during a drain.
      const handoff = this.reviewHandoff(request, review);
      if (predecessor !== undefined && !handoff) throw new Error('This review handoff is no longer active.');
      const task = this.tasks.execute(
        actor,
        request,
        { action: 'claim', id, token: this.credential(actor, id), expectedEpoch: epoch },
        handoff
      );
      record(task);
    });
  }
  private workCommand(actor: string, step: WorkStep): LeaseControl | Extract<BoardCommand, { action: 'unblock' }> {
    const { action, id, epoch, result, review } = step;
    const token = this.credential(actor, id);
    if (action === 'claim') return { action, id, token, expectedEpoch: epoch };
    if (epoch === undefined || !Number.isSafeInteger(epoch) || epoch < (action === 'unblock' ? 0 : 1))
      {throw new Error('Supply the epoch returned by claim');}
    if (action === 'unblock') return { action, id, epoch };
    if (!isLeaseAction(action))
      {throw new Error('Unknown task action');}
    return { action, id, epoch, token, result, review };
  }
  work(...[actor, request, action, id, epoch, result, review]: WorkArgs): Task {
    return this.act(actor, request, this.workCommand(actor, { action, id, epoch, result, review }));
  }
  async workerControl(...[actor, request, action, id, epoch, result, authorize, review]: ControlArgs) {
    const command = this.workCommand(actor, { action, id, epoch, result, review });
    return this.taskControl(actor, request, command, authorize);
  }
  async changeAdmission(actor: string, request: string, draining: boolean, expected?: number) {
    const park = this.writerHandoff();
    if (park?.state !== 'native') return this.admission(actor, request, draining, expected);
    const result = await this.managed.changeAdmission(park, { actor, request, draining, expected });
    this.changed.dispatchEvent(new Event('admission'));
    this.nativeChanged();
    return result;
  }
  admission(actor: string, request: string, draining: boolean, expected?: number) {
    this.checkOpen();
    if (this.sourceFenced()) throw new Error('The task writer is parked for handoff.');
    const previous = this.tasks.admission().revision;
    const receipt = this.tasks.setAdmission(actor, request, draining, expected);
    if (this.tasks.admission().revision !== previous) this.changed.dispatchEvent(new Event('admission'));
    return receipt;
  }
  createClaimed(actor: string, request: string, create: Create) {
    return this.transaction(() => this.tasks.createClaimed(actor, request, create, (id) => this.credential(actor, id)));
  }
  takeReady(...[actor, request, owners, id, filter]: ReadyArgs) {
    return this.tasks.claimReady({ actor, request }, { owners, credential: (task) => this.credential(actor, task), candidate: id, filter });
  }
  async watchLease(...[actor, id, epoch, signal, authorize]: LeaseArgs) {
    if (!Number.isSafeInteger(epoch) || epoch < 1) throw new Error('Supply the epoch returned by claim');
    return this.watch(['commit:' + id, 'managed:' + id, 'credential:' + actor], signal, async () => {
      await authorize?.();
      const task = await this.readTask(id);
      await authorize?.();
      return task.holder === actor && task.epoch === epoch && task.state === 'claimed'
        ? undefined
        : { state: task.state };
    });
  }
  async recordDiscordRemoval(task: Task, channel: string, message: string) {
    if (!this.boundTask(task.id, channel, task.recordAfter)) return undefined;
    const park = this.writerHandoff();
    if (park?.state === 'native') return this.managed.removeDiscord(park, task, message);
    if (this.sourceFenced()) return 'deferred' as const;
    this.removeMessage(channel, message);
    return undefined;
  }
  protected async wait(after: number, signal: AbortSignal, id?: string) {
    return this.watch([id ? 'commit:' + id : 'commit', 'writer-sealed'], signal, async () => {
      const page = await this.history(after, id);
      return page.length ? page : undefined;
    });
  }
}
