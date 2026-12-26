import { cachedPermission } from './board-permissions.js';
import { collectVisible, cursorPage } from './pagination.js';
import type {SpacePanel} from './discord-spaces.js';
import type {ReplySelection} from './board-reply-corrections.js';
import type {ChatPanel} from './board-chats.js';
import type {ActivityScope,ActivityPanel} from './board-activity.js';
import { randomUUID } from 'node:crypto';
import { holdsLeaseAtEpoch, type Task, type TaskScope } from './board.js';
import type { Labels, TaskFilter } from './board-labels.js';
import type { BoardService } from './board-service.js';
import type { Store } from './store.js';
import { directory, type DirectoryRequest } from './board-directory.js';
import { BoardSearch, compileSearch, type SearchQuery, type SearchScope, type SearchPosition } from './board-search.js';

interface Binding { channel: string; recordAfter: string }
interface Position { after: number; rank: number }
export interface BrowseRequest extends Position { ready: boolean; filter: TaskFilter; owners: string[] }
interface Candidate { id: string; epoch: number; assignment: number; scope: string }
interface Page { kind:'page'; query: BrowseRequest; next?: Position; first?: Candidate }
interface Editor { kind:'editor'; id:string; scope:string; entry?:number; before:Labels }
export type ReplyDraft = { kind:'replyDraft'; task:string; boundary:string; after:number; text:string };
export type CorrectionDraft = ReplySelection & {kind:'correction'; revision:number; text?:string; confirm?:true};
export type RunGuidanceDraft = {kind:'runGuidance'; run:string; position:number; after:number; text:string};
export type RunSteerTarget = {kind:'runSteer';run:string;worker:string;thread:string;turn:string;session:string;task:string;position:number;role:string};
type Control = import('./discord-files.js').FilePanel | import('./discord-profiles.js').ProfilePanel | {kind:'guestRoster';name:string;target:string;after:number} | import('./board-guests.js').GuestPanel | {kind:'inboxDelegate';grant:string;enabled:boolean;version:number;accessVersion:number} | import('./board-member-access.js').MemberChange | {kind:'memberAccessList';after:string} | import('./board-enrollment-invites.js').EnrollmentInviteControl | import('./board-agent-access.js').AccessList | import('./board-agent-access.js').AgentAccessPanel | import('./board-direct-messages.js').DMPanel | import('./board-channel-reads.js').ReadCapture | import('./board-mention-picker.js').MentionPageCursor | RunSteerTarget | RunGuidanceDraft | CorrectionDraft | ReplyDraft | Page | Editor | ActivityPanel | ChatPanel | SpacePanel | {kind:'noteHistory';boundary:string;before:string}
  | import('./discord-forum-answers.js').ForumAnswer
  | import('./discord-forum-plans.js').PlanSelection
  | {kind:'forumSearch';query:string;memberVersion:number;bot:string}
  | import('./discord-forum-guidance.js').GuideDraft
  | import('./discord-forum-add.js').AddDraft
  | import('./discord-forum-manage.js').ManageDraft
  | import('./discord-forum-manage.js').OperatorDraft
  | import('./discord-forum-tasks.js').ForumResume
  | import('./discord-forum-reviewer.js').ForumReviewer
  | {kind:'search';query:SearchQuery;position:SearchPosition} | {kind:'directory';text:string;after:string};

const unavailable = () => new Error('The displayed task is no longer available. Refresh the queue.');

export class BoardBrowser {
  private readonly search:BoardSearch;
  constructor(private readonly store: Store, private readonly board: BoardService) {
    this.search=new BoardSearch(store,board.tasks.forum);
    store.db.exec(`CREATE TABLE IF NOT EXISTS board_browser_controls(forum TEXT, token TEXT, member TEXT NOT NULL,
      channel TEXT NOT NULL, expires INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(forum,token));
      CREATE INDEX IF NOT EXISTS board_browser_expiry ON board_browser_controls(expires);
      CREATE INDEX IF NOT EXISTS board_plan_task_id ON board_plan_items(forum,id);`);
  }
  save(member: string, channel: string, value: Control) {
    this.board.memberAccess.assertActor(/^\d{15,20}$/.test(member)?'discord:'+member:member);
    const token = randomUUID();
    this.store.db.query('DELETE FROM board_browser_controls WHERE expires<?').run(Date.now());
    this.store.db.query('INSERT INTO board_browser_controls VALUES (?,?,?,?,?,?)').run(this.board.tasks.forum,token,member,channel,Date.now()+86400_000,JSON.stringify(value));
    return token;
  }
  noteHistory(member:string,channel:string,boundary:string,before:string) {
    return this.save(member,channel,{kind:'noteHistory',boundary,before});
  }
  rememberReplyDraft(member: string, channel: string, token: string, text: string) {
    const saved = this.store.db
      .query(
        `
      UPDATE board_browser_controls SET data=json_set(data,'$.text',?)
      WHERE forum=? AND token=? AND member=? AND channel=? AND expires>? AND json_extract(data,'$.kind') IN ('replyDraft','correction')
    `
      )
      .run(text, this.board.tasks.forum, token, member, channel, Date.now());
    if (!saved.changes) throw new Error('Open the reply composer again.');
  }
  private searchScope(task:Task):SearchScope {
    return {id:task.id,channel:task.channel,after:this.board.tasks.discussionBoundary(task)};
  }
  private searchRequest(actor: string, context: string, query: SearchQuery, token?: string) {
    const stale = 'Open the original search again.';
    const saved = token ? this.load(actor, context, token, stale, 'search') : undefined;
    if (saved && (!Number.isSafeInteger(saved.position.at) || saved.query.text !== query.text || saved.query.sort !== query.sort))
      {throw new Error(stale);}
    const search = compileSearch(query, saved?.position);
    return {
      candidates: () => this.search.candidates(search),
      page: (tasks: Task[]) => {
        const { next, ...page } = this.search.page(search, tasks.map(task => this.searchScope(task)));
        return { ...page, next: next ? this.save(actor, context, { kind: 'search', query, position: next }) : null };
      }
    };
  }
  searchLocal(actor: string, id: string, query: SearchQuery, cursor?: string) {
    const search = this.searchRequest(actor, id, query, cursor);
    return search.page((id === 'all' ? search.candidates() : [id]).map(root => this.board.tasks.get(root)));
  }
  prepareSearch(signal?:AbortSignal) {return this.search.catchUp(()=>{this.board.checkOpen();signal?.throwIfAborted();});}
  directory(actor:string,context:string,text:string,request:DirectoryRequest={}) {
    const forum=this.board.tasks.forum;
    return directory({
      board:this.board, search:this.search,
      taskIds:()=>this.store.db.query<{id:string},[string]>('SELECT id FROM board_tasks WHERE forum=?').all(forum).map(r=>r.id),
      resume:cursor=>this.load(actor, context, cursor, 'Open the original directory search again.', 'directory'),
      save:after=>this.save(actor, context, { kind: 'directory', text, after }),
      selection:(ids,access)=>this.readableSelection(ids,access),
      searchScope:task=>this.searchScope(task),
      prepare:signal=>this.prepareSearch(signal)
    },{...request,context,text});
  }
  private async readableSelection(ids: Iterable<string>, access: (channel: string) => Promise<boolean>) {
    const checked: Array<{ id: string; binding: Binding[] }> = [];
    for (const id of ids) {
      const binding = this.scope(this.board.tasks.get(id));
      if (binding && await this.allowed(binding, access)) checked.push({ id, binding });
    }
    return () => {
      this.board.checkOpen();
      return checked.flatMap(({ id, binding }) => {
        const task = this.board.tasks.get(id);
        return JSON.stringify(this.scope(task)) === JSON.stringify(binding) ? [{ task, binding }] : [];
      });
    };
  }
  async withActivityScopes<T>(member:string,channel:string,target:string,apply:(scopes:ActivityScope[])=>T) {
    if(!await this.board.postAccess(member,channel,'read')) throw new Error('Open Activity in a readable task forum.');
    const actor='discord:'+member; const local=this.board.tasks.inThread(channel);
    const ids=target==='all'?new Set([...this.board.tasks.activity.roots(actor),...(local?[local.id]:[])]):[target];
    const selection = await this.readableSelection(ids, this.channelPermission(member, 'read'));
    const scopes = selection().map(({ task }) => this.board.tasks.activity.scope(task));
    if (target !== 'all' && !scopes.length) throw new Error('This task post is unavailable.');
    return apply(scopes);
  }
  async withRecordedTasks<T>(member:string, read:(tasks:Task[])=>Promise<()=>T>, signal?:AbortSignal) {
    const writer=this.board.discussionPartition();
    const forumAccess=()=>this.analyticsAccess(member,writer,signal);
    await forumAccess();
    const checked: Array<{ channel: string; id: string; binding: Binding[] }> = [];
    const initial = this.channelPermission(member, 'read');
    for(const task of this.board.recordingTasks()) {
      signal?.throwIfAborted();
      if(!task.channel || !task.recordAfter) continue;
      const binding=this.scope(task);
      if(binding && await this.allowed(binding, initial)) checked.push({channel:task.channel,id:task.id,binding});
    }
    await forumAccess();
    const visible=()=>checked.flatMap(({channel,id,binding})=>{
      const current=this.board.inThread(channel);
      return current?.id===id && JSON.stringify(this.scope(current))===JSON.stringify(binding)?[current]:[];
    });
    const tasks=visible(); const included=new Set(tasks.map(t=>t.id));
    const result=await read(tasks);
    await this.recheckRecorded(member, checked.filter(entry=>included.has(entry.id)));
    await forumAccess();
    if(visible().filter(t=>included.has(t.id)).length!==tasks.length) throw new Error('The task binding changed. Reopen analytics.');
    signal?.throwIfAborted();
    return result();
  }
  private async analyticsAccess(member:string, writer:string, signal?:AbortSignal) {
    signal?.throwIfAborted();
    if(!await this.board.postAccess(member,this.board.tasks.forum,'read')) throw new Error('Board analytics are unavailable here.');
    this.board.checkOpen();
    if(this.board.discussionPartition()!==writer || this.board.writerHandoff()?.state==='sealed') throw new Error('The task writer changed. Reopen analytics.');
  }
  private async recheckRecorded(member:string, entries:Array<{binding:Binding[]}>) {
    const recheck = this.channelPermission(member, 'read');
    for(const entry of entries) {if(!await this.allowed(entry.binding, recheck))
      {throw new Error('Board access changed. Reopen analytics.');}}
  }
  async searchMember(member:string,channel:string,query:SearchQuery,cursor?:string) {
    if(!await this.board.postAccess(member,channel,'read')) throw new Error('Open Board search in the task forum.');
    await this.prepareSearch();
    const search = this.searchRequest('discord:' + member, channel, query, cursor);
    const selection = await this.readableSelection(search.candidates(), this.channelPermission(member, 'read'));
    return search.page(selection().map(({ task }) => task));
  }
  load<K extends Control['kind']>(member: string, channel: string, token: string, ...expected: [stale: string, ...kinds: [K, ...K[]]]): Extract<Control, { kind: K }>;
  load(member: string, channel: string, token: string): Control;
  load(member: string, channel: string, token: string, ...expected: [] | [stale: string, ...kinds: Array<Control['kind']>]): Control {
    const [stale, ...kinds]: [string?, ...Array<Control['kind']>] = expected;
    this.board.memberAccess.assertActor(/^\d{15,20}$/.test(member)?'discord:'+member:member);
    const row = this.store.db.query<{data:string},[string,string,string,string,number]>(
      'SELECT data FROM board_browser_controls WHERE forum=? AND token=? AND member=? AND channel=? AND expires>?')
      .get(this.board.tasks.forum,token,member,channel,Date.now());
    if (!row) throw new Error('This view is unavailable. Open the task command again.');
    const control: Control = JSON.parse(row.data);
    if (stale !== undefined && !kinds.includes(control.kind)) throw new Error(stale);
    return control;
  }
  // A plan child can have a second, independent post, so a task has up to two audiences.
  scope(task: Task): Binding[] | undefined {
    const channels = new Map<string,string>();
    const origin = this.store.db.query<{origin:string|null},[string,string]>(`SELECT p.origin FROM board_plan_items i
      JOIN board_plans p USING(forum,actor,name) WHERE i.forum=? AND i.id=?`).get(this.board.tasks.forum,task.id);
    if (origin?.origin) {
      const source: TaskScope = JSON.parse(origin.origin);
      if (!this.board.boundTask(source.task, source.channel, source.recordAfter)) return undefined;
      channels.set(source.channel,source.recordAfter);
    }
    if (task.channel) {
      if (!task.recordAfter) return undefined;
      channels.set(task.channel,task.recordAfter);
    } else if (this.store.db.query("SELECT 1 FROM board_events WHERE forum=? AND root=? AND json_extract(fact,'$.type')='thread.unlinked' LIMIT 1")
      .get(this.board.tasks.forum,task.id)) return undefined;
    if (!channels.size) channels.set(this.board.tasks.forum,'');
    return Array.from(channels,([channel,recordAfter])=>({channel,recordAfter}));
  }
  private channelPermission(member: string, mode: 'read' | 'write') {
    return cachedPermission(channel => this.board.postAccess(member, channel, mode).then(Boolean));
  }
  private async allowed(scope: Binding[], access: (channel: string) => Promise<boolean>) {
    for (const { channel } of scope) if (!await access(channel)) return false;
    this.board.checkOpen();
    return true;
  }
  async page(member: string, channel: string, query: BrowseRequest) {
    if (!await this.board.postAccess(member,channel,'read')) throw new Error('The task browser is unavailable here.');
    const actor = 'discord:'+member;
    const mode = query.ready ? 'write' : 'read';
    const access = this.channelPermission(member, mode);
    this.board.transaction(()=>this.board.tasks.expire());
    const queue = query.ready ? { actor, owners: query.owners, rank: query.rank } : undefined;
    const tasks = this.board.tasks.scan(query.filter, query.after, queue);
    const items = await collectVisible(tasks, 11, async task => {
      const scope = this.scope(task);
      return scope && await this.allowed(scope, access) ? { task, scope: JSON.stringify(scope) } : undefined;
    });
    // Permission lookups may yield to a detach or re-adoption. Discard changed rows before showing text.
    const visible = items.filter(({task,scope})=>JSON.stringify(this.scope(this.board.tasks.get(task.id)))===scope);
    const page = cursorPage(visible, 10, ({ task }) => ({ after: task.cursor, rank: task.assignee ? 0 : 1 }));
    const first = page.items[0];
    const candidate = query.ready && first ? {id:first.task.id,epoch:first.task.epoch,assignment:first.task.assignmentRevision ?? 0,scope:first.scope} : undefined;
    const token = this.save(member, channel, { kind: 'page', query, next: page.next ?? undefined, first: candidate });
    return { token, tasks: page.items.map(({ task }) => task), more: page.next !== null };
  }
  private queueReceipt(actor: string, request: string, query: BrowseRequest) {
    const saved = this.board.tasks.savedResponse({ actor, request }, this.board.tasks.claimInput(query.owners, query.filter));
    const task: Task | undefined = saved === undefined ? undefined : JSON.parse(saved);
    return task;
  }
  private async withCandidate<T>(member: string, channel: string, token: string,
    apply: (actor:string, task:Task, first:Candidate, query:BrowseRequest) => T) {
    const view = this.load(member,channel,token);
    if (view.kind !== 'page' || !view.first || !view.query.ready) throw new Error('Open your ready queue first.');
    const {first,query} = view;
    const scope = this.scope(this.board.tasks.get(first.id));
    if (!scope || JSON.stringify(scope)!==first.scope || !await this.board.postAccess(member,channel,'read') ||
        !await this.allowed(scope, this.channelPermission(member, 'write'))) throw unavailable();
    return this.board.transaction(()=>{
      const current = this.board.tasks.get(first.id);
      if (JSON.stringify(this.scope(current))!==first.scope) throw unavailable();
      return apply('discord:'+member,current,first,query);
    });
  }
  async take(member: string, channel: string, token: string) {
    return this.withCandidate(member,channel,token,(actor,current,first,query)=>{
      const request = 'queue-'+token;
      const previous = this.queueReceipt(actor, request, query);
      if (previous) {
        if (!holdsLeaseAtEpoch(current, actor, previous.epoch)) throw unavailable();
        return current;
      }
      if (current.epoch!==first.epoch || (current.assignmentRevision ?? 0)!==first.assignment) throw unavailable();
      const task = this.board.takeReady({ actor,request,owners: query.owners,id: first.id,filter: query.filter });
      if (!task) throw unavailable();
      return task;
    });
  }
  async manageLease(member:string, channel:string, token:string, {request,action,result}:{request:string; action:'renew'|'release'|'complete'; result?:string}) {
    return this.withCandidate(member,channel,token,(actor,current,_first,query)=>{
      const held = this.queueReceipt(actor, 'queue-'+token, query);
      if (!held || !holdsLeaseAtEpoch(current, actor, held.epoch)) throw unavailable();
      return this.board.work({ actor,request,action,id: current.id,epoch: held.epoch,result });
    });
  }
  private async readablePost<T>(member:string,channel:string,read:(task:Task,scope:Binding[])=>T) {
    const task = this.board.tasks.inThread(channel);
    const scope = task && this.scope(task);
    if (!task || !scope || !await this.allowed(scope, this.channelPermission(member, 'read')) ||
        JSON.stringify(this.scope(this.board.tasks.get(task.id)))!==JSON.stringify(scope)) throw new Error('Open an adopted task post.');
    return read(task,scope);
  }
  reactionSummary(member:string,channel:string,resolveEntry:()=>number|undefined) {
    return this.readablePost(member,channel,task=>{
      const entry=resolveEntry();
      return this.board.tasks.reactionGroups('discord:'+member,task.id,entry,true);
    });
  }
  editor(member:string,channel:string,entry?:number) {
    return this.readablePost(member,channel,(task,scope)=>{
      this.board.tasks.checkDiscussionEntry(task,entry);
      const before=this.board.tasks.labels(task.id,entry);
      const token=this.save(member,channel,{kind:'editor',id:task.id,scope:JSON.stringify(scope),entry,before});
      return {before,token};
    });
  }
  async edit(member:string,channel:string,token:string,{request,key,value}:{request:string; key:string; value:string|null}) {
    const view = this.load(member,channel,token, 'Open the label editor again.', 'editor');
    const scope = this.scope(this.board.tasks.get(view.id));
    if (!scope || JSON.stringify(scope)!==view.scope || !await this.allowed(scope, this.channelPermission(member, 'write'))) throw new Error('The original post is unavailable.');
    return this.board.transaction(()=>{
      if (JSON.stringify(this.scope(this.board.tasks.get(view.id)))!==view.scope) throw new Error('The original post is unavailable.');
      return this.board.tasks.label({ actor: 'discord:'+member, request }, view.id, { entry: view.entry, changes: {[key]:value}, expected: {[key]:view.before[key] ?? null} });
    });
  }
}
