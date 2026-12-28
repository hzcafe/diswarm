import { nativeRequest } from './board-authority.js';
import { deliverExpiry, type Expiry } from './board-lease-clock.js';
import { journalChanges } from './board-managed-history.js';
import { nativeRevision, type Revision } from './board-reply-revision.js';
import { nativeLeaseEpoch } from './board-task-stage.js';
import type { Task } from './board.js';
import { mappingOf, present, type Access } from './board-managed-writer-core.js';
import { intent } from './board-managed-writer-records.js';
import { acceptCorrection, acceptDiscordEdit, acceptPost, acceptRemoval } from './board-managed-writer-accept-replies.js';
import { acceptAssignment, acceptCreation } from './board-managed-writer-accept-tasks.js';
import { acceptLifecycle } from './board-managed-writer-lifecycle.js';
import {
  isReplyReceipt,
  type Events,
  type ManagedCommand,
  type ManagedResponse,
  type Pending,
  type RequestKey
} from './board-managed-writer-types.js';

async function pendingEvents(ctx: Access, pending: Pending, command: ManagedCommand) {
  const read = () => journalChanges(ctx.journal, pending.boundary);
  let events = read();
  if (!events.length && command.action === 'expire') {
    await deliverExpiry(command, ctx.native.deliverTask);
    events = read();
    if (!events.length) throw new Error('The native lease timer has not expired its recorded claim.');
  }
  return events;
}
function acceptPending(ctx: Access, pending: Pending, command: Exclude<ManagedCommand, { action: 'discord-remove' }>, events: Events) {
  if (command.action === 'create') return acceptCreation(ctx, pending, command, events);
  if (command.action === 'correct-reply') return acceptCorrection(ctx, pending, command, events);
  if (command.action === 'discord-edit') return acceptDiscordEdit(ctx, pending, command, events);
  if (command.action === 'post') return acceptPost(ctx, pending, command, events);
  if (command.action === 'assign') return acceptAssignment(ctx, pending, command, events);
  return acceptLifecycle(ctx, pending, command, events);
}
export async function reconcile(ctx: Access): Promise<ManagedResponse | undefined> {
  const { core } = ctx;
  const pending = core.db
    .query<
      Pending,
      [string, string]
    >('SELECT actor,request,digest,command,boundary FROM board_managed_requests WHERE forum=? AND ticket=? AND response IS NULL')
    .get(core.forum, ctx.ticket);
  if (!pending) return undefined;
  const command: ManagedCommand = JSON.parse(pending.command);
  if (command.action === 'discord-remove') return acceptRemoval(ctx, pending, command);
  const [first, ...rest] = await pendingEvents(ctx, pending, command);
  if (!first) {
    core.db
      .query('DELETE FROM board_managed_requests WHERE forum=? AND ticket=? AND actor=? AND request=?')
      .run(core.forum, ctx.ticket, pending.actor, pending.request);
    return undefined;
  }
  return acceptPending(ctx, pending, command, [first, ...rest]);
}

export type Commit<R extends ManagedResponse> = {
  who: { actor: string; profile?: string };
  path: string;
  body: object;
  accepts: (receipt: ManagedResponse) => receipt is R;
  failure: (status: number) => string;
};
export async function commit<R extends ManagedResponse>(ctx: Access, { who, path, body, accepts, failure }: Commit<R>) {
  const response = await ctx.native.request(who.actor, path, nativeRequest(body, who.profile));
  const applied = await reconcile(ctx);
  if (!applied || !accepts(applied)) throw new Error(failure(response.status));
  return applied;
}
export function commitRevision(ctx: Access, command: Revision, { actor, request, input }: Omit<RequestKey, 'command'> & { input: unknown }) {
  intent(ctx, { actor, request, command }, input);
  const { action, body } = nativeRevision(actor, command);
  const label = command.action === 'correct-reply' ? 'author correction' : 'Discord edit';
  return commit(ctx, {
    who: { actor },
    path: `/messages/${command.target}/${action}`,
    body,
    accepts: isReplyReceipt,
    failure: status => `Native ${label} returned HTTP ${status}`
  });
}
export async function expireDue(ctx: Access) {
  const { core } = ctx;
  const rows = core.db
    .query<
      { view: string },
      [string, string, number]
    >("SELECT view FROM board_managed_views WHERE forum=? AND ticket=? AND json_extract(view,'$.until')<=? ORDER BY id")
    .all(core.forum, ctx.ticket, Date.now());
  for (const row of rows) {
    const task: Task = JSON.parse(row.view);
    const m = mappingOf(ctx, task.id);
    const command: Expiry = {
      action: 'expire',
      id: task.id,
      native: Number(m.upstream),
      epoch: nativeLeaseEpoch(m, task.epoch),
      at: present(task.until, 'The expiring lease has no deadline.')
    };
    const request = JSON.stringify([task.id, command.epoch, command.at]);
    core.db
      .transaction(() => {
        intent(ctx, { actor: 'board', request, command });
        core.db
          .query('INSERT INTO board_managed_alarms(forum,ticket,request,command) VALUES(?,?,?,?)')
          .run(core.forum, ctx.ticket, request, JSON.stringify(command));
      })
      .immediate();
    await reconcile(ctx);
  }
}
