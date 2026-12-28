import { assignedArguments, assignedTaskNames, isLeaseAction, isLeaseCommand } from './board-request.js';
import { boardFileResponse } from './board-file-transfer.js';
import { activityCommands } from './board-activity-controls.js';
import type { LabelCommand, TaskFilter } from './board-labels.js';
import { assignmentGrant, type Task, type TaskScope } from './board.js';
import type { BoardService } from './board-service.js';
import type { SearchQuery } from './board-search.js';

class AssignmentUnavailable extends Error {
  constructor() { super('This assignment or its original forum post is unavailable'); }
}
type Audience = {scope: TaskScope; owner: string; channel: string | null; boundary?: string};
export type AssignmentAudience = Audience & { revision?: number; held: boolean };
function sameAudience(a: Audience, b: Audience) {
  return a.owner === b.owner && a.channel === b.channel && a.boundary === b.boundary &&
    a.scope.task === b.scope.task && a.scope.channel === b.scope.channel && a.scope.recordAfter === b.scope.recordAfter;
}
export const assignedCommands = [...activityCommands, 'claim-ready', 'directory', 'search', 'notes', 'note-history', 'save-notes', ...assignedTaskNames];

type Access = BoardService['postAccess'];
interface Grant { token: string; actor: string; id: string; mode: 'read' | 'write'; leasesChanged?: boolean }
export interface AssignedRequest { signal: AbortSignal; edit: LabelCommand; path?: string; remove?: boolean; after?: number }
export interface Lookup { cursor?: string; signal?: AbortSignal }
export interface NotesBinding { channel: string; boundary: string; write: boolean }
interface Call extends AssignedRequest {
  token: string; actor: string; id: string; request: string; action: string; command: ReturnType<typeof assignedArguments>;
}

export class BoardAssignedWork {
  constructor(private readonly board: BoardService) {}

  private scope(actor: string, id: string) {
    let view:Task;
    try {view=this.board.scopedTask(id);} catch {throw new AssignmentUnavailable();}
    const { held, scope } = assignmentGrant(view, actor);
    if (!scope || !view.owner.startsWith('discord:') || (actor.startsWith('agent:') && this.board.agentAccess.isDisabled(actor.slice(6)))) throw new AssignmentUnavailable();
    if (!this.board.boundTask(scope.task, scope.channel, scope.recordAfter)) throw new AssignmentUnavailable();
    return { scope,owner:view.owner.slice(8),channel:view.channel,boundary:view.recordAfter,revision:held ? view.epoch : view.assignmentRevision,held };
  }

  private checkActor(token: string, actor: string) {
    if ('agent:' + this.board.decisions.agentIdentity(token) !== actor) throw new AssignmentUnavailable();
  }

  private async postAccess(audience: Audience, member: string, mode: 'read' | 'write', access = this.board.postAccess) {
    const channels = new Set([audience.scope.channel, ...(audience.channel ? [audience.channel] : [])]);
    for (const channel of channels) if (!(await access(member, channel, mode))) return false;
    return true;
  }

  // Repeat the local identity and binding checks after Discord's asynchronous audience check.
  private async authorized<T>({ token, actor, id, mode, leasesChanged = mode === 'write' }: Grant, apply: (audience: AssignmentAudience) => T) {
    const before = this.scope(actor,id);
    if (!(await this.postAccess(before, before.owner, mode))) throw new AssignmentUnavailable();
    this.board.checkOpen();
    return this.board.transaction(() => {
      this.checkActor(token, actor);
      const current = this.scope(actor,id);
      if (!sameAudience(before,current) || (mode === 'write' && (current.held !== before.held || current.revision !== before.revision)))
        {throw new AssignmentUnavailable();}
      return apply(current);
    },leasesChanged);
  }

  watchKeys(actor:string,id:string) {
    return [...new Set(['commit:'+id,'commit:'+this.scope(actor,id).scope.task,'credential:'+actor])];
  }
  private async read<T>(token: string, actor: string, id: string, load: () => Promise<T>) {
    const before = await this.authorized({ token, actor, id, mode: 'read' }, audience => audience);
    const value = await load();
    return this.authorized({ token, actor, id, mode: 'read' }, current => {
      if (!sameAudience(before, current)) throw new AssignmentUnavailable();
      return value;
    });
  }
  private history(token: string, actor: string, id: string, after: number) {
    return this.read(token, actor, id, () => this.board.history(after, id, true));
  }
  withActivity<T>(token: string, id: string, apply: (actor: string, audience: AssignmentAudience) => T) {
    const actor = 'agent:' + this.board.decisions.agentIdentity(token);
    return this.authorized({ token, actor, id, mode: 'read', leasesChanged: false }, audience => apply(actor, audience));
  }
  presenceBindingCurrent(agent: string, id: string, audience: AssignmentAudience) {
    try {
      const current = this.scope('agent:' + agent, id);
      return sameAudience(current, audience) && current.revision === audience.revision && current.held === audience.held;
    } catch (error) {
      if (error instanceof AssignmentUnavailable) return false;
      throw error;
    }
  }
  async canSeePresence(agent: string, id: string, audience: AssignmentAudience, { viewer, access = this.board.postAccess }: {
    viewer: string; access?: Access;
  }) {
    if (!this.presenceBindingCurrent(agent, id, audience)) return false;
    for (const member of new Set([audience.owner, viewer]))
      {if (!(await this.postAccess(audience, member, 'read', access))) return false;}
    this.board.checkOpen();
    return this.presenceBindingCurrent(agent, id, audience);
  }
  notePost(actor:string,id:string) {
    const current=this.scope(actor,id);
    if (!current.channel || !current.boundary) throw new AssignmentUnavailable();
    return {channel:current.channel,boundary:current.boundary};
  }
  async search(token:string,id:string,query:SearchQuery,{ cursor, signal }: Lookup = {}) {
    const actor='agent:'+this.board.decisions.agentIdentity(token);
    this.scope(actor,id);
    await this.board.browser.prepareSearch(signal);
    return this.authorized({ token, actor, id, mode: 'read', leasesChanged: false },()=>this.board.browser.searchLocal(actor,id,query,cursor));
  }
  async directory(token:string,id:string,text:string,{ cursor, signal }: Lookup = {}) {
    const actor='agent:'+this.board.decisions.agentIdentity(token);
    const guard=()=>this.authorized({ token, actor, id, mode: 'read', leasesChanged: false },()=>{});
    await guard();
    return this.board.browser.directory(actor,id,text,{cursor,guard,signal});
  }

  async checkNotes(token:string,actor:string,id:string,{ channel, boundary, write }: NotesBinding) {
    return this.authorized({ token, actor, id, mode: write?'write':'read', leasesChanged: false },()=>{
      const task=this.board.tasks.inThread(channel);
      if (task?.id!==id || task.recordAfter!==boundary) throw new AssignmentUnavailable();
    });
  }

  async canDeliver(actor: string, id: string, scope: TaskScope, boundary: string) {
    const check = () => {
      const current = this.scope(actor,id);
      if (current.boundary !== boundary || JSON.stringify(current.scope) !== JSON.stringify(scope)) throw new AssignmentUnavailable();
      return current;
    };
    try {
      const before = check();
      if (!before.channel || !(await this.postAccess(before, before.owner, 'write'))) return false;
      return JSON.stringify(check()) === JSON.stringify(before);
    } catch (error) { if (error instanceof AssignmentUnavailable) return false; throw error; }
  }

  private async next(token: string, actor: string, request: string, { signal, filter }: { signal: AbortSignal; filter: TaskFilter }) {
    this.board.transaction(() => this.board.tasks.expire());
    const owners = [actor];
    const receipt = () => {
      const saved = this.board.tasks.savedResponse({ actor, request }, this.board.tasks.claimInput(owners, filter));
      const task: Task | undefined = saved === undefined ? undefined : JSON.parse(saved);
      return task ? this.authorized({ token, actor, id: task.id, mode: 'write' }, () => task) : undefined;
    };
    const prior = receipt();
    if (prior) return prior;
    this.board.tasks.checkAdmission();
    for (const candidate of this.board.tasks.scan({ ...filter, assignee: actor }, 0, { actor, owners, rank: 0 })) {
      signal.throwIfAborted();
      try {
        const task = await this.authorized({ token, actor, id: candidate.id, mode: 'write' }, () => {
          signal.throwIfAborted();
          return this.board.takeReady({ actor, request, owners, id: candidate.id, filter });
        });
        if (task) return task.id === candidate.id ? task : this.authorized({ token, actor, id: task.id, mode: 'write' }, () => task);
      } catch (error) { if (!(error instanceof AssignmentUnavailable)) throw error; }
    }
    // A competing request may have won during the audience check. Recover its original receipt.
    return receipt();
  }

  readyQueue(token: string, from: string[], request: string, queue: { signal: AbortSignal; filter: TaskFilter }) {
    const actor = 'agent:' + this.board.decisions.agentIdentity(token);
    if (from.length) throw new Error('A credentialed worker claims its own assignments');
    const check = () => this.checkActor(token, actor);
    const assigned = {
      check,
      allows: async (id: string) => {
        check();
        try { await this.authorized({ token, actor, id, mode: 'write', leasesChanged: false }, () => {}); return true; }
        catch (error) { if (error instanceof AssignmentUnavailable) return false; throw error; }
      },
      next: () => this.next(token, actor, request, queue)
    };
    return { actor, assigned };
  }

  async handle(token: string, args: string[], request: string, options: AssignedRequest) {
    const actor = 'agent:'+this.board.decisions.agentIdentity(token);
    const [action = '', id] = args;
    const command = assignedArguments(args);
    const [verb, subject, arg] = command ?? [];
    if (action === 'wait') {
      if (verb !== 'wait' || !arg) throw new Error('An assigned agent must wait on one task');
      return this.board.watch([...this.watchKeys(actor, arg), 'writer-sealed'], options.signal, async () => {
        const page = await this.history(token, actor, arg, subject);
        return page.length ? page : undefined;
      });
    }
    if (!id) throw new AssignmentUnavailable();
    return this.route({ ...options, token, actor, id, request, action, command });
  }

  private grant({ token, actor, id }: Call, mode: Grant['mode'], leasesChanged?: boolean): Grant {
    return { token, actor, id, mode, leasesChanged };
  }

  private async route(call: Call) {
    const { token, actor, id, command } = call;
    const [verb, subject, arg] = command ?? [];
    if (verb === 'history') return this.history(token, actor, subject, arg);
    if (verb === 'watch-lease') {return this.board.watchLease({ actor, id: subject, epoch: arg, signal: call.signal,
      authorize: ()=>this.authorized(this.grant(call, 'read', false),()=>{}) });}
    if (this.board.transferred() && isLeaseAction(call.action)) return this.transferredLease(call);
    const remote = this.remoteRead(call);
    if (remote) return remote;
    if (verb === 'post') {
      const withAccess = <T,>(work:()=>T) => this.authorized(this.grant(call, 'write'),work);
      return this.board.postLocal({ actor, request: call.request, id: subject, text: arg, options: {
        path: call.path, after: call.after, withAccess, scope: () => this.scope(actor,id).scope
      } });
    }
    return this.local(call);
  }

  private remoteRead(call: Call) {
    const { token, actor, id, command } = call;
    const [verb, , arg, value] = command ?? [];
    if (verb === 'show' && this.board.transferred())
      {return this.read(token, actor, id, () => this.board.readTask(id));}
    if (verb === 'file' && this.board.transferred())
      {return this.read(token, actor, id, async () => boardFileResponse(await this.board.readEvidence(id, arg, value, true)));}
    if (verb === 'reply-tip')
      {return this.read(token, actor, id, () => this.board.readReplyTip(id));}
    return undefined;
  }

  private async transferredLease(call: Call) {
    const { actor, id, request, command } = call;
    if (!isLeaseCommand(command)) throw new Error('Invalid worker control.');
    const [leaseAction, taskId, epoch, result] = command;
    const access=()=>this.authorized(this.grant(call, 'write', false),()=>{});
    const before = await this.authorized(this.grant(call, 'write', false), audience => audience);
    const task=await this.board.workerControl({ actor, request, action: leaseAction, id: taskId, epoch, result, authorize: access });
    if(before.held && task.state!=='claimed' && task.assignee!==actor) {
      // This successful settlement ended the caller's access. Return only its own accepted result.
      if (!(await this.postAccess(before, before.owner, 'read'))) throw new AssignmentUnavailable();
      this.board.checkOpen();
      const original = this.board.boundTask(before.scope.task, before.scope.channel, before.scope.recordAfter);
      const current = this.board.scopedTask(id);
      this.checkActor(call.token, actor);
      if (!original || current.channel !== before.channel || current.recordAfter !== before.boundary)
        {throw new AssignmentUnavailable();}
      return task;
    }
    return this.authorized(this.grant(call, 'read', false),()=>task);
  }

  private local(call: Call) {
    const { action } = call;
    const read = ['reactions', 'labels', 'show', 'history', 'file'].includes(action);
    return this.authorized(this.grant(call, read ? 'read' : 'write', !read && action !== 'react'), () => {
      call.signal.throwIfAborted();
      return this.act(call);
    });
  }

  private act({ actor, request, id, edit, action, command, remove }: Call) {
    const { tasks } = this.board;
    const [verb, , arg, value] = command ?? [];
    if (['labels', 'label', 'react', 'reactions'].includes(action))
      {tasks.checkDiscussionEntry(tasks.get(id),edit.entry);}
    if (verb === 'reactions') return tasks.reactionGroups(actor,id,edit.entry,true);
    if (verb === 'react') return tasks.react({ actor, request }, id, { entry: edit.entry, emoji: arg, on: !remove, postScoped: true });
    if (verb === 'labels') return tasks.labels(id,edit.entry);
    if (verb === 'label') return tasks.label({ actor, request }, id, { entry: edit.entry, changes: edit.changes, expected: edit.expected });
    if (verb === 'show') return tasks.get(id);
    if (verb === 'file') return boardFileResponse(this.board.evidence(id, arg, value, true));
    if (isLeaseCommand(command)) {
      const [leaseAction, taskId, epoch, result] = command;
      return this.board.work({ actor, request, action: leaseAction, id: taskId, epoch, result });
    }
    throw new Error('Unknown assigned worker command');
  }
}
