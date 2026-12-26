import { KeyedQueue, shareInFlight } from './keyed-queue.js';
import type { Message, PartialMessage, ThreadChannel } from 'discord.js';
import type { DiscordBoardReactions, ReactionAction, ReactionNotice } from './discord-reactions.js';
import type { BoardService } from './board-service.js';
import type { Task } from './board.js';
import type { Config } from './config.js';
import { discordNotFound, messagesAfter, MissingThreadError } from './chat.js';
import { retryDelay, type Store } from './store.js';
import { inboundAttachments, isRecordable, recordReply, replyEntry, replySource, type DownloadSlot } from './board-inbox-record.js';

type PendingMessage = { message: string; ticket: number | bigint };
type Repair = { again: boolean; work: Promise<void> };
type ScanRun = { task: Task; channel: string; boundary: string; writer: string; key: string; sourceKey: string };
type Submission = { writer: string; editedAt: number | undefined; previous: unknown };
// Read through a call: TypeScript otherwise keeps the reset value's narrowing across the awaits.
const rescanRequested = (scan: Repair) => scan.again;

export interface InboxDiscord {
  channel: (id: string) => Promise<ThreadChannel>;
  downloadSlot: DownloadSlot;
  reactions?: DiscordBoardReactions;
}

export class BoardInbox {
  private readonly lanes = new KeyedQueue();
  private readonly repairs = new Map<string, Repair>();
  private readonly scans = new Map<string, Promise<void>>();
  private readonly retries = new Map<string, { attempts: number; timer?: ReturnType<typeof setTimeout> }>();
  private stopped = false;
  private handoffGeneration: number;
  private readonly channel: InboxDiscord['channel'];
  private readonly downloadSlot: DownloadSlot;
  readonly reactions?: DiscordBoardReactions;
  constructor(
    private readonly board: BoardService,
    private readonly store: Store,
    private readonly config: Config,
    discord: InboxDiscord
  ) {
    this.channel = discord.channel;
    this.downloadSlot = discord.downloadSlot;
    this.reactions = discord.reactions;
    this.handoffGeneration = board.writerHandoff()?.generation ?? 0;
    store.db
      .exec(`CREATE TABLE IF NOT EXISTS board_pending_messages (forum TEXT, channel TEXT, boundary TEXT, message TEXT,
      PRIMARY KEY(forum,channel,boundary,message))`);
  }

  private queue(channel: string, work: () => Promise<void>): Promise<void> {
    return this.lanes.run(channel, async () => {
      if (!this.stopped) await work();
    });
  }
  private writer() {
    const handoff = this.board.writerHandoff();
    if (handoff?.state === 'native') return handoff.ticket;
    if (!handoff || handoff.state === 'released') return 'source';
    return undefined;
  }
  async retryPending() {
    const pending=this.store.db.query<{channel:string;boundary:string},[string]>('SELECT DISTINCT channel,boundary FROM board_pending_messages WHERE forum=?').all(this.board.tasks.forum);
    for(const row of pending) {
      const task=this.board.inThread(row.channel);
      if(task?.recordAfter===row.boundary) await this.scan(task);
    }
  }
  private remember(channel: string, boundary: string, message: string) {
    const ticket = this.store.db
      .query('INSERT OR REPLACE INTO board_pending_messages VALUES (?,?,?,?)')
      .run(this.board.tasks.forum, channel, boundary, message).lastInsertRowid;
    return { message, ticket };
  }
  private async settleMessage(
    task: Task, channel: string, { message, ticket }: PendingMessage, read?: () => Message | Promise<Message>
  ) {
    let current: Message | undefined;
    try {
      current = await read?.();
    } catch (error) {
      if (!discordNotFound(error, 10008)) throw error;
    }
    const result = current
      ? await this.record(task, current)
      : await this.board.recordDiscordRemoval(task, channel, message);
    if (result !== 'deferred')
      {this.store.db.query('DELETE FROM board_pending_messages WHERE rowid=? AND message=?').run(ticket, message);}
  }
  receive(msg: Message | PartialMessage): Promise<void> {
    if (msg.guildId !== this.config.guildId || msg.author?.bot || msg.webhookId ||
        (msg.author && !this.config.allowedUserIds.includes(msg.author.id))) return Promise.resolve();
    return this.observeMessage(msg.channelId, msg.id, () => msg.partial ? msg.fetch() : msg);
  }
  async observeRemovals(guild: string | undefined, channel: string, messages: readonly string[]) {
    if (guild !== this.config.guildId) return;
    await Promise.all(messages.map((message) => this.remove(channel, message)));
  }
  remove(channel: string, message: string): Promise<void> {
    return this.observeMessage(channel, message);
  }
  private observeMessage(channel: string, message: string, read?: () => Message | Promise<Message>): Promise<void> {
    const task = this.board.inThread(channel);
    if (this.stopped || !task?.recordAfter || BigInt(message) <= BigInt(task.recordAfter)) return Promise.resolve();
    const pending = this.remember(channel, task.recordAfter, message);
    if (!this.writer()) return Promise.resolve();
    return this.queue(channel, async () => {
      try {
        await this.settleMessage(task, channel, pending, read);
      } catch (error) {
        this.retry(task);
        throw error;
      }
    });
  }
  observeReaction(action: ReactionAction, data: ReactionNotice) {
    const reactions = this.reactions;
    if (!reactions || this.stopped || this.board.sourceFenced() || data.guild_id !== this.config.guildId)
      {return Promise.resolve();}
    const boundary = this.board.tasks.inThread(data.channel_id)?.recordAfter;
    if (!boundary || !/^\d+$/.test(data.message_id) || BigInt(data.message_id) <= BigInt(boundary)) return Promise.resolve();
    return this.queue(data.channel_id, async () => reactions.notice(action, data, boundary));
  }
  async projected(channel: string, message: string) {
    const task = this.board.tasks.inThread(channel);
    if (!this.reactions || !task?.recordAfter || this.stopped) return;
    try {
      await this.reactions.refresh(channel, message);
    } catch (error) {
      this.retry(task);
      throw error;
    }
  }
  private recoverTask(task: Task): Promise<void> {
    const channel = task.channel;
    if (!channel || !task.recordAfter || this.stopped) return Promise.resolve();
    const key = task.id + ':' + task.recordAfter;
    const existing = this.repairs.get(key);
    if (existing) {
      existing.again = true;
      return existing.work;
    }
    const scan = { again: false, work: Promise.resolve() };
    this.repairs.set(key, scan);
    scan.work = (async () => {
      do {
        scan.again = false;
        const current = this.board.inThread(channel);
        if (current?.id !== task.id || current.recordAfter !== task.recordAfter) break;
        await this.scan(task);
        if (this.board.sourceFenced()) continue;
        await this.reactions?.recover(task, async (message, at) => {
          const saved = this.board.tasks.source(channel, message);
          if (saved?.task !== task.id || saved.type === 'message.deleted' || saved.editedAt >= at) return;
          await this.queue(channel, async () => {
            if (this.board.tasks.inThread(channel)?.recordAfter !== task.recordAfter) return;
            const thread = await this.channel(channel);
            const fresh = await thread.messages.fetch({ message, force: true, cache: false });
            await this.record(task, fresh);
          });
        });
      } while (rescanRequested(scan) && !this.stopped);
      clearTimeout(this.retries.get(key)?.timer);
      this.retries.delete(key);
    })()
      .catch((error) => {
        this.retry(task);
        throw error;
      })
      .finally(() => this.repairs.delete(key));
    return scan.work;
  }
  private retry(task: Task): void {
    const channel = task.channel;
    if (this.stopped || !channel || this.board.inThread(channel)?.recordAfter !== task.recordAfter) return;
    const key = task.id + ':' + task.recordAfter;
    const repair = this.repairs.get(key);
    if (repair) repair.again = true;
    const retry = this.retries.get(key) ?? { attempts: 0 };
    if (retry.timer) return;
    retry.timer = setTimeout(() => {
      retry.timer = undefined;
      void this.recoverTask(task).catch((error) => console.error('Board history recovery:', error));
    }, retryDelay(retry.attempts++));
    this.retries.set(key, retry);
  }
  async checkHandoff(): Promise<void> {
    const state = this.board.writerHandoff();
    if (!state || state.generation === this.handoffGeneration) return;
    this.handoffGeneration = state.generation;
    if (state.state === 'released' || state.state === 'native') await this.catchUp();
  }
  async catchUp(): Promise<void> {
    if (!this.writer()) return;
    // Discord has no historical reaction cursor. Keep the reconnect read-back from filling its REST queue.
    const tasks = this.board.recordingTasks().values();
    const failures: unknown[] = [];
    const recover = async () => {
      for (const task of tasks) {
        if (this.stopped) return;
        try {
          await this.recoverTask(task);
        } catch (error) {
          failures.push(error);
        }
      }
    };
    await Promise.all([recover(), recover()]);
    if (failures.length) throw new AggregateError(failures, 'Task forum recovery failed');
  }
  scan(task: Task): Promise<void> {
    const channel = task.channel;
      const boundary = task.recordAfter;
    const writer = this.writer();
    if (!channel || !boundary || this.stopped || !writer) return Promise.resolve();
    const sourceKey = `board-inbox:${this.board.tasks.forum}:${channel}:${boundary}`;
    const key = writer === 'source' ? sourceKey : `native-${writer}:${sourceKey}`;
    const run = { task, channel, boundary, writer, key, sourceKey };
    return shareInFlight(this.scans, key, () => this.queue(channel, () => this.scanThread(run)));
  }
  private async scanThread(run: ScanRun) {
    try {
      const thread = await this.channel(run.channel);
      if (await this.settlePending(run, thread)) await this.scanHistory(run, thread);
    } catch (error) {
      const { channel, boundary } = run;
      if (
        !this.board.sourceFenced() &&
        error instanceof MissingThreadError &&
        this.board.tasks.inThread(channel)?.recordAfter === boundary
      )
        {this.board.unlink(channel);}
      else {
        this.retry(run.task);
        throw error;
      }
    }
  }
  private async settlePending({ task, channel, boundary, writer }: ScanRun, thread: ThreadChannel) {
    const pending = this.store.db
      .query<PendingMessage, [string, string, string]>('SELECT rowid AS ticket,message FROM board_pending_messages WHERE forum=? AND channel=? AND boundary=? ORDER BY length(message),message')
      .all(this.board.tasks.forum, channel, boundary);
    for (const observation of pending) {
      if (this.stopped || this.writer() !== writer) return false;
      await this.settleMessage(task, channel, observation, () =>
        thread.messages.fetch({ message: observation.message, force: true, cache: false }));
    }
    return true;
  }
  private async scanHistory({ task, channel, boundary, writer, key, sourceKey }: ScanRun, thread: ThreadChannel) {
    const cursor = this.store.getMeta(key) ?? this.store.getMeta(sourceKey) ?? boundary;
    const active = () => !this.stopped && this.writer() === writer;
    for await (const msg of messagesAfter(thread, cursor, {
      active: () => active() && this.board.inThread(channel)?.recordAfter === boundary
    })) {
      if (!active()) return;
      if ((await this.record(task, msg)) === 'deferred') this.remember(channel, boundary, msg.id);
      if (this.writer() !== writer) return;
      this.store.setMeta(key, msg.id);
    }
  }
  // Whether a message from a member is recorded now, later, or not at all.
  private async admission(msg: Message, writer: string, editedAt: number | undefined) {
    const policy=this.board.memberAccess.messagePolicy(msg.author.id,msg.id,editedAt);
    if(policy==='hold')return 'deferred';
    if(policy==='discard')return 'skip';
    const previous = this.board.discussionSource(msg.channelId, msg.id);
    if (previous && (previous.type === 'message.deleted' || previous.editedAt >= (editedAt ?? 0))) return 'skip';
    if (writer !== 'source') {
      const version = this.board.memberAccess.status(msg.author.id).version;
      if (!(await this.board.postAccess(msg.author.id, msg.channelId, 'write')))
        {return this.board.memberAccess.status(msg.author.id).version === version ? 'skip' : 'deferred';}
    }
    return { previous };
  }
  private async record(task: Task, msg: Message): Promise<'deferred' | undefined> {
    if (!isRecordable(msg, task, { config: this.config, forum: this.board.tasks.forum })) return undefined;
    const writer = this.writer();
    if (!writer) return 'deferred';
    if (this.board.inThread(msg.channelId)?.recordAfter !== task.recordAfter) return undefined;
    const editedAt = msg.editedTimestamp ?? undefined;
    const admitted = await this.admission(msg, writer, editedAt);
    if (admitted === 'deferred') return admitted;
    if (admitted === 'skip') return undefined;
    return this.submit(task, msg, { writer, editedAt, previous: admitted.previous });
  }
  private async submit(task: Task, msg: Message, { writer, editedAt, previous }: Submission) {
    const actor = `discord:${msg.author.id}`;
    const request = `discord-message:${msg.id}:${editedAt ?? 0}`;
    const source = replySource(msg, editedAt);
    const input = { action: 'discord-post', task: task.id, source };
    if (this.board.tasks.savedResponse({ actor, request }, input) !== undefined) return undefined;
    const { files, notices } = await inboundAttachments(msg, { writer, config: this.config, downloadSlot: this.downloadSlot });
    if (!previous && !msg.content.trim() && !files.length && !notices.length) return undefined;
    const entry = replyEntry(msg, source, { files, notices });
    if (this.writer() !== writer) return 'deferred';
    const result = await recordReply(this.board, { actor, request, input, task }, entry, files);
    return result === 'deferred' ? result : undefined;
  }
  async close(): Promise<void> {
    this.stopped = true;
    this.reactions?.close();
    for (const retry of this.retries.values()) clearTimeout(retry.timer);
    await Promise.allSettled([this.lanes.settled(), ...Array.from(this.repairs.values(), (scan) => scan.work)]);
  }
}
