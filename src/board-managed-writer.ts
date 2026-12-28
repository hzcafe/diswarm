import type { TaskFilter } from './board-labels.js';
import type { ReplySelection } from './board-author-correction.js';
import type { ReplySender } from './board-managed-reply-delivery.js';
import type { Task } from './board.js';
import { WriterCore } from './board-managed-writer-core.js';
import { discussionTip, view } from './board-managed-writer-identity.js';
import { mounted } from './board-managed-writer-mount.js';
import { createTask, type CreateRequest } from './board-managed-writer-create.js';
import { claimReady, control, type ControlCall, type ReadyRequest } from './board-managed-writer-control.js';
import { editDiscord, removeDiscord, type EditRequest } from './board-managed-writer-discord.js';
import { postReply, type PostRequest } from './board-managed-writer-post.js';
import { correct, offersCorrection, readCorrection, type CorrectionRequest } from './board-managed-writer-correct.js';
import {
  changeAdmission, deliverNext, evidenceFile, sealWriter, type AdmissionChange, type EvidenceRequest
} from './board-managed-writer-admin.js';
import type { NativeWriter, WriterOptions } from './board-managed-writer-types.js';

export { claimCredential, type ManagedCommand, type OwnerControl } from './board-managed-writer-types.js';
export type HistoryQuery = { after: number; id?: string; currentDiscussion?: boolean; before?: number };

export class ManagedTaskWriter {
  private readonly core: WriterCore;
  constructor(options: WriterOptions) {
    this.core = new WriterCore(options);
  }
  get forum() {
    return this.core.forum;
  }
  async close() {
    this.core.closed = true;
    await this.core.settled;
  }
  status(ticket: string) {
    return this.core.status(ticket);
  }
  admission(ticket: string) {
    return this.core.admission(ticket);
  }
  leases(ticket: string) {
    return this.core.leases(ticket);
  }
  views(ticket: string) {
    return this.core.views(ticket);
  }
  create(park: NativeWriter, request: CreateRequest) {
    return createTask(this.core, park, request);
  }
  tick(park: NativeWriter) {
    return mounted(this.core, park, async () => {});
  }
  replyTip(park: NativeWriter, id: string) {
    return mounted(this.core, park, async (ctx) => discussionTip(ctx, await view(ctx, id)).tip);
  }
  history(park: NativeWriter, { after, id, currentDiscussion = false, before }: HistoryQuery) {
    return mounted(this.core, park, async (ctx) =>
      this.core.tasks.events(after, id, { currentDiscussion, partition: ctx.partition, before, task: id ? ctx.tasks.get(id) : undefined })
    );
  }
  read(park: NativeWriter, id: string) {
    return mounted(this.core, park, (ctx) => view(ctx, id));
  }
  changeAdmission(park: NativeWriter, change: AdmissionChange) {
    return changeAdmission(this.core, park, change);
  }
  offersCorrection(park: NativeWriter, selection: ReplySelection, member: string) {
    return offersCorrection(this.core, park, selection, member);
  }
  readCorrection(park: NativeWriter, member: string, selection: ReplySelection, authorize?: () => Promise<void>) {
    return readCorrection(this.core, park, { member, selection, authorize });
  }
  correct(park: NativeWriter, correction: CorrectionRequest) {
    return correct(this.core, park, correction);
  }
  removeDiscord(park: NativeWriter, observed: Task, message: string) {
    return removeDiscord(this.core, park, observed, message);
  }
  editDiscord(park: NativeWriter, edit: EditRequest) {
    return editDiscord(this.core, park, edit);
  }
  post(park: NativeWriter, post: PostRequest) {
    return postReply(this.core, park, post);
  }
  file(park: NativeWriter, request: EvidenceRequest) {
    return evidenceFile(this.core, park, request);
  }
  deliver(park: NativeWriter, edit: (task: Task) => Promise<void>, reply?: ReplySender) {
    return deliverNext(this.core, park, edit, reply);
  }
  reserve(park: NativeWriter, id: string, prepare: (task: Task, ticket: string, draining: boolean) => void) {
    return mounted(this.core, park, async (ctx) => {
      const task = await view(ctx, id);
      this.core.db.transaction(() => prepare(task, ctx.ticket, this.core.admission(ctx.ticket).draining)).immediate();
    });
  }
  control(park: NativeWriter, call: ControlCall) {
    return control(this.core, park, call);
  }
  list(park: NativeWriter, after: number, filter: TaskFilter) {
    return mounted(this.core, park, async (ctx) => ctx.tasks.list(after, 100, filter));
  }
  ready(park: NativeWriter, request: ReadyRequest) {
    return claimReady(this.core, park, request);
  }
  seal(ticket: string) {
    return sealWriter(this.core, ticket);
  }
}
