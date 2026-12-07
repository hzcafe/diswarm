import { activityCommands } from './board-activity-controls.js';
import type { LabelCommand, TaskFilter } from './board-labels.js';
import type { Task, TaskScope } from './board.js';
import type { BoardService } from './board-service.js';
import type { Store } from './store.js';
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
export const assignedCommands = [...activityCommands,'directory','search','notes','note-history','save-notes','react','reactions','labels','label','show','history','wait','watch-lease','file','post','reply-tip','claim','claim-ready','renew','release','complete','ask','fail'];

export class BoardAssignedWork {
  constructor(private store: Store, private board: BoardService) {}

  private scope(actor: string, id: string) {
    let view:Task;
    try {view=this.board.scopedTask(id);} catch {throw new AssignmentUnavailable();}
    const held = view.state === 'claimed' && view.holder === actor && view.until! > Date.now();
    const scope = held ? view.leaseScope : view.assignee === actor ? view.assignmentScope : undefined;
    if (!scope || !view.owner.startsWith('discord:') || (actor.startsWith('agent:') && this.board.agentAccess.isDisabled(actor.slice(6)))) throw new AssignmentUnavailable();
    const origin = this.board.inThread(scope.channel);
    if (origin?.id !== scope.task || origin.recordAfter !== scope.recordAfter) throw new AssignmentUnavailable();
    return { scope,owner:view.owner.slice(8),channel:view.channel,boundary:view.recordAfter,revision:held ? view.epoch : view.assignmentRevision,held };
  }

  // Repeat the local identity and binding checks after Discord's asynchronous audience check.
  private async authorized<T>(token: string, actor: string, id: string, mode: 'read'|'write', apply: () => T, leasesChanged=mode==='write') {
    const before = this.scope(actor,id);
    const channels = new Set([before.scope.channel,...(before.channel ? [before.channel] : [])]);
    for (const channel of channels) if (!(await this.board.postAccess(before.owner, channel, mode))) throw new AssignmentUnavailable();
    this.board.checkOpen();
    return this.board.transaction(() => {
      if ('agent:'+this.board.decisions.agentIdentity(token) !== actor) throw new AssignmentUnavailable();
      const current = this.scope(actor,id);
      if (!sameAudience(before,current) || (mode === 'write' && (current.held !== before.held || current.revision !== before.revision)))
        throw new AssignmentUnavailable();
      return apply();
    },leasesChanged);
  }

  watchKeys(actor:string,id:string) {
    return [...new Set(['commit:'+id,'commit:'+this.scope(actor,id).scope.task,'credential:'+actor])];
  }
  private async history(token: string, actor: string, id: string, after: number) {
    const binding = await this.authorized(token, actor, id, 'read', () => this.scope(actor, id), false);
    const entries = await this.board.history(after, id, true);
    return this.authorized(
      token,
      actor,
      id,
      'read',
      () => {
        if (!sameAudience(this.scope(actor,id),binding)) throw new AssignmentUnavailable();
        return entries;
      },
      false
    );
  }
  withActivity<T>(token: string, id: string, apply: (actor: string, audience: AssignmentAudience) => T) {
    const actor = 'agent:' + this.board.decisions.agentIdentity(token);
    return this.authorized(token, actor, id, 'read', () => apply(actor, this.scope(actor, id)), false);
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
  async canSeePresence(agent: string, id: string, audience: AssignmentAudience, viewer: string, access = this.board.postAccess) {
    if (!this.presenceBindingCurrent(agent, id, audience)) return false;
    const channels = new Set([audience.scope.channel, ...(audience.channel ? [audience.channel] : [])]);
    for (const member of new Set([audience.owner, viewer])) {
      for (const channel of channels) if (!(await access(member, channel, 'read'))) return false;
    }
    this.board.checkOpen();
    return this.presenceBindingCurrent(agent, id, audience);
  }
  notePost(actor:string,id:string) {
    const current=this.scope(actor,id);
    if (!current.channel || !current.boundary) throw new AssignmentUnavailable();
    return {channel:current.channel,boundary:current.boundary};
  }
  async search(token:string,id:string,query:SearchQuery,cursor?:string,signal?:AbortSignal) {
    const actor='agent:'+this.board.decisions.agentIdentity(token);
    this.scope(actor,id);
    await this.board.browser.prepareSearch(signal);
    return this.authorized(token,actor,id,'read',()=>this.board.browser.searchLocal(actor,id,query,cursor),false);
  }
  async directory(token:string,id:string,text:string,cursor?:string,signal?:AbortSignal) {
    const actor='agent:'+this.board.decisions.agentIdentity(token);
    const guard=()=>this.authorized(token,actor,id,'read',()=>{},false);
    await guard();
    return this.board.browser.directory(actor,id,text,cursor,{guard,signal});
  }

  async checkNotes(token:string,actor:string,id:string,channel:string,boundary:string,write:boolean) {
    return this.authorized(token,actor,id,write?'write':'read',()=>{
      const task=this.board.tasks.inThread(channel);
      if (task?.id!==id || task.recordAfter!==boundary) throw new AssignmentUnavailable();
    },false);
  }

  async canDeliver(actor: string, id: string, scope: TaskScope, boundary: string) {
    const check = () => {
      const current = this.scope(actor,id);
      if (current.boundary !== boundary || JSON.stringify(current.scope) !== JSON.stringify(scope)) throw new AssignmentUnavailable();
      return current;
    };
    try {
      const before = check();
      if (!before.channel) return false;
      for (const channel of new Set([scope.channel,before.channel]))
        if (!(await this.board.postAccess(before.owner, channel, 'write'))) return false;
      return JSON.stringify(check()) === JSON.stringify(before);
    } catch (error) { if (error instanceof AssignmentUnavailable) return false; throw error; }
  }

  private async next(token: string, actor: string, request: string, signal: AbortSignal, filter: TaskFilter) {
    this.board.transaction(() => this.board.tasks.expire());
    const owners = [actor];
    const prior = this.board.tasks.receipt<Task>(actor,request,this.board.tasks.claimInput(owners,filter));
    if (prior) return this.authorized(token,actor,prior.id,'write',()=>prior);
    this.board.tasks.checkAdmission();
    let cursor = 0;
    for (;;) {
      const candidates = this.board.tasks.readyPage(actor,owners,{...filter,assignee:actor},cursor);
      for (const candidate of candidates) {
        signal.throwIfAborted();
        cursor = candidate.cursor;
        try {
          const task = await this.authorized(token,actor,candidate.id,'write',() => {
            signal.throwIfAborted();
            return this.board.takeReady(actor,request,owners,candidate.id,filter);
          });
          if (task) return task.id === candidate.id ? task : this.authorized(token,actor,task.id,'write',()=>task);
        } catch (error) { if (!(error instanceof AssignmentUnavailable)) throw error; }
      }
      if (candidates.length < 100) break;
    }
    // A competing request may have won during the audience check. Recover its original receipt.
    const raced = this.board.tasks.receipt<Task>(actor,request,this.board.tasks.claimInput(owners,filter));
    if (raced) return this.authorized(token,actor,raced.id,'write',()=>raced);
    return undefined;
  }

  async handle(token: string, args: string[], request: string, wait: boolean, signal: AbortSignal, filter: TaskFilter, edit: LabelCommand, path?: string, remove=false, after?:number): Promise<Response> {
    const actor = 'agent:'+this.board.decisions.agentIdentity(token);
    const [action,id,arg,value] = args;
    if (action === 'claim-ready') {
      if (args.length !== 1) throw new Error('A credentialed worker claims its own assignments');
      if(this.board.transferred()) return Response.json(await this.board.nativeReady(actor,request,[actor],wait,signal,filter,async (id) =>{
        if('agent:'+this.board.decisions.agentIdentity(token)!==actor) throw new AssignmentUnavailable();
        try {await this.authorized(token,actor,id,'write',()=>{},false);return true;}
        catch(error) {if(error instanceof AssignmentUnavailable) return false;throw error;}
      },()=>{if('agent:'+this.board.decisions.agentIdentity(token)!==actor) throw new AssignmentUnavailable();}));
      const poll = async () => {
        if ('agent:'+this.board.decisions.agentIdentity(token) !== actor) throw new AssignmentUnavailable();
        return this.next(token,actor,request,signal,filter);
      };
      const task = wait ? await this.board.watch(['ready:'+actor,'credential:'+actor,'admission'],signal,poll) : await poll();
      if (!task) throw new Error('No ready task assigned to this agent');
      return Response.json(task);
    }
    if (action === 'wait') {
      if (!arg || args.length !== 3) throw new Error('An assigned agent must wait on one task');
      const after = Number(id);
      const entries = await this.board.watch([...this.watchKeys(actor, arg), 'writer-sealed'], signal, async () => {
        const page = await this.history(token, actor, arg, after);
        return page.length ? page : undefined;
      });
      return Response.json(entries);
    }
    if (!id) throw new AssignmentUnavailable();
    if(action=== 'history' && args.length <= 3) return Response.json(await this.history(token, actor, id, Number(arg ?? 0)));
    if (action ==='watch-lease' && args.length===3) return Response.json(await this.board.watchLease(actor,id,Number(arg),signal,
      ()=>this.authorized(token,actor,id,'read',()=>{},false)));
    if (this.board.transferred() && ['claim','renew','release','complete','fail','ask'].includes(action??'')) {
      if (action==='claim' ? args.length!==2 : !arg || (args.length!==3 && !(['complete','fail','ask'].includes(action!) && args.length===4)))
        throw new Error('Invalid worker control.');
      const access=()=>this.authorized(token,actor,id,'write',()=>{},false);
      const before=await this.authorized(token,actor,id,'write',()=>this.scope(actor,id),false);
      const task=await this.board.workerControl(actor,request,action!,id,arg===undefined?undefined:Number(arg),value,access);
      if(before.held && task.state!=='claimed' && task.assignee!==actor) {
        // This successful settlement ended the caller's access. Return only its own accepted result.
        for(const channel of new Set([before.scope.channel,...(before.channel?[before.channel]:[])]))
          if(!await this.board.postAccess(before.owner,channel,'read')) throw new AssignmentUnavailable();
        this.board.checkOpen();
        const original=this.board.inThread(before.scope.channel),current=this.board.scopedTask(id);
        if('agent:'+this.board.decisions.agentIdentity(token)!==actor || original?.id!==before.scope.task ||
          original.recordAfter!==before.scope.recordAfter || current.channel!==before.channel || current.recordAfter!==before.boundary)
          throw new AssignmentUnavailable();
        return Response.json(task);
      }
      return this.authorized(token,actor,id,'read',()=>Response.json(task),false);
    }
    if (action === 'show' && args.length === 2 && this.board.transferred()) {
      const before = await this.authorized(token,actor,id,'read',()=>this.scope(actor,id));
      const task = await this.board.readTask(id);
      return this.authorized(token,actor,id,'read',()=>{
        if (!sameAudience(before,this.scope(actor,id))) throw new AssignmentUnavailable();
        return Response.json(task);
      });
    }
    if(action==='file' && args.length===4 && this.board.transferred()) {
      const check=()=>this.authorized(token,actor,id,'read',()=>this.scope(actor,id),false);
      const before=await check();
      const bytes=await this.board.readEvidence(id,Number(arg),value!,true);
      if(!sameAudience(before,await check())) throw new AssignmentUnavailable();
      return new Response(new Uint8Array(bytes),{headers:{'content-type':'application/octet-stream'}});
    }
    if (action === 'reply-tip' && args.length === 2) {
      const before = await this.authorized(token,actor,id,'read',()=>this.scope(actor,id),false);
      const tip = await this.board.readReplyTip(id);
      return this.authorized(token,actor,id,'read',()=>{
        if (!sameAudience(before,this.scope(actor,id))) throw new AssignmentUnavailable();
        return Response.json(tip);
      },false);
    }
    if (action === 'post' && args.length === 3) {
      const withAccess = <T,>(work:()=>T) => this.authorized(token,actor,id,'write',work);
      return Response.json(await this.board.postLocal(actor, request, id, arg!, {
        path, after, withAccess, scope: () => this.scope(actor,id).scope
      }));
    }
    const read = action === 'reactions' || action === 'labels' || action === 'show' || action === 'history' || action === 'file';
    return this.authorized(token,actor,id,read?'read':'write',() => {
      signal.throwIfAborted();
      if (action==='labels' || action==='label' || action==='react' || action==='reactions')
        this.board.tasks.checkDiscussionEntry(this.board.tasks.get(id),edit.entry);
      if (action === 'reactions' && args.length===2) return Response.json(this.board.tasks.reactionGroups(actor,id,edit.entry,true));
      if (action === 'react' && arg && args.length===3) return Response.json(this.board.tasks.react(actor,request,id,edit.entry,arg,!remove,true));
      if (action === 'labels' && args.length === 2) return Response.json(this.board.tasks.labels(id,edit.entry));
      if (action === 'label') return Response.json(this.board.tasks.label(actor,request,id,edit.entry,edit.changes,edit.expected));
      if (action === 'show' && args.length === 2) return Response.json(this.board.tasks.get(id));
      if (action === 'file' && args.length === 4) return new Response(new Uint8Array(this.board.evidence(id,Number(arg),value!,true)),
        {
          headers:{'content-type':'application/octet-stream'}});
      if (action === 'claim' && args.length === 2) return Response.json(this.board.work(actor,request,action,id));
      if (['renew','release','complete','ask','fail'].includes(action!) && arg &&
          (args.length === 3 || (['complete','ask','fail'].includes(action!) && args.length === 4)))
        return Response.json(this.board.work(actor,request,action!,id,Number(arg),value));
      throw new Error('Unknown assigned worker command');
    },!read && action!=='react');
  }
}
