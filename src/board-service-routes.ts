import type { BoardAnalytics } from './board-analytics.js';
import { boardFileResponse } from './board-file-transfer.js';
import { labelEdits, planLabels, type LabelCommand, type TaskFilter } from './board-labels.js';
import type { BoardListenerHistory } from './board-listener-history.js';
import type { BoardPlans } from './board-plans.js';
import { exportPublications, publicationReceipt } from './board-publication.js';
import {
  boardOptions, boardUsage, decisionCommands, expectedRevision, hostCommands, proposalOptions, type BoardRequest
} from './board-request.js';
import { BoardServiceReplies } from './board-service-replies.js';
import type { ReadyCaller, ReadyRequest } from './board-service-work.js';
import { transferred } from './board-writer-park.js';
import { hasTable } from './sqlite-columns.js';

export type HostRequest = {
  actor: string; request: string; body: BoardRequest; signal: AbortSignal;
  options: ReturnType<typeof boardOptions>; filter: TaskFilter; edit: LabelCommand;
};
const optionalNumber = (value?: string) => value === undefined ? undefined : Number(value);
function readyKeys({ native, credentialed, owners, actor }: { native: boolean; credentialed: boolean; owners: string[]; actor: string }) {
  const keys = native ? ['native-ready'] : owners.map(owner => 'ready:' + owner);
  return credentialed ? [...keys, 'credential:' + actor] : keys;
}
const ownerPattern = /^(discord:\d+|local:\d+\+[a-zA-Z0-9._-]{1,80})$/;

/** The host-only and enrolled-agent command tables, with the queue and admission reads they share. */
export abstract class BoardServiceRoutes extends BoardServiceReplies {
  abstract readonly plans: BoardPlans;
  abstract readonly analytics: BoardAnalytics;
  abstract readonly listenerHistory: BoardListenerHistory;

  async waitForDrain(revision: number, signal: AbortSignal) {
    return this.watch(['worker-progress', 'admission'], signal, async () => {
      const status = this.operations();
      if (status.revision !== revision || !status.draining)
        {throw new Error('This drain has been superseded. Refresh its status.');}
      return status.drained ? status : undefined;
    });
  }
  private claimedLeases(native: boolean, ticket: string) {
    if (native) return this.managed.leases(ticket);
    const leases = this.store.db
      .query<{ n: number; next: number | null }, [string]>(`
        SELECT COUNT(*) AS n, MIN(json_extract(view,'$.until')) AS next FROM board_tasks
        WHERE forum=? AND json_extract(view,'$.state')='claimed'`)
      .get(this.tasks.forum);
    return leases ?? { n: 0, next: null };
  }
  private activeWorkers() {
    if (!hasTable(this.store.db, 'board_workers')) return [];
    return this.store.db
      .query<{ stage: string; n: number }, [string]>(
        "SELECT stage,COUNT(*) AS n FROM board_workers WHERE forum=? AND stage!='ended' GROUP BY stage ORDER BY stage")
      .all(this.tasks.forum);
  }
  private pendingDeliveries() {
    const deliveries = this.store.db
      .query<{ pending: number; blocked: number }, [string]>(`
        SELECT COUNT(*) FILTER (WHERE pending=1 AND blocked=0) AS pending, COUNT(*) FILTER (WHERE blocked=1) AS blocked
        FROM outbox WHERE COALESCE(json_extract(payload,'$.boardTask.forum'),json_extract(payload,'$.swarmRun.forum'))=?`)
      .get(this.tasks.forum);
    return deliveries ?? { pending: 0, blocked: 0 };
  }
  private writerStatus() {
    const handoff = this.writerHandoff();
    const native = transferred(handoff);
    const ticket = handoff?.ticket ?? '';
    const admission = native ? this.managed.admission(ticket) : this.tasks.admission();
    const writer = handoff ? { writer: handoff.state, generation: handoff.generation } : {};
    return { native, ticket, admission, writer };
  }
  operations() {
    return this.store.db
      .transaction(() => {
        const { native, ticket, admission, writer } = this.writerStatus();
        const leases = this.claimedLeases(native, ticket);
        const workers = this.activeWorkers();
        const deliveries = this.pendingDeliveries();
        const managed = native ? this.managed.status(ticket) : undefined;
        deliveries.pending += managed?.pendingReplies ?? 0;
        const idle = leases.n === 0 && workers.length === 0 && !managed?.requests;
        return {
          ...admission, ...writer, ...(managed ? { managed } : {}),
          activeClaims: leases.n, nextExpiry: leases.next, workers, deliveries,
          drained: admission.draining && idle
        };
      })
      .deferred();
  }
  private readyAccess(caller: ReadyCaller, { request, from, signal, filter }: ReadyRequest) {
    const { actor, assigned } = 'credential' in caller
      ? this.assigned.readyQueue(caller.credential, from, request, { signal, filter })
      : { actor: caller.actor, assigned: undefined };
    if (from.some(owner => !ownerPattern.test(owner)))
      {throw new Error('Use the exact task owner ID with --from');}
    return { actor, assigned, owners: [...new Set([actor, ...from])].toSorted() };
  }
  protected async claimReady(caller: ReadyCaller, ready: ReadyRequest) {
    const { request, wait, signal, filter } = ready;
    const { actor, assigned, owners } = this.readyAccess(caller, ready);
    const park = this.writerHandoff();
    if (park?.state === 'sealed') throw new Error('The native task writer is unavailable.');
    const native = park?.state === 'native' ? park : undefined;
    const poll = async () => {
      assigned?.check();
      if (native) {
        try {
          return await this.managed.ready(native, { actor, request, owners, filter, signal, access: assigned?.allows });
        } finally {
          this.schedule();
        }
      }
      if (assigned) return assigned.next();
      this.checkOpen();
      signal.throwIfAborted();
      try {
        return this.takeReady({ actor, request, owners, id: undefined, filter });
      } finally {
        this.updated();
      }
    };
    const keys = readyKeys({ native: !!native, credentialed: !!(native || assigned), owners, actor });
    const task = wait ? await this.watch([...keys, 'admission'], signal, poll) : await poll();
    if (!task) throw new Error(assigned ? 'No ready task assigned to this agent' : 'No ready task from the selected owners');
    return task;
  }
  private async admissionRequest({ actor, request, options, signal }: HostRequest, draining: boolean, raw?: string) {
    const expected = optionalNumber(raw);
    if (expected !== undefined && (!Number.isSafeInteger(expected) || expected < 0))
      {throw new Error('Supply the displayed admission revision.');}
    const receipt = await this.changeAdmission(actor, request, draining, expected);
    return options.waitForDrain ? this.waitForDrain(receipt.revision, signal) : { receipt, status: this.operations() };
  }
  private async sealNative(ticket: string) {
    const sealed = await this.managed.seal(ticket);
    this.changed.dispatchEvent(new Event('writer-sealed'));
    return sealed;
  }
  private listTasks(filter: TaskFilter, after: number) {
    const handoff = this.activeNativeWriter();
    return handoff ? this.managed.list(handoff, after, filter) : this.tasks.list(after, 100, filter);
  }
  protected readonly decisionRoutes = decisionCommands<{ bearer: string; body: BoardRequest }>({
    'prepare-rotation': ({ bearer }, [id]) => this.decisions.prepareRotation(bearer, id),
    pair: ({ bearer }, [id, key]) => this.decisions.pair(bearer, id, key, this.config?.boardRequireEnrollmentInvite),
    decision: ({ bearer }, [task, key]) => this.decisions.proposal(bearer, task, key),
    propose: ({ bearer, body }, [task, key, title, ...choices]) =>
      this.decisions.proposal(bearer, task, key, { ...proposalOptions(body), title, choices })
  });
  protected readonly host = hostCommands<HostRequest>({
    'watch-lease': ({ actor, signal }, [id, epoch]) => this.watchLease({ actor, id, epoch, signal }),
    'seal-native': (_, [ticket]) => this.sealNative(ticket),
    'publish-reply': ({ actor }, [task, stage, writer, reply]) => this.publishReply(actor, { task, stage, writer, reply }),
    'publish-edit': ({ actor }, [task, stage, writer, reply, revision]) => this.publishReply(actor, { task, stage, writer, reply, revision }),
    'publication-receipts': (_, [subject]) => exportPublications(this.store, this.tasks.forum, subject),
    'publication-status': (_, [subject, key]) => {
      const receipt = publicationReceipt(this.store, this.tasks.forum, subject, key);
      if (!receipt) throw new Error('No matching native publication.');
      return receipt;
    },
    'recovery-map': (_, args) => this.tasks.recoveredRecord('task', ...args),
    'recovery-message': (_, args) => this.tasks.recoveredRecord('message', ...args),
    'recovery-receipt': (_, args) => this.tasks.recoveredRecord('receipt', ...args),
    analytics: ({ body, signal }) => this.analytics.command(body.args, signal),
    listeners: ({ body }) => this.listenerHistory.command(body.args),
    operations: () => this.operations(),
    resume: (ctx, [revision]) => this.admissionRequest(ctx, false, revision),
    drain: (ctx, [revision]) => this.admissionRequest(ctx, true, revision),
    plan: ({ actor, body }, [id]) => {
      if (body.plan === undefined) throw new Error(boardUsage);
      return this.plans.apply(actor, id, body.plan);
    },
    'plan-status': ({ actor }, [id]) => this.plans.receipt(actor, id),
    needs: ({ actor, request, body }, [id, ...needs]) =>
      this.act(actor, request, { action: 'needs', id, needs, expectedRevision: expectedRevision(body.version, 'prerequisites') }),
    hold: ({ actor, request, options }, [id, reason]) => this.act(actor, request, { action: 'hold', id, reason, kind: options.kind }),
    assign: ({ actor, request, body, options }, [id, assignee]) => {
      if (!!options.pool === (assignee !== undefined)) throw new Error(boardUsage);
      return this.ownerControl(actor, request, { action: 'assign', id, assignee: assignee ?? null,
        expectedRevision: expectedRevision(body.version, 'assignment') });
    },
    'reply-tip': (_, [id]) => this.readReplyTip(id),
    post: ({ actor, request, options }, [id, text]) => this.postLocal({ actor, request, id, text, options: { path: options.file, after: options.after } }),
    file: async (_, [id, entry, hash]) => boardFileResponse(await this.readEvidence(id, entry, hash)),
    list: ({ filter }, [after]) => this.listTasks(filter, after),
    reactions: ({ actor, edit }, [id]) => this.tasks.reactionGroups(actor, id, edit.entry),
    react: ({ actor, request, options, edit }, [id, emoji]) =>
      this.transaction(() => this.tasks.react({ actor, request }, id, { entry: edit.entry, emoji, on: !options.remove }), false),
    labels: ({ edit }, [id]) => this.tasks.labels(id, edit.entry),
    label: ({ actor, request, edit }, [id]) => this.transaction(() => this.tasks.label({ actor, request }, id, { entry: edit.entry, changes: edit.changes, expected: edit.expected })),
    show: (_, [id]) => this.readTask(id),
    history: (_, [id, after]) => this.history(after, id),
    wait: ({ signal }, [after, id]) => this.wait(after, signal, id),
    create: ({ actor, request, body, options }, [text, ...needs]) =>
      this.createTask({ actor, request, create: { action: 'create', text, needs, assignee: options.assignee,
        labels: body.labels === undefined ? undefined : planLabels(labelEdits(body.labels)) }, claim: !!options.createClaim }),
    cancel: ({ actor, request }, [id, reason]) => this.ownerControl(actor, request, { action: 'cancel', id, reason }),
    reopen: ({ actor, request }, [id]) => this.ownerControl(actor, request, { action: 'reopen', id }),
    unblock: ({ actor, request }, [id, epoch]) => this.workerControl({ actor, request, action: 'unblock', id, epoch })
  });
}
