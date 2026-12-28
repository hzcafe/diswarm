import { checkReplyTip } from './board-reply-tip.js';
import { BoardActivity } from './board-activity.js';
import type { Store } from './store.js';
import { checkExpectedLabels, changedLabels, type Labels, type LabelEdits, type TaskFilter } from './board-labels.js';
import type { ReactionChange } from './board-reactions.js';
import { reactionName } from './board-emoji.js';
import { applyCommand, type CommandHost } from './board-command.js';
import { TaskLog, type RequestInput, type RequestKey } from './board-task-log.js';
import {
  assignmentFact, holdsTaskLease, nextAdmission, taskEnded, visible,
  type BoardAdmission, type BoardCommand, type BoardEntry, type Task, type TaskScope, type View
} from './board-model.js';

export * from './board-model.js';
export { TaskViews, type PageRange, type ReadyQueue } from './board-task-views.js';
export type { HistoryScope, MessageTarget } from './board-history.js';
export { TaskLog, type HistoryOptions, type RequestInput, type RequestKey, type RestoredFact } from './board-task-log.js';

export type BoardOptions = { now?: () => number; ownsAgent?: (owner: string, id: string) => boolean };
export type ReactionRecord = { actor: string; change: ReactionChange; via: 'board' | 'gateway' | 'snapshot' };
export type ReactionEdit = { entry?: number; emoji: string; on: boolean; postScoped?: boolean };
export type LabelEdit = { entry?: number; changes: LabelEdits; expected: LabelEdits };
export type ReadyClaim = { owners: string[]; credential: (id: string) => string; candidate?: string; filter?: TaskFilter };
export type PlanStep = { text: string; needs: string[]; assignee?: string; origin?: TaskScope; labels?: Labels };

function checkPostSource(task: Task, source: BoardEntry['source']) {
  if (source && (source.channel !== task.channel || !task.recordAfter || BigInt(source.message) <= BigInt(task.recordAfter)))
    {throw new Error('This message is outside the recorded task conversation');}
}
const alreadyRecorded = (previous: { type: string; editedAt: number }, entry: BoardEntry) =>
  previous.type === 'message.deleted' || previous.editedAt >= (entry.source?.editedAt ?? 0);
const emptyEntry = (entry: BoardEntry) => !entry.text.trim() && !entry.files?.length && !entry.notices?.length;

export class TaskBoard extends TaskLog {
  readonly activity: BoardActivity;
  private readonly ownsAgent: (owner: string, id: string) => boolean;
  private readonly commands: CommandHost;
  constructor(store: Store, forum: string, private readonly publish: (task: Task, detachedPost?: string) => void,
    { now = Date.now, ownsAgent = () => false }: BoardOptions = {}) {
    super(store, forum, { now });
    this.ownsAgent = ownsAgent;
    this.activity = new BoardActivity(store, this, ownsAgent, now);
    this.commands = this.commandHost();
  }
  private commandHost(): CommandHost {
    return {
      forum: this.forum, db: this.store.db, activity: this.activity,
      now: () => this.now(), get: id => this.get(id), view: id => this.view(id), inThread: channel => this.inThread(channel),
      append: (id, actor, fact, previous) => this.append(id, actor, fact, previous),
      assign: (task, actor, target, origin) => this.assign(task, actor, target, origin),
      checkAdmission: () => this.checkAdmission(),
      checkAssignment: (task, actor, command) => this.checkAssignment(task, actor, command),
      publish: task => this.publish(task),
      readyDependents: (completed, read) => this.readyDependents(completed, read),
    };
  }

  removeMessage(channel: string, message: string): void {
    this.store.db
      .transaction(() => {
        const previous = this.source(channel, message);
        if (!previous || previous.type === 'message.deleted' || this.inThread(channel)?.id !== previous.task) return;
        this.activity.removed(previous.task, this.messageTarget(this.get(previous.task), previous.seq).seq);
        this.insert(previous.task, 'discord', { type: 'message.deleted', source: { channel, message } });
      })
      .immediate();
  }
  unlink(channel: string): void {
    this.store.db
      .transaction(() => {
        const linked = this.inThread(channel);
        if (!linked) return;
        this.publish(visible(this.append(linked.id, 'discord', { type: 'thread.unlinked' }, this.view(linked.id))), channel);
      })
      .immediate();
  }
  expire(): void {
    this.store.db
      .transaction(() => {
        const rows = this.store.db
          .query<{ view: string }, [string, number]>("SELECT view FROM board_tasks WHERE forum=? AND json_extract(view,'$.until')<=?")
          .all(this.forum, this.now());
        for (const row of rows) {
          const task: View = JSON.parse(row.view);
          this.publish(visible(this.append(task.id, 'board', { type: 'task.expired' }, task)));
        }
      })
      .immediate();
  }
  setAdmission(actor: string, request: string, draining: boolean, expected?: number): BoardAdmission {
    return this.write({ actor, request, input: { action: 'admission', draining, expected } }, () => {
      const current = this.admission();
      const admission = nextAdmission(current, { actor, draining, expected }, () => this.now());
      if (admission !== current) this.store.setMeta('board-admission:' + this.forum, JSON.stringify(admission));
      return admission;
    });
  }
  post(key: RequestInput, id: string, entry: BoardEntry, commit: (seq: number, task: Task) => void): { seq: number } {
    return this.write(key, () => {
      const { actor } = key;
      const task = this.get(id);
      if (entry.after !== undefined) checkReplyTip(this.store.db, this.forum, task, entry.after);
      checkPostSource(task, entry.source);
      const previous = entry.source && this.source(entry.source.channel, entry.source.message);
      if (entry.text.length > 4000 || (!previous && emptyEntry(entry)))
        {throw new Error('Supply a message or file (up to 4000 characters)');}
      if (previous && alreadyRecorded(previous, entry)) return { seq: previous.seq };
      const { seq } = this.insert(id, actor, { type: previous ? 'message.edited' : 'message.replied', ...entry });
      const target = previous ? this.messageTarget(task, seq) : { seq, author: actor };
      this.activity.posted(task, { entry: target.seq, seq, actor: target.author, text: entry.text, edit: Boolean(previous) });
      commit(seq, task);
      return { seq };
    });
  }
  revisePublishedEntry(task: Task, actor: string, original: number,
    edit: (Pick<BoardEntry, 'text' | 'files' | 'replyTo'> & { at: number; selected: boolean }) | null) {
    if (!this.store.db.inTransaction || !task.channel || this.messageTarget(task, original).author !== actor)
      {throw new Error(edit ? 'A published correction needs the original author and a recorded task.'
        : 'Withdrawal needs the original author and a recorded task.');}
    if (!edit) {
      this.activity.removed(task.id, original);
      return this.insert(task.id, actor, { type: 'message.deleted', revises: original }).seq;
    }
    const { text, files, replyTo, at, selected } = edit;
    const { seq } = this.insert(task.id, actor, {
      text, files, replyTo, type: 'message.edited', revises: original, ...(selected ? {} : { hostOnly: true as const })
    }, at);
    if (selected) this.activity.posted(task, { entry: original, seq, actor, text, edit: true });
    return seq;
  }
  private reactionEntry(id: string, entry: number | undefined, postScoped: boolean) {
    const task = this.get(id);
    const { seq, hostOnly } = this.messageTarget(task, entry);
    if (postScoped && hostOnly) throw new Error('This entry is outside the recorded discussion.');
    const currentPost =
      postScoped && task.channel && task.recordAfter
        ? { channel: task.channel, boundary: task.recordAfter, after: this.snapshotDiscussion(task).after }
        : undefined;
    if (currentPost && seq !== task.cursor && seq <= currentPost.after)
      {throw new Error('This entry is outside the recorded discussion.');}
    return { seq, currentPost };
  }
  reactionGroups(actor: string, id: string, entry?: number, postScoped = false) {
    const { seq, currentPost } = this.reactionEntry(id, entry, postScoped);
    return { entry: seq, reactions: this.reactions.groups(id, seq, actor, currentPost) };
  }
  recordReaction(id: string, entry: number, { actor, change, via }: ReactionRecord) {
    if (!this.store.db.inTransaction) throw new Error('Reaction updates require a transaction');
    if (this.reactions.has(id, entry, change) === change.on) return;
    const row = this.insert(id, actor, { type: 'message.reacted', entry, change, via });
    this.reactions.project(id, entry, change, row.seq);
    if (!JSON.parse(row.fact).hostOnly) this.activity.reaction(this.get(id), entry, row.seq, change);
  }
  react({ actor, request }: RequestKey, id: string, { entry, emoji: input, on, postScoped = false }: ReactionEdit) {
    const emoji = reactionName(input);
    return this.store.db
      .transaction(() => {
        const { seq, currentPost } = this.reactionEntry(id, entry, postScoped);
        const key = { actor, request, input: { action: 'react', id, entry: seq, emoji, on, boundary: currentPost?.boundary } };
        return this.write(key, () => {
          this.recordReaction(id, seq, { actor, change: { member: actor, emoji, on, kind: 'board', copy: '' }, via: 'board' });
          return { entry: seq, reactions: this.reactions.groups(id, seq, actor, currentPost) };
        });
      })
      .immediate();
  }
  labels(id: string, entry?: number): Labels {
    const task = this.get(id);
    const { seq } = this.messageTarget(task, entry);
    if (seq === task.cursor) return { ...task.labels, 'board.task': task.state };
    const rows = this.store.db
      .query<{ key: string; value: string }, [string, string, number]>('SELECT key,value FROM board_labels WHERE forum=? AND root=? AND entry=? ORDER BY key')
      .all(this.forum, id, seq);
    return Object.fromEntries(rows.map((row) => [row.key, row.value]));
  }
  label({ actor, request }: RequestKey, id: string, { entry, changes, expected }: LabelEdit) {
    return this.store.db
      .transaction(() => {
        const task = this.view(id);
        const target = this.messageTarget(task, entry);
        if (task.owner !== actor && target.author !== actor && !holdsTaskLease(task, actor, this.now()))
          {throw new Error('Only the creator, message author or current holder can change these labels');}
        return this.write({ actor, request, input: { action: 'label', id, entry: target.seq, changes, expected } }, () => {
          const previous = this.labels(id, target.seq);
          if (!Object.keys(changes).length) throw new Error('Supply a label to set or unset');
          checkExpectedLabels(previous, expected);
          const result = changedLabels(previous, changes);
          const updated = Object.fromEntries(Object.entries(changes).filter(([k, v]) => (previous[k] ?? null) !== v));
          if (Object.keys(updated).length) {
            const view = this.append(id, actor, { type: 'message.labeled', entry: target.seq, changes: updated }, task);
            if (target.seq === task.cursor) this.publish(visible(view));
          }
          return { entry: target.seq, labels: result };
        });
      })
      .immediate();
  }
  execute(actor: string, request: string, command: BoardCommand, pairedHandoff = false): Task {
    this.expire();
    const legacy =
      (command.action === 'create' || command.action === 'link') && command.recordAfter === request
        ? { ...command, recordAfter: undefined }
        : undefined;
    return this.write({ actor, request, input: command, legacyInput: legacy }, () => {
      const task = visible(applyCommand(this.commands, actor, command, { pairedHandoff }));
      this.publish(task);
      return task;
    });
  }
  createClaimed(actor: string, request: string, create: Extract<BoardCommand, { action: 'create' }>, credential: (id: string) => string) {
    return this.write({ actor, request, input: { ...create, claim: true } }, () => {
      const root = applyCommand(this.commands, actor, create);
      const task = visible(applyCommand(this.commands, actor, { action: 'claim', id: root.id, token: credential(root.id) }));
      this.publish(task);
      return task;
    });
  }
  claimInput(owners: string[], filter: TaskFilter = {}) {
    return Object.keys(filter).length ? { action: 'claim-ready', owners, filter } : { action: 'claim-ready', owners };
  }
  claimReady({ actor, request }: RequestKey, { owners, credential, candidate, filter = {} }: ReadyClaim): Task | undefined {
    this.expire();
    return this.write({ actor, request, input: this.claimInput(owners, filter) }, () => {
      this.checkAdmission();
      const id = this.page({ ...filter, state: 'ready' }, { after: 0, limit: 1, queue: { actor, owners, rank: 0 }, id: candidate })[0]?.id;
      if (!id) return undefined;
      const task = visible(applyCommand(this.commands, actor, { action: 'claim', id, token: credential(id) }));
      this.publish(task);
      return task;
    });
  }
  resolveAssignee(owner: string, target: string): string {
    const local = /^(local:\d+\+)[A-Za-z0-9._-]+$/.exec(owner)?.[1];
    if (local) {
      const profile = target.startsWith(local) ? target.slice(local.length) : target;
      if (/^[A-Za-z0-9._-]{1,80}$/.test(profile)) return local + profile;
    }
    if (owner.startsWith('discord:')) {
      if (target === owner || target === 'me') return owner;
      const id = target.replace(/^agent:/, '');
      if (this.ownsAgent(owner.slice(8), id)) return 'agent:' + id;
    }
    throw new Error('Choose a profile or exact agent ID belonging to the task owner');
  }
  createPlanTask(actor: string, { text, needs, assignee, origin, labels }: PlanStep): string {
    if (!this.store.db.inTransaction) throw new Error('Plan creation requires a batch transaction');
    return applyCommand(this.commands, actor, { action: 'create', text, needs, assignee, labels }, { origin }).id;
  }
  checkAssignment(task: Task, actor: string, command: Extract<BoardCommand, { action: 'assign' }>) {
    if (task.owner !== actor) throw new Error('Only the task creator can assign it');
    if (taskEnded(task.state)) throw new Error(`Task is ${task.state}`);
    if (command.expectedRevision !== undefined && command.expectedRevision !== (task.assignmentRevision ?? 0))
      {throw new Error('The assignment changed. Reopen the task to review it.');}
  }
  assignment(task: Task, target: string | null, origin?: TaskScope) {
    return assignmentFact(target === null ? null : this.resolveAssignee(task.owner, target), task, origin);
  }
  private assign(task: View, actor: string, target: string | null, origin?: TaskScope): View {
    const fact = this.assignment(task, target, origin);
    if (fact.assignee === (task.assignee ?? null) && JSON.stringify(fact.scope) === JSON.stringify(task.assignmentScope))
      {return task;}
    return this.append(task.id, actor, fact, task);
  }
  *readyDependents<T extends Task>(completed: string, read: (id: string) => T, partition = this.forum) {
    const rows = this.store.db.query<{ dependent: string }, [string, string, string]>(
      'SELECT dependent FROM board_needs WHERE forum IN (?,?) AND prerequisite=?'
    ).all(this.forum, partition, completed);
    for (const { dependent } of rows) {
      const task = read(dependent);
      if (task.state === 'waiting' && task.needs.every(id => id === completed || read(id).state === 'completed')) yield task;
    }
  }
}
