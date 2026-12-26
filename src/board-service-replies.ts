import { randomBytes } from 'node:crypto';
import { readSharedFile, retainBoardFile } from './artifacts.js';
import type { ManagedTaskWriter } from './board-managed-writer.js';
import { publishNativeReply } from './board-publication.js';
import { readRecoveredFile, refreshRecoveredCopy } from './board-recovered-files.js';
import { BoardServiceWork } from './board-service-work.js';
import { isBoardReply, type BoardEntry, type Task, type TaskScope } from './board.js';
import { defaultArtifacts } from './config.js';
import { taskReplyCard } from './render.js';
import { sameNamedFile, type BoardAuditSource, type UploadFile } from './types.js';

export type ReplySource =
  | { audit: BoardAuditSource }
  | { owner: string; id: number }
  | { owner: string; recordAfter: string }
  | { actor: string; scope: TaskScope }
  | { publication: { origin: string; native: string; recordAfter: string; adoption: number } };

// Labeled tuples keep the positional call shape that callers across the bridge, swarm and tests already use.
type PostArgs = [actor: string, request: string, input: unknown, id: string, entry: BoardEntry, files?: UploadFile[], source?: ReplySource];
type DiscordReplyArgs = [
  actor: string, request: string, input: unknown, task: Task,
  entry: BoardEntry & { source: NonNullable<BoardEntry['source']> }, files: UploadFile[]
];
type LocalPostArgs = [actor: string, request: string, id: string, text: string, options?: LocalPost];
export interface LocalPost {
  path?: string | undefined;
  after?: number | undefined;
  withAccess?: <T>(work: () => T) => Promise<T>;
  scope?: () => TaskScope;
  audit?: BoardAuditSource | undefined;
}
export type RecoveredReader = { profile: string } | { credential: string } | { member: string };
export interface NativeReply { task: string; stage: string; writer: string; reply: string; revision?: string | undefined }

function stampReply(source: ReplySource, recordAfter: string, marker: string) {
  if ('audit' in source) return { audit: { ...source.audit, marker } };
  if ('id' in source) return { decision: { ...source, marker } };
  if ('recordAfter' in source) return { plan: { ...source, marker } };
  if ('scope' in source) return { assigned: { ...source, recordAfter, marker } };
  return { publication: { ...source.publication, marker } };
}

const contributor = (actor: string, entry: BoardEntry) =>
  entry.after !== undefined && /^discord:\d{1,20}$/.test(actor) ? actor.slice(8) : undefined;
const optionalNumber = (value?: string) => value === undefined ? undefined : Number(value);
const receiptPattern = /^\d{1,20}$/;
function checkAuditAuthor(actor: string, audit?: BoardAuditSource) {
  if (audit && actor !== 'discord:' + audit.member) throw new Error('Invalid audit author.');
}
function keptFiles(original: BoardEntry['files'] = [], latest: BoardEntry['files'] = []) {
  return original.filter(f => latest.some(other => sameNamedFile(other, f) && other.discordId === f.discordId))
    .map(({ name, size, hash }) => ({ name, size, hash }));
}

/** Replies, their evidence and their Discord copies, written to whichever task writer currently holds the post. */
export abstract class BoardServiceReplies extends BoardServiceWork {
  private latestRevision(id: string, entry: { source?: BoardEntry['source']; revises?: number | undefined }, seq: number, channel: string) {
    if (entry.source) {
      const latest = this.discussionSource(channel, entry.source.message);
      if (entry.source.channel !== channel || latest?.task !== id || latest.type === 'message.deleted') return undefined;
      return latest.seq;
    }
    const original = entry.revises ?? seq;
    const update = this.store.db.query<{ seq: number }, [string, string, string, number]>(
      "SELECT MAX(seq) AS seq FROM board_events WHERE forum IN (?,?) AND root=? AND json_extract(fact,'$.revises')=?"
    ).get(this.tasks.forum, this.discussionPartition(), id, original);
    return update?.seq ?? original;
  }
  private evidenceReplies(id: string, channel: string, seq: number) {
    const task = this.scopedTask(id);
    if (task.channel !== channel || seq <= this.snapshotDiscussion(task).after) return undefined;
    const scope = { task, partition: this.discussionPartition(), currentDiscussion: true };
    const entry = this.tasks.historyEntry(id, seq, scope);
    if (!entry || !isBoardReply(entry)) return undefined;
    const current = this.latestRevision(id, entry, seq, channel);
    if (current === undefined) return undefined;
    const latest = current === seq ? entry : this.tasks.historyEntry(id, current, scope);
    return latest && isBoardReply(latest) ? { entry, latest } : undefined;
  }
  decisionEvidence(id: string, channel: string, seq: number, includeFiles = false) {
    if (!Number.isSafeInteger(seq) || seq < 1) return undefined;
    const replies = this.evidenceReplies(id, channel, seq);
    if (!replies) return undefined;
    const { entry, latest } = replies;
    const message = entry.source?.message ?? this.store.messageId('board-entry:' + this.tasks.forum + ':' + (entry.revises ?? seq));
    return { seq, message, text: latest.text, ...(includeFiles ? { files: keptFiles(entry.files, latest.files) } : {}) };
  }
  async recordDiscordReply(...[actor, request, input, task, entry, files]: DiscordReplyArgs) {
    const park = this.writerHandoff();
    const mayRecord = () => this.memberAccess.messagePolicy(actor.slice(8), entry.source.message, entry.source.editedAt) === 'record';
    if (actor.startsWith('discord:') && !mayRecord()) return 'deferred' as const;
    if (park?.state !== 'native') return this.post(actor, request, input, task.id, entry, files);
    const authorize = async () => {
      if (
        !this.boundTask(task.id, entry.source.channel, task.recordAfter) ||
        !actor.startsWith('discord:') || !mayRecord() ||
        !(await this.postAccess(actor.slice(8), entry.source.channel, 'write')) || !mayRecord()
      )
        {throw new Error('The Discord contributor or task post is unavailable.');}
      return undefined;
    };
    if (entry.source.editedAt && this.discussionSource(entry.source.channel, entry.source.message))
      {return this.managed.editDiscord(park, { actor, request, input, id: task.id, entry, uploads: files, authorize });}
    return this.managed.post(park, {
      actor, request, id: task.id, text: entry.text, input, limits: this.config?.artifacts ?? defaultArtifacts,
      files: async () => files, authorize, incoming: { source: entry.source, notices: entry.notices ?? [] }
    });
  }
  private async firstCardDelivery(task: Task, key: readonly [string, string, string], attempted: boolean,
    first?: (task: Task, retry: boolean) => Promise<string>) {
    if (!first) throw new Error('The new task card needs its first delivery.');
    if (!task.owner.startsWith('discord:') || !task.channel || !(await this.postAccess(task.owner.slice(8), task.channel, 'write')))
      {throw new Error('The task post is unavailable to its creator.');}
    this.store.db.query('UPDATE board_managed_cards SET attempted=1 WHERE forum=? AND ticket=? AND id=?').run(...key);
    const message = await first(task, attempted);
    if (!receiptPattern.test(message) || task.recordAfter === undefined || BigInt(message) <= BigInt(task.recordAfter))
      {throw new Error('Invalid new task card receipt.');}
    return message;
  }
  async deliverNativeCards(
    edit: (task: Task, message: string) => Promise<void>,
    first?: (task: Task, retry: boolean) => Promise<string>,
    reply?: Parameters<ManagedTaskWriter['deliver']>[2]
  ) {
    const live = this.writerHandoff();
    if (live?.state !== 'native') return undefined;
    return this.managed.deliver(live, async (task) => {
      const key = [this.tasks.forum, live.ticket, task.id] as const;
      const receipt = this.store.db
        .query<{ message: string | null; attempted: number }, [string, string, string]>(
          'SELECT message,attempted FROM board_managed_cards WHERE forum=? AND ticket=? AND id=?')
        .get(...key);
      if (receipt && !receipt.message) {
        const message = await this.firstCardDelivery(task, key, !!receipt.attempted, first);
        const payload = this.taskCard(task, true, this.managed.admission(live.ticket).draining);
        this.store.db
          .query('UPDATE board_managed_cards SET message=?,payload=? WHERE forum=? AND ticket=? AND id=?')
          .run(message, JSON.stringify(payload), ...key);
        return;
      }
      const message = receipt?.message ?? this.store.messageId(`board:${this.tasks.forum}:${task.id}:${task.channel}`);
      if (!message || !receiptPattern.test(message)) throw new Error('Missing confirmed task card for ' + task.id);
      await edit(task, message);
    }, reply);
  }
  private enqueueReplyCard(actor: string, entry: BoardEntry, task: Task, at: { id: string; seq: number; key: string; source?: ReplySource | undefined }) {
    const { recordAfter, channel } = task;
    if (entry.source || !channel || !recordAfter) return;
    const { id, seq, key, source } = at;
    const member = contributor(actor, entry);
    const marker = source || member ? randomBytes(12).toString('hex') : '';
    this.store.enqueue(key, channel, taskReplyCard(actor, entry.text, entry.files, {
      forum: this.tasks.forum, id, state: task.state, entry: seq, scopedNonce: true,
      ...(member && { contributor: { member, recordAfter, marker } }),
      ...(source && stampReply(source, recordAfter, marker)),
      replyTo: entry.replyTo
    }));
  }
  post(...[actor, request, input, id, entry, files = [], source]: PostArgs) {
    this.shutdown.signal.throwIfAborted();
    const limits = this.config?.artifacts ?? defaultArtifacts;
    this.memberAccess.assertActor(actor);
    const receipt = this.tasks.post({ actor, request, input }, id, entry, (seq, task) => {
      const key = `board-entry:${this.tasks.forum}:${seq}`;
      const at = Date.now();
      for (const file of files) retainBoardFile(this.store, { id: key + ':' + file.hash, delivery: key, file, limits, at });
      if (entry.source?.editedAt) {
        refreshRecoveredCopy(this.store.db, this.tasks.forum, {
          channel: entry.source.channel, message: entry.source.message, remaining: entry.files ?? [], sourceIds: entry.source.attachmentIds
        });
      }
      this.enqueueReplyCard(actor, entry, task, { id, seq, key, source });
    });
    this.updated(false);
    return receipt;
  }
  private async readLocalFiles(path: string | undefined) {
    if (!path) return [];
    const limits = this.config?.artifacts ?? defaultArtifacts;
    if (!limits.enabled) throw new Error('File sharing is disabled');
    const roots = [...(this.config?.projectRoots ?? []), ...limits.roots];
    const { result: { artifact }, bytes } = await this.health.during('uploads',
      () => readSharedFile(path, roots, Math.min(limits.maxFileBytes, limits.maxTotalBytes)));
    return [{ ...artifact, data: bytes }];
  }
  private localSource(actor: string, options: LocalPost): ReplySource | undefined {
    if (options.audit) return { audit: options.audit };
    return options.scope ? { actor, scope: options.scope() } : undefined;
  }
  async postLocal(...[actor, request, id, text, options = {}]: LocalPostArgs) {
    const { path, after, withAccess = async (work) => work(), scope } = options;
    checkAuditAuthor(actor, options.audit);
    const transfer = this.activeNativeWriter();
    const readFiles = () => this.readLocalFiles(path);
    const condition = after === undefined ? {} : { after };
    const input = { action: 'post', id, text, path, ...condition };
    if (transfer) {
      return this.managed.post(transfer, {
        actor, request, id, text, input, limits: this.config?.artifacts ?? defaultArtifacts, files: readFiles,
        authorize: () => withAccess(() => scope?.()), after, audit: options.audit ? true : undefined
      });
    }
    const prior = await withAccess(() => {
      this.tasks.get(id);
      const saved = this.tasks.savedResponse({ actor, request }, input);
      const receipt: { seq: number } | undefined = saved === undefined ? undefined : JSON.parse(saved);
      return receipt ?? (path ? undefined : this.post(actor, request, input, id, { text, ...condition }, [], this.localSource(actor, options)));
    });
    if (prior) return prior;
    const files = await readFiles();
    const artifacts = files.map(({ data: _data, ...artifact }) => artifact);
    return withAccess(() =>
      this.post(actor, request, input, id, { text, ...condition, files: artifacts }, files, this.localSource(actor, options))
    );
  }
  async readEvidence(id: string, seq: number, hash: string, scoped = false) {
    const park = this.activeNativeWriter();
    return park
      ? this.managed.file(park, { id, seq, hash, scope: scoped })
      : this.evidence(id, seq, hash, scoped);
  }
  evidence(id: string, seq: number, hash: string, scoped = false): Buffer {
    this.tasks.checkEvidence(id, seq, hash, { scoped });
    const bytes = this.store.artifactBlob(hash);
    if (!bytes) throw new Error('The saved evidence has expired');
    return bytes;
  }
  private recoveredCaller(reader: { credential: string } | { member: string }) {
    if ('member' in reader) return { actor: 'discord:' + reader.member, member: reader.member };
    const pair = this.decisions.agentEnrollment(reader.credential);
    return { actor: 'agent:' + pair.agent, member: pair.owner };
  }
  async recoveredFile(origin: string, id: string, reader: RecoveredReader) {
    const { forum } = this.tasks;
    if ('profile' in reader) {
      const actor = `local:${process.getuid?.()}+${reader.profile}`;
      return readRecoveredFile(this.store.db, forum, { origin, id, actor, host: true });
    }
    const before = this.recoveredCaller(reader);
    if (!(await this.postAccess(before.member, forum, 'read'))) throw new Error('Recovered file unavailable.');
    const after = this.recoveredCaller(reader);
    if (before.actor !== after.actor || before.member !== after.member) throw new Error('Recovered file unavailable.');
    return readRecoveredFile(this.store.db, forum, { origin, id, actor: after.actor, host: false });
  }
  protected publishReply(actor: string, native: NativeReply) {
    const { task, stage, writer, reply, revision } = native;
    if (revision !== undefined && !/^[1-9]\d{0,14}$/.test(revision)) throw new Error('Select the current native revision.');
    return publishNativeReply(this.store, this.service(), {
      limits: this.config?.artifacts ?? defaultArtifacts, secret: this.secret,
      actor, task, stage, writer, native: reply, revision: optionalNumber(revision)
    });
  }
}
