import { Routes, type APIMessage, type APIUser, type REST } from 'discord.js';
import { reactionName } from './board-emoji.js';
import type { Task } from './board.js';
import type { BoardService } from './board-service.js';
import type { Reaction } from './board-reactions.js';
import type { Config } from './config.js';
import { discordNotFound } from './chat.js';
import type { Store } from './store.js';

interface Emoji { id:string|null; name:string|null }
export interface ReactionNotice { guild_id?:string; channel_id:string; message_id:string; emoji?:Emoji; user_id?:string; burst?:boolean; type?:number }
export type ReactionAction = 'add'|'remove'|'clear';
type EditedSource = (message:string,editedAt:number)=>Promise<void>;
type Snapshot = (channel:string, message:string,edited?:EditedSource)=>Promise<Reaction[]>;
const emojiKey = (emoji:Emoji) => reactionName(emoji.id ? 'discord:'+emoji.id : emoji.name ?? '');
const identity = (r:Reaction) => JSON.stringify([r.member,r.emoji,r.kind]);
// A Gateway notice can set the flag while a snapshot is awaited.
const changedSince = (reading:{changed:boolean}) => reading.changed;
interface ReactionTarget { id:string; entry:number; boundary:string; native:boolean }
const sameTarget = (a:ReactionTarget, b:ReactionTarget) => a.id===b.id && a.boundary===b.boundary && a.entry===b.entry;

type APIReaction = NonNullable<APIMessage['reactions']>[number];
// Messages recorded before Discord added burst reactions arrive without count details.
type ReactionCounts = Pick<APIReaction, 'count'> & { count_details?: APIReaction['count_details'] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
function isAPIMessage(value: unknown): value is APIMessage {
  return isRecord(value) && typeof value.id === 'string' && typeof value.channel_id === 'string';
}
function isUserList(value: unknown): value is APIUser[] {
  return Array.isArray(value) && value.every(user => isRecord(user) && typeof user.id === 'string');
}
async function sourceMessage(rest: REST, channel: string, message: string) {
  const msg: unknown = await rest.get(Routes.channelMessage(channel, message));
  if (!isAPIMessage(msg) || msg.id !== message || msg.channel_id !== channel) throw new Error('Unexpected Discord reaction source');
  return msg;
}
const reactionIdentifier = (emoji: Emoji) => emoji.id ? (emoji.name ?? '_') + ':' + emoji.id : encodeURIComponent(emoji.name ?? '');
function reactionCount(reaction: ReactionCounts, type: 0 | 1) {
  const kind = type === 1 ? 'burst' : 'normal';
  return reaction.count_details?.[kind] ?? (type === 0 ? reaction.count : 0);
}

interface ReactionQuery { channel: string; message: string; identifier: string; type: 0 | 1 }
async function reactionUsers(rest: REST, { channel, message, identifier, type }: ReactionQuery) {
  const found: APIUser[] = [];
  let after = '0';
  for (;;) {
    const query = new URLSearchParams({ limit: '100', type: String(type), after });
    const users: unknown = await rest.get(Routes.channelMessageReaction(channel, message, identifier), { query });
    if (!isUserList(users)) throw new Error('Unexpected Discord reaction source');
    found.push(...users);
    const last = users.at(-1);
    if (users.length < 100 || !last) return found;
    if (BigInt(last.id) <= BigInt(after)) throw new Error('Discord reaction cursor did not advance');
    after = last.id;
  }
}

export function discordReactionSnapshot(rest:REST, members:ReadonlySet<string>): Snapshot {
  return async (channel,message,edited) => {
    const msg = await sourceMessage(rest, channel, message);
    if(edited && msg.edited_timestamp) {
      const at=Date.parse(msg.edited_timestamp);
      if(Number.isFinite(at)) await edited(message,at);
    }
    const marks:Reaction[]=[];
    for (const reaction of msg.reactions ?? []) marks.push(...await reactionMarks(rest, members, { channel, message, reaction }));
    return marks;
  };
}

async function reactionMarks(rest:REST, members:ReadonlySet<string>, { channel, message, reaction }:{ channel:string; message:string; reaction:APIReaction }) {
  const emoji=emojiKey(reaction.emoji);
  const identifier=reactionIdentifier(reaction.emoji);
  const marks:Reaction[]=[];
  for (const type of [0,1] as const) {
    if (!reactionCount(reaction, type)) continue;
    const kind=type===1?'burst':'normal';
    const users=await reactionUsers(rest, { channel, message, identifier, type });
    for (const user of users) if (members.has(user.id)) marks.push({copy:message,member:'discord:'+user.id,kind,emoji});
  }
  return marks;
}

/** A Gateway change is authoritative while connected. REST repairs current membership across a missed interval. */
export class DiscordBoardReactions {
  private readonly refreshing=new Map<string,{changed:boolean;work:Promise<void>}>();
  private stopped=false;
  constructor(private readonly store:Store,private readonly board:BoardService,private readonly config:Pick<Config,'guildId'|'allowedUserIds'>,private readonly snapshot:Snapshot) {}

  target(channel:string,message:string): ReactionTarget|undefined {
    if (!/^\d{1,20}$/.test(message)) return undefined;
    const task=this.board.tasks.inThread(channel);
    if (!task?.recordAfter || BigInt(message)<=BigInt(task.recordAfter)) return undefined;
    const source=this.board.tasks.source(channel,message);
    if (source) {
      if (source.task!==task.id || source.type==='message.deleted') return undefined;
      return {id:task.id,entry:this.board.tasks.messageTarget(task,source.seq).seq,boundary:task.recordAfter,native:true};
    }
    const row=this.store.db.query<{entry:number|null},[string,string,string,string]>(`SELECT json_extract(payload,'$.boardTask.entry') AS entry
      FROM outbox WHERE channel=? AND message=? AND json_extract(payload,'$.boardTask.forum')=? AND json_extract(payload,'$.boardTask.id')=?`)
      .get(channel,message,this.board.tasks.forum,task.id);
    return row ? {id:task.id,entry:row.entry ?? task.cursor,boundary:task.recordAfter,native:false} : undefined;
  }
  notice(action:ReactionAction, data:ReactionNotice, boundary:string) {
    if (this.stopped || data.guild_id!==this.config.guildId || (data.user_id && !this.config.allowedUserIds.includes(data.user_id))) return;
    const message=data.message_id;
    this.board.transaction(()=>{
      const target=this.target(data.channel_id,message);
      if (!target || target.boundary!==boundary) return;
      const reading=this.refreshing.get(message);
      if (reading) reading.changed=true;
      const emoji=data.emoji && emojiKey(data.emoji);
      if (action==='clear') this.clearMarks(target,message,emoji);
      else if (data.user_id && emoji) this.recordNotice(target,{action,data,user:data.user_id,emoji});
    },false);
  }
  private clearMarks(target:ReactionTarget,message:string,emoji:string|undefined) {
    // The Gateway identifies the affected memberships, but supplies no moderator identity.
    for (const mark of this.board.tasks.reactions.copy(target.id,target.entry,message)) {
      if (!emoji || mark.emoji===emoji) this.board.tasks.recordReaction(target.id, target.entry, { actor: 'discord', change: {...mark,on:false}, via: 'gateway' });
    }
  }
  private recordNotice(target:ReactionTarget,{action,data,user,emoji}:{action:'add'|'remove';data:ReactionNotice;user:string;emoji:string}) {
    if(action==='add' && this.board.memberAccess.status(user).suspended)return;
    const actor='discord:'+user;
    const kind=data.type===1 || data.burst ? 'burst':'normal';
    this.board.tasks.recordReaction(target.id, target.entry, { actor: action==='add' ? actor : 'discord', change: {member:actor,copy:data.message_id,kind,emoji,on:action==='add'}, via: 'gateway' });
  }
  /** Reads the flag through a call, since a Gateway notice or close() can flip it during an await. */
  private halted() { return this.stopped; }
  refresh(channel:string,message:string,edited?:EditedSource):Promise<void> {
    if (this.stopped) return Promise.resolve();
    const existing=this.refreshing.get(message);
    if (existing) return existing.work;
    const initial=this.target(channel,message);
    if (!initial) return Promise.resolve();
    const reading={changed:false,work:Promise.resolve()};
    this.refreshing.set(message,reading);
    reading.work=(async()=>{
      do {
        reading.changed=false;
        let marks:Reaction[]=[];
        let missing=false;
        try { marks=await this.snapshot(channel,message,initial.native?edited:undefined); }
        catch (error) { if (!discordNotFound(error,10008)) throw error; missing=true; }
        if (this.halted()) return;
        if (changedSince(reading)) continue;
        this.board.transaction(()=>{ this.applySnapshot({channel,message,initial,marks,missing}); },false);
      } while (changedSince(reading) && !this.halted());
    })().finally(()=>this.refreshing.delete(message));
    return reading.work;
  }
  private applySnapshot({channel,message,initial,marks,missing}:{channel:string;message:string;initial:ReactionTarget;marks:Reaction[];missing:boolean}) {
    const current=this.target(channel,message);
    if (!current || !sameTarget(current, initial)) return;
    const {id,entry}=current;
    const incoming=new Set(marks.map(identity));
    for (const old of this.board.tasks.reactions.copy(id,entry,message)) {
      if (!incoming.has(identity(old))) this.board.tasks.recordReaction(id, entry, { actor: 'discord', change: {...old,on:false}, via: 'snapshot' });
    }
    for (const mark of marks) {
      if(this.board.memberAccess.allowsSnapshotAdd(mark.member.slice(8),message))
        {this.board.tasks.recordReaction(id, entry, { actor: 'discord', change: {...mark,on:true}, via: 'snapshot' });}
    }
    if (missing && current.native) this.board.removeMessage(channel,message);
  }

  async recover(task:Task,edited?:EditedSource) {
    if (!task.channel || !task.recordAfter) return;
    const {channel,recordAfter:boundary}=task;
    const forum=this.board.tasks.forum;
    const native=this.store.db.query<{cursor:number;message:string},[string,string,string,number]>(`SELECT seq AS cursor,
      json_extract(fact,'$.source.message') AS message FROM board_events WHERE forum=? AND root=? AND json_extract(fact,'$.source.channel')=?
      AND json_extract(fact,'$.type')='message.replied' AND seq>? ORDER BY seq LIMIT 100`);
    const published=this.store.db.query<{cursor:number;message:string},[string,string,string,number]>(`SELECT rowid AS cursor,message FROM outbox
      WHERE channel=? AND json_extract(payload,'$.boardTask.forum')=? AND json_extract(payload,'$.boardTask.id')=?
      AND message IS NOT NULL AND rowid>? ORDER BY rowid LIMIT 100`);
    const visit=async (cursor:number,page:(after:number)=>Array<{cursor:number;message:string}>)=>{
      for (;;) {
        if (this.stopped || this.board.tasks.inThread(channel)?.recordAfter!==boundary) return;
        const batch=page(cursor);
        for (const item of batch) {
          if (this.halted() || this.board.tasks.inThread(channel)?.recordAfter!==boundary) return;
          await this.refresh(channel,item.message,edited);
          cursor=item.cursor;
        }
        if (batch.length<100) return;
      }
    };
    await visit(this.board.tasks.snapshotDiscussion(task).after,after=>native.all(forum,task.id,channel,after));
    await visit(0,after=>published.all(channel,forum,task.id,after));
  }
  close() { this.stopped=true; }
}
