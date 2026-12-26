import {
  authorBinding,
  checkCorrectionText,
  correctionInput,
  originalDelivery,
  RetryCorrection,
  settledFiles,
  UnavailableReply,
  type ReplySelection
} from './board-author-correction.js';
import type { AuthorCorrection } from './board-reply-revision.js';
import type { Task } from './board.js';
import { upstreamOf, verifyEvidence, type Access, type WriterCore } from './board-managed-writer-core.js';
import { mounted } from './board-managed-writer-mount.js';
import { commitRevision } from './board-managed-writer-reconcile.js';
import { prior } from './board-managed-writer-records.js';
import type { NativeWriter } from './board-managed-writer-types.js';

export type CorrectionRequest = {
  member: string;
  request: string;
  selection: ReplySelection;
  previous: number;
  text: string | null;
  authorize: () => Promise<void>;
};

export function readCorrection(core: WriterCore, park: NativeWriter, { member, selection, authorize }: Pick<CorrectionRequest, 'member' | 'selection'> & { authorize?: () => Promise<void> }) {
  return mounted(core, park, async (ctx) => {
    await authorize?.();
    const task = ctx.tasks.get(selection.task);
    return authorBinding(core.store, core.forum, ctx, { task, selection, actor: 'discord:' + member }).tip;
  });
}
export async function offersCorrection(core: WriterCore, park: NativeWriter, selection: ReplySelection, member: string) {
  core.schema();
  if (!originalDelivery(core.store, { forum: core.forum, ticket: park.ticket }, selection, member)) return false;
  try {
    return !(await readCorrection(core, park, { member, selection })).removed;
  } catch (error) {
    if (error instanceof UnavailableReply || error instanceof RetryCorrection) return false;
    throw error;
  }
}
function correctable(ctx: Access, { member, selection }: CorrectionRequest, task: Task) {
  return task.channel === selection.channel &&
    task.recordAfter === selection.boundary &&
    !!originalDelivery(ctx.core.store, { forum: ctx.core.forum, ticket: ctx.ticket }, selection, member);
}
function correctionCommand(ctx: Access, correction: CorrectionRequest, task: Task): AuthorCorrection {
  const { member, selection, previous, text } = correction;
  const bound = authorBinding(ctx.core.store, ctx.core.forum, ctx, { task, selection, actor: 'discord:' + member });
  if (bound.tip.removed) throw new Error('This reply was withdrawn.');
  if (previous !== bound.tip.revision)
    {throw new RetryCorrection('The reply changed. Review its current version before continuing.');}
  if (!bound.delivered)
    {throw new RetryCorrection('Wait for Discord to confirm the previous version of this reply.');}
  checkCorrectionText(text, bound.files);
  settledFiles(ctx.core.store, selection.channel, bound.message, bound.before);
  return {
    action: 'correct-reply',
    id: selection.task,
    root: upstreamOf(ctx, task.id),
    target: bound.target,
    revision: bound.revision,
    selection,
    previous,
    text,
    message: bound.message,
    files: bound.files
  };
}
export function correct(core: WriterCore, park: NativeWriter, correction: CorrectionRequest) {
  const { member, request, selection, previous, text, authorize } = correction;
  const actor = 'discord:' + member;
  const input = correctionInput(selection, previous, text);
  return mounted(core, park, async (ctx) => {
    await authorize();
    const task = ctx.tasks.get(selection.task);
    if (!correctable(ctx, correction, task)) throw new Error('This reply is unavailable for correction.');
    const accepted = prior(ctx, 'reply', { actor, request, command: input });
    if (accepted) return accepted;
    const command = correctionCommand(ctx, correction, task);
    await verifyEvidence(ctx, actor, command.files);
    await authorize();
    return commitRevision(ctx, command, { actor, request, input });
  });
}
