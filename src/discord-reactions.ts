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

export function discordReactionSnapshot(rest:REST, members:ReadonlySet<string>): Snapshot {
  return async (channel,message,edited) => {
    const msg = await rest.get(Routes.channelMessage(channel,message)) as APIMessage;
    if (msg.id!==message || msg.channel_id!==channel) throw new Error('Unexpected Discord reaction source');
    if(edited && msg.edited_timestamp) {
      const at=Date.parse(msg.edited_timestamp);
      if(Number.isFinite(at)) await edited(message,at);
    }
    const marks:Reaction[]=[];
    for (const reaction of msg.reactions ?? []) {
      const emoji=emojiKey(reaction.emoji);
      const identifier=reaction.emoji.id ? (reaction.emoji.name ?? '_')+':'+reaction.emoji.id : encodeURIComponent(reaction.emoji.name!);
      for (const type of [0,1] as const) {
        const kind=type===1?'burst':'normal';
        if (!(reaction.count_details?.[kind] ?? (type===0 ? reaction.count : 0))) continue;
        let after='0';
        for (;;) {
          const query=new URLSearchParams({limit:'100',type:String(type),after});
          const users=await rest.get(Routes.channelMessageReaction(channel,message,identifier),{query}) as APIUser[];
          for (const user of users) if (members.has(user.id)) marks.push({copy:message,member:'discord:'+user.id,kind,emoji});
          if (users.length<100) break;
          const next=users.at(-1)!.id;
          if (BigInt(next)<=BigInt(after)) throw new Error('Discord reaction cursor did not advance');
          after=next;
        }
      }
    }
    return marks;
  };
}

/** A Gateway change is authoritative while connected. REST repairs current membership across a missed interval. */
export class DiscordBoardReactions {
  private readonly refreshing=new Map<string,{changed:boolean;work:Promise<void>}>();
  private stopped=false;
  constructor(private readonly store:Store,private readonly board:BoardService,private readonly config:Pick<Config,'guildId'|'allowedUserIds'>,private readonly snapshot:Snapshot) {}

  target(channel:string,message:string) {
    if (!/^\d{1,20}$/.test(message)) return;
    const task=this.board.tasks.inThread(channel);
    if (!task?.recordAfter || BigInt(message)<=BigInt(task.recordAfter)) return;
    const source=this.board.tasks.source(channel,message);
    if (source) {
      if (source.task!==task.id || source.type==='message.deleted') return;
      return {id:task.id,entry:this.board.tasks.messageTarget(task,source.seq).seq,boundary:task.recordAfter,native:true};
    }
    const row=this.store.db.query<{entry:number|null},[string,string,string,string]>(`SELECT json_extract(payload,'$.boardTask.entry') AS entry
      FROM outbox WHERE channel=? AND message=? AND json_extract(payload,'$.boardTask.forum')=? AND json_extract(payload,'$.boardTask.id')=?`)
      .get(channel,message,this.board.tasks.forum,task.id);
    if (row) return {id:task.id,entry:row.entry ?? task.cursor,boundary:task.recordAfter,native:false};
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
      const actor=data.user_id && 'discord:'+data.user_id;
      if (action==='clear') {
        // The Gateway identifies the affected memberships, but supplies no moderator identity.
        for (const mark of this.board.tasks.reactions.copy(target.id,target.entry,message)) {
          if (!emoji || mark.emoji===emoji) this.board.tasks.recordReaction(target.id, target.entry, { actor: 'discord', change: {...mark,on:false}, via: 'gateway' });
        }
      } else if (actor && emoji) {
        if(action==='add' && this.board.memberAccess.status(data.user_id!).suspended)return;
        const kind=data.type===1 || data.burst ? 'burst':'normal';
        this.board.tasks.recordReaction(target.id, target.entry, { actor: action==='add' ? actor : 'discord', change: {member:actor,copy:message,kind,emoji,on:action==='add'}, via: 'gateway' });
      }
    },false);
  }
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
        if (this.stopped) return;
        if (reading.changed) continue;
        this.board.transaction(()=>{
          const current=this.target(channel,message);
          if (!current || current.id!==initial.id || current.boundary!==initial.boundary || current.entry!==initial.entry) return;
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
        },false);
      } while (reading.changed && !this.stopped);
    })().finally(()=>this.refreshing.delete(message));
    return reading.work;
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
          if (this.stopped || this.board.tasks.inThread(channel)?.recordAfter!==boundary) return;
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
