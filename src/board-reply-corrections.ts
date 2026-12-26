import { authorDelivery, revisedDelivery, type AuthorDelivery } from './board-author-delivery.js';
import { hasTable } from './sqlite-columns.js';
import type { BoardService } from './board-service.js';
import {
  correctionInput,
  checkCorrectionText,
  RetryCorrection,
  type ReplySelection
} from './board-author-correction.js';
import type { ManagedTaskWriter } from './board-managed-writer.js';
export { RetryCorrection, type ReplySelection } from './board-author-correction.js';
import { replyTip } from './board-reply-tip.js';
import { refreshRecoveredCopy } from './board-recovered-files.js';
import { outboxDelivery, type Store } from './store.js';
import type { Delivery, UploadedFile } from './types.js';

const unavailable = () => new Error('This reply is unavailable for correction.');
export type CorrectionEdit = { revision: number; text: string | null };
type CopyRow = NonNullable<ReturnType<typeof outboxDelivery>>;

function confirmedMessage(row: CopyRow) {
  if (row.blocked || row.failure)
    {throw new Error('Discord could not verify the previous delivery of this reply.');}
  if (!row.message || row.pending || row.partial)
    {throw new RetryCorrection('Wait for Discord to confirm the previous version of this reply.');}
  return row.message;
}

export class BoardReplyCorrections {
  constructor(
    private readonly store: Store,
    private readonly board: BoardService,
    private readonly managed: ManagedTaskWriter
  ) {}

  // Detached recovery preserves the original managed delivery. Only its recovered
  // mapping authorizes the source writer to take over that specific Discord message.
  private recoveredMapping(delivery: AuthorDelivery, selection: ReplySelection, message: string | null) {
    const ref = delivery.boardTask;
    const managed = ref.managedReply;
    if (!managed) return true;
    const { task, channel, boundary, entry } = selection;
    return managed.marker === ref.contributor.marker &&
      managed.recordAfter === boundary &&
      hasTable(this.store.db, 'board_native_discussion_copies') &&
      !!this.store.db
        .query(
          `SELECT 1 FROM board_native_discussion_copies WHERE forum=? AND authority=? AND native=?
            AND task=? AND entry=? AND channel=? AND message=? AND boundary=? AND direction='outgoing'`
        )
        .get(this.board.tasks.forum, managed.origin, managed.native, task, entry, channel, message, boundary);
  }

  private original(member: string, selection: ReplySelection) {
    const { channel, entry } = selection;
    const forum = this.board.tasks.forum;
    const key = 'board-entry:' + forum + ':' + entry;
    const row = outboxDelivery(this.store.db, key, channel);
    if (!row) return undefined;
    const delivery: Delivery = JSON.parse(row.payload);
    if (!authorDelivery(delivery, forum, selection, member)) return undefined;
    if (!this.recoveredMapping(delivery, selection, row.message)) return undefined;
    return { key, row, delivery };
  }

  // Used only to offer controls beside an already authorized task history entry.
  offers(member: string, selection: ReplySelection) {
    const park = this.board.writerHandoff();
    if (park?.state === 'native') return this.managed.offersCorrection(park, selection, member);
    return !this.board.sourceFenced() && !!this.original(member, selection);
  }

  private async access(member: string, selection: ReplySelection) {
    if (!(await this.board.postAccess(member, selection.channel, 'write'))) throw unavailable();
  }

  private requireSourceWriter() {
    if (this.board.sourceFenced()) throw new Error('Reply corrections are unavailable during the writer transfer.');
  }

  private sourceReply(member: string, selection: ReplySelection) {
    this.board.checkOpen();
    const copy = this.original(member, selection);
    if (!copy) throw unavailable();
    const task = this.board.inThread(selection.channel);
    if (task?.id !== selection.task || task.recordAfter !== selection.boundary) throw unavailable();
    const tip = replyTip(this.store.db, this.board.tasks.forum, task, { selected: selection.entry });
    if (tip.actor !== 'discord:' + member || tip.entry !== selection.entry) throw unavailable();
    return { copy, task, tip };
  }

  async read(member: string, selection: ReplySelection) {
    await this.access(member, selection);
    const park = this.board.writerHandoff();
    if (park?.state === 'native')
      {return this.managed.readCorrection(park, member, selection, () => this.access(member, selection));}
    this.requireSourceWriter();
    return this.sourceReply(member, selection).tip;
  }

  async change(member: string, request: string, selection: ReplySelection, { revision, text }: CorrectionEdit) {
    await this.access(member, selection);
    const actor = 'discord:' + member;
    const input = correctionInput(selection, revision, text);
    const park = this.board.writerHandoff();
    if (park?.state === 'native')
      {return this.managed.correct(park, { member, request, selection, previous: revision, text, authorize: () =>
        this.access(member, selection)
      });}
    return this.board.transaction(() => {
      const { copy, task, tip } = this.sourceReply(member, selection);
      return this.board.tasks.write({ actor, request, input }, () => {
        // A retransmitted interaction can read its committed receipt under either writer.
        // Only a new mutation needs the source writer.
        this.requireSourceWriter();
        if (tip.revision !== revision)
          {throw new RetryCorrection('The reply changed. Review its current version before continuing.');}
        if (tip.removed) throw new Error('This reply was withdrawn.');
        const { row, key, delivery } = copy;
        const message = confirmedMessage(row);
        checkCorrectionText(text, delivery.artifacts);
        const edit = text === null ? null : {
          text, files: delivery.artifacts, replyTo: delivery.boardTask.replyTo, at: Date.now(), selected: true
        };
        const entry = this.board.tasks.revisePublishedEntry(task, actor, tip.entry, edit);
        if (text === null)
          {refreshRecoveredCopy(this.store.db, this.board.tasks.forum, { channel: selection.channel, message, remaining: [] });}
        const previousFiles: UploadedFile[] = JSON.parse(
          this.store.getMeta('attachments:' + selection.channel + ':' + message) ?? '[]'
        );
        this.store.revise(key, revisedDelivery(delivery, { entry, message, previous: revision, previousFiles, text }));
        return { seq: entry };
      });
    }, false);
  }
}
