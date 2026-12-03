import type { BoardService } from './board-service.js';
import {
  authorDelivery,
  correctionInput,
  revisedDelivery,
  RetryCorrection,
  type ReplySelection
} from './board-author-correction.js';
import type { ManagedTaskWriter } from './board-managed-writer.js';
export { RetryCorrection, type ReplySelection } from './board-author-correction.js';
import { replyTip } from './board-reply-tip.js';
import { refreshRecoveredCopy } from './board-recovered-files.js';
import type { Store } from './store.js';
import type { Delivery, UploadedFile } from './types.js';

type Copy = {
  payload: string;
  message: string | null;
  pending: number;
  partial: number;
  blocked: number;
  failure: string | null;
};
const unavailable = () => new Error('This reply is unavailable for correction.');

export class BoardReplyCorrections {
  constructor(
    private store: Store,
    private board: BoardService,
    private managed: ManagedTaskWriter
  ) {}

  private original(member: string, selection: ReplySelection) {
    const { task, channel, boundary, entry } = selection;
    const forum = this.board.tasks.forum;
    const key = 'board-entry:' + forum + ':' + entry;
    const row = this.store.db
      .query<
        Copy,
        [string, string]
      >('SELECT payload,message,pending,partial,blocked,failure FROM outbox WHERE key=? AND channel=?')
      .get(key, channel);
    const delivery: Delivery | undefined = row && JSON.parse(row.payload);
    const ref = delivery?.boardTask;
    if (!row || !ref?.contributor || !delivery?.card || !authorDelivery(delivery, forum, selection, member)) return;
    // Detached recovery preserves the original managed delivery. Only its recovered
    // mapping authorizes the source writer to take over that specific Discord message.
    if (ref.managedReply) {
      const managed = ref.managedReply;
      if (
        managed.marker !== ref.contributor.marker ||
        managed.recordAfter !== boundary ||
        !this.store.db
          .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='board_native_discussion_copies'")
          .get() ||
        !this.store.db
          .query(
            `SELECT 1 FROM board_native_discussion_copies WHERE forum=? AND authority=? AND native=?
            AND task=? AND entry=? AND channel=? AND message=? AND boundary=? AND direction='outgoing'`
          )
          .get(forum, managed.origin, managed.native, task, entry, channel, row.message, boundary)
      )
        return;
    }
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
    const tip = replyTip(this.store.db, this.board.tasks.forum, task, this.board.tasks.forum, selection.entry);
    if (tip.actor !== 'discord:' + member || tip.entry !== selection.entry) throw unavailable();
    return { copy, task, tip };
  }

  async read(member: string, selection: ReplySelection) {
    await this.access(member, selection);
    const park = this.board.writerHandoff();
    if (park?.state === 'native')
      return this.managed.readCorrection(park, member, selection, () => this.access(member, selection));
    this.requireSourceWriter();
    return this.sourceReply(member, selection).tip;
  }

  async change(member: string, request: string, selection: ReplySelection, revision: number, text: string | null) {
    await this.access(member, selection);
    const actor = 'discord:' + member;
    const input = correctionInput(selection, revision, text);
    const park = this.board.writerHandoff();
    if (park?.state === 'native')
      return this.managed.correct(park, member, request, selection, revision, text, () =>
        this.access(member, selection)
      );
    return this.board.transaction(() => {
      const { copy, task, tip } = this.sourceReply(member, selection);
      return this.board.tasks.write(actor, request, input, () => {
        // A retransmitted interaction can read its committed receipt under either writer.
        // Only a new mutation needs the source writer.
        this.requireSourceWriter();
        if (tip.revision !== revision)
          throw new RetryCorrection('The reply changed. Review its current version before continuing.');
        if (tip.removed) throw new Error('This reply was withdrawn.');
        const { row, key, delivery } = copy;
        if (row.blocked || row.failure)
          throw new Error('Discord could not verify the previous delivery of this reply.');
        if (!row.message || row.pending || row.partial)
          throw new RetryCorrection('Wait for Discord to confirm the previous version of this reply.');
        if (text !== null && (text.length > 4000 || (!text.trim() && !delivery.artifacts?.length)))
          throw new Error('Supply a reply of up to 4000 characters.');
        const entry =
          text === null
            ? this.board.tasks.withdrawPublishedEntry(task, actor, tip.entry)
            : this.board.tasks.editPublishedEntry(
                task,
                actor,
                Date.now(),
                tip.entry,
                {
                  text,
                  files: delivery.artifacts,
                  replyTo: delivery.boardTask!.replyTo
                },
                true
              );
        if (text === null)
          refreshRecoveredCopy(this.store.db, this.board.tasks.forum, selection.channel, row.message, []);
        const previousFiles: UploadedFile[] = JSON.parse(
          this.store.getMeta('attachments:' + selection.channel + ':' + row.message) ?? '[]'
        );
        this.store.revise(key, revisedDelivery(delivery, entry, row.message, revision, previousFiles, text));
        return { seq: entry };
      });
    }, false);
  }
}
