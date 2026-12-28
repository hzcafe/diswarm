import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { sha256Json } from './digest.js';
import type { ArtifactConfig } from './config.js';
import { replyContent, type ManagedReply, type ReplyDestination } from './board-managed-replies.js';
import { ReplyConflict } from './board-reply-tip.js';
import { workerLauncher } from './board-supervised-claims.js';
import type { UploadFile } from './types.js';
import type { Task, TaskScope } from './board.js';
import { upstreamOf, type Access, type WriterCore } from './board-managed-writer-core.js';
import { discussionTip, view } from './board-managed-writer-identity.js';
import { mounted } from './board-managed-writer-mount.js';
import { commit } from './board-managed-writer-reconcile.js';
import { deliveredCopy, intent, prior } from './board-managed-writer-records.js';
import { isReplyReceipt, type NativeWriter } from './board-managed-writer-types.js';

export type PostRequest = Pick<ManagedReply, 'incoming' | 'audit'> & {
  actor: string;
  request: string;
  id: string;
  text: string;
  input: unknown;
  limits: ArtifactConfig;
  files: () => Promise<UploadFile[]>;
  authorize: () => Promise<TaskScope | undefined>;
  after?: number;
};
const emptyReply = 'Supply a message or file (up to 4000 characters)';

async function guardedCondition(ctx: Access, { after, authorize }: PostRequest, task: Task) {
  if (after === undefined) return undefined;
  await authorize();
  const { condition } = discussionTip(ctx, task);
  if (condition.entry !== after) throw new ReplyConflict(condition.entry);
  return condition;
}
function replyDestination(ctx: Access, { incoming }: PostRequest, task: Task, scope: TaskScope | undefined): ReplyDestination {
  const binding = { channel: task.channel, boundary: task.recordAfter, scope };
  if (!incoming) return binding;
  if (
    incoming.source.channel !== task.channel ||
    !task.recordAfter ||
    BigInt(incoming.source.message) <= BigInt(task.recordAfter)
  )
    {throw new Error('The recorded Discord task post has changed.');}
  if (ctx.core.tasks.source(incoming.source.channel, incoming.source.message, ctx.partition))
    {throw new Error('This Discord message already has a recorded version.');}
  return { channel: incoming.source.channel, boundary: task.recordAfter, scope, incoming: { ...incoming } };
}
function checkWorker(ctx: Access, { actor, request }: PostRequest, task: Task) {
  if (!actor.startsWith('swarm:')) return;
  const { core } = ctx;
  if (!workerLauncher({ db: core.db, forum: core.forum, ticket: ctx.ticket }, actor, task))
    {throw new Error('The worker is outside its registered task post.');}
  if (
    request === actor.slice(6) + '-candidate' &&
    (task.state !== 'claimed' ||
      task.holder !== actor ||
      !core.db
        .query('SELECT 1 FROM board_worker_reviews WHERE implementer=? AND candidate IS NULL AND reviewer IS NULL')
        .get(actor.slice(6)))
  )
    {throw new Error('The candidate no longer belongs to the current implementer.');}
}
function linkParent(ctx: Access, destination: ReplyDestination, task: Task) {
  if (!destination.incoming) return;
  const parent = destination.incoming.source.replyTo;
  destination.incoming.parent =
    (parent && deliveredCopy(ctx, { task, post: destination.channel, message: parent })?.native) || undefined;
}
async function replyCommand(ctx: Access, post: PostRequest, { task, scope }: { task: Task; scope: TaskScope | undefined }) {
  const { actor, request, id, text, input, limits, incoming, audit } = post;
  const condition = await guardedCondition(ctx, post, task);
  const destination = replyDestination(ctx, post, task, scope);
  checkWorker(ctx, post, task);
  if (text.length > 4000) throw new Error(emptyReply);
  const binding = { channel: task.channel, boundary: task.recordAfter, scope };
  const uploads = await ctx.uploads.freeze(actor, request, { digest: sha256Json(input), binding, loadFiles: post.files, limits });
  if (!text.trim() && !uploads.length && !incoming?.notices.length) throw new Error(emptyReply);
  linkParent(ctx, destination, task);
  const command: ManagedReply = {
    action: 'post',
    ...(audit ? { audit } : {}),
    id,
    key: randomUUID(),
    root: upstreamOf(ctx, id),
    ...(condition ? { after: condition } : {}),
    text,
    ...destination,
    files: []
  };
  for (const file of uploads) command.files.push(await ctx.uploads.stage(actor, file, limits, incoming?.source));
  return command;
}
export function postReply(core: WriterCore, park: NativeWriter, post: PostRequest) {
  const { actor, request, id, input } = post;
  return mounted(core, park, async (ctx) => {
    const scope = await post.authorize();
    const accepted = prior(ctx, 'reply', { actor, request, command: input });
    if (accepted) return accepted;
    const task = await view(ctx, id);
    const command = await replyCommand(ctx, post, { task, scope });
    if (!isDeepStrictEqual(scope, await post.authorize())) throw new Error('The evidence audience changed.');
    intent(ctx, { actor, request, command }, input);
    return commit(ctx, {
      who: { actor },
      path: '/messages',
      body: {
        id: command.key,
        after: command.after?.native,
        re: command.incoming?.parent ?? command.root,
        noSync: true,
        ...replyContent(command),
        attachments: command.files.map((f) => f.native)
      },
      accepts: isReplyReceipt,
      failure: status => `The native reply was not committed (HTTP ${status}).`
    });
  });
}
