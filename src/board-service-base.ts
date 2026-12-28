import type { BoardAssignedWork } from './board-assigned-work.js';
import type { BoardDecisions, DecisionAccess } from './board-decisions.js';
import { BoardHealth } from './board-health.js';
import { historyPartition } from './board-managed-history.js';
import type { ManagedTaskWriter } from './board-managed-writer.js';
import { claimCredential } from './board-managed-writer.js';
import type { BoardMemberAccess } from './board-member-access.js';
import type { BoardNotes } from './board-notes.js';
import { refreshRecoveredCopy } from './board-recovered-files.js';
import { boardCard } from './board-service-card.js';
import type { BoardService } from './board-service.js';
import type { BoardSpaces } from './board-spaces.js';
import { sourceFenced, transferred, writerAvailable, writerHandoff } from './board-writer-park.js';
import type { BoardCommand, Task, TaskBoard } from './board.js';
import type { Config } from './config.js';
import type { Store } from './store.js';

export type ServiceConfig = Pick<
  Config,
  'artifacts' | 'projectRoots' | 'swarm' | 'boardNotes' | 'boardOperatorUserIds' | 'boardSpaces' | 'boardDirectMessages' | 'boardFileQuotaBytes' | 'boardRequireEnrollmentInvite'
> & Partial<Pick<Config, 'allowedUserIds'>>;

type Handoff = ReturnType<typeof writerHandoff>;
type NativeHandoff = Extract<NonNullable<Handoff>, { state: 'native' }>;

/** Writer state, change notification and lease scheduling shared by every layer of the Board service. */
export abstract class BoardServiceBase {
  abstract readonly tasks: TaskBoard;
  abstract readonly memberAccess: BoardMemberAccess;
  abstract readonly postAccess: DecisionAccess;
  abstract readonly decisions: BoardDecisions;
  abstract readonly assigned: BoardAssignedWork;
  notes?: BoardNotes;
  spaces?: BoardSpaces;
  readonly health = new BoardHealth();
  onNativeCard?: () => void;
  onMemberReinstated?: () => void;
  onWorkChanged?: () => void;
  runWork?: (credential: string, args: string[]) => Promise<unknown>;
  protected abstract readonly secret: string;
  protected abstract readonly managed: ManagedTaskWriter;
  protected timer?: ReturnType<typeof setTimeout>;
  protected deadline: number | null = null;
  protected server?: ReturnType<typeof Bun.serve>;
  protected readonly changed = new EventTarget();
  protected scopedWaiters = 0;
  protected readyWaiters = 0;
  protected readonly shutdown = new AbortController();
  protected notified = 0;

  constructor(
    protected readonly store: Store,
    protected readonly flush: () => void,
    protected readonly config?: ServiceConfig
  ) {}

  protected abstract service(): BoardService;
  writerHandoff() {
    return writerHandoff(this.store.db, this.tasks.forum);
  }
  protected activeNativeWriter() {
    const handoff = this.writerHandoff();
    if (handoff?.state === 'sealed') throw new Error('The native task writer is sealed for recovery.');
    return handoff?.state === 'native' ? handoff : undefined;
  }
  sourceFenced() {
    return sourceFenced(this.writerHandoff());
  }
  writerAvailable() {
    return writerAvailable(this.writerHandoff());
  }
  transferred() {
    return transferred(this.writerHandoff());
  }
  taskCard(task: Task, managed = false, draining = true) {
    return boardCard(this.tasks.forum, task, this.config?.swarm, { shareFiles: this.config?.artifacts?.enabled, managed, draining });
  }
  inThread(channel: string) {
    const park = this.writerHandoff();
    return (transferred(park) ? this.managed.views(park.ticket) : this.tasks).inThread(channel);
  }
  boundTask(id: string, channel: string, boundary: string | undefined) {
    const task = this.inThread(channel);
    return task?.id === id && task.recordAfter === boundary ? task : undefined;
  }
  protected taskViews() {
    const park = this.writerHandoff();
    return park?.state === 'native' ? this.managed.views(park.ticket) : this.tasks;
  }
  scopedTask(id: string) {
    return this.taskViews().get(id);
  }
  discussionPartition() {
    const park = this.writerHandoff();
    return park?.state === 'native' ? historyPartition(this.tasks.forum, park.ticket) : this.tasks.forum;
  }
  discussionSource(channel: string, message: string) {
    return this.tasks.source(channel, message, this.discussionPartition());
  }
  recordingTasks() {
    return this.taskViews().recording();
  }
  snapshotDiscussion(task: Task) {
    return this.tasks.snapshotDiscussion(task, this.discussionPartition());
  }
  discussionLines(
    id: string, channel: string, snapshot: ReturnType<TaskBoard['snapshotDiscussion']>, guidance?: ReadonlyMap<number, string>
  ) {
    return this.tasks.discussionLines(id, channel, snapshot, { partition: this.discussionPartition(), guidance });
  }
  checkOpen() {
    this.shutdown.signal.throwIfAborted();
  }
  act(actor: string, request: string, command: BoardCommand): Task {
    this.memberAccess.assertActor(actor);
    try {
      return this.tasks.execute(actor, request, command);
    } finally {
      this.updated();
    }
  }
  transaction<T>(work: () => T, leasesChanged = true): T {
    try {
      return this.store.db.transaction(work).immediate();
    } finally {
      this.updated(leasesChanged);
    }
  }
  protected credential(actor: string, id: string): string {
    return claimCredential(this.secret, actor, id);
  }
  protected nativeChanged(tasks: readonly Task[] = []) {
    if (this.shutdown.signal.aborted) return;
    this.schedule();
    this.changed.dispatchEvent(new Event('worker-progress'));
    if (tasks.length) this.changed.dispatchEvent(new Event('commit'));
    for (const task of tasks) this.changed.dispatchEvent(new Event('commit:' + task.id));
    for (const task of tasks) this.changed.dispatchEvent(new Event('managed:' + task.id));
    if (tasks.some((task) => task.state === 'ready')) this.changed.dispatchEvent(new Event('native-ready'));
    if (tasks.length) this.onWorkChanged?.();
    this.onNativeCard?.();
  }
  private nextDeadline(park: Handoff) {
    if (park?.state !== 'native') return this.tasks.nextDeadline();
    const { next } = this.managed.leases(park.ticket);
    return this.managed.status(park.ticket).requests ? Math.min(next ?? Infinity, Date.now() + 1000) : next;
  }
  private tickNative(park: NativeHandoff) {
    void this.managed.tick(park).then(
      () => this.nativeChanged(),
      (error: unknown) => {
        if (this.shutdown.signal.aborted) return;
        console.error('Native lease recovery:', error);
        this.timer = setTimeout(() => this.schedule(), 1000);
      }
    );
  }
  protected schedule(): void {
    if (this.shutdown.signal.aborted) return;
    const park = this.writerHandoff();
    const next = this.nextDeadline(park);
    if (next === this.deadline) return;
    clearTimeout(this.timer);
    this.deadline = next;
    if (next === null) return;
    this.timer = setTimeout(() => {
      this.deadline = null;
      if (park?.state === 'native') {
        this.tickNative(park);
        return;
      }
      this.tasks.expire();
      this.updated();
    }, Math.max(0, next - Date.now()));
  }
  unlink(channel: string): void {
    this.tasks.unlink(channel);
    this.updated();
  }
  removeMessage(channel: string, message: string): void {
    this.store.db
      .transaction(() => {
        this.tasks.removeMessage(channel, message);
        refreshRecoveredCopy(this.store.db, this.tasks.forum, { channel, message, remaining: [] });
      })
      .immediate();
    this.updated(false);
  }
  private announceCommits(latest: number) {
    const roots = this.scopedWaiters ? this.tasks.changedRoots(this.notified) : [];
    const owners = this.readyWaiters ? this.tasks.newlyReadyOwners(this.notified) : [];
    this.notified = latest;
    this.changed.dispatchEvent(new Event('commit'));
    for (const id of roots) this.changed.dispatchEvent(new Event(`commit:${id}`));
    for (const owner of owners) this.changed.dispatchEvent(new Event(`ready:${owner}`));
  }
  protected updated(leasesChanged = true): void {
    if (this.store.db.inTransaction) return;
    if (leasesChanged) {
      this.schedule();
      this.changed.dispatchEvent(new Event('worker-progress'));
    }
    const latest = this.tasks.lastSequence();
    if (latest === this.notified) return;
    this.announceCommits(latest);
    if (leasesChanged) this.onWorkChanged?.();
    this.flush();
  }
  spaceChanged(id: string) {
    this.spaces?.wakeWatchers(id);
    this.changed.dispatchEvent(new Event('space:' + id));
  }
  private async checkOnce<T>(keys: string[], aborted: AbortSignal, check: () => T | undefined | Promise<T | undefined>) {
    const wake = Promise.withResolvers<void>();
    const notify = () => wake.resolve();
    for (const key of keys) this.changed.addEventListener(key, notify);
    aborted.addEventListener('abort', notify);
    try {
      const value = await check();
      if (value !== undefined) return { value };
      aborted.throwIfAborted();
      await this.health.during('waits', () => wake.promise);
      return undefined;
    } finally {
      for (const key of keys) this.changed.removeEventListener(key, notify);
      aborted.removeEventListener('abort', notify);
    }
  }
  async watch<T>(keys: string[], signal: AbortSignal, check: () => T | undefined | Promise<T | undefined>): Promise<T> {
    const aborted = AbortSignal.any([signal, this.shutdown.signal]);
    const ready = keys.some((key) => key.startsWith('ready:'));
    const scoped = keys.some((key) => key.startsWith('commit:'));
    if (ready) this.readyWaiters++;
    if (scoped) this.scopedWaiters++;
    try {
      for (;;) {
        aborted.throwIfAborted();
        const found = await this.checkOnce(keys, aborted, check);
        if (found) return found.value;
      }
    } finally {
      if (ready) this.readyWaiters--;
      if (scoped) this.scopedWaiters--;
    }
  }
}
