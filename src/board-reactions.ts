import type { Store } from './store.js';

export interface Reaction {
  emoji: string;
  member: string;
  kind: 'board' | 'normal' | 'burst';
  copy: string;
}
export interface ReactionChange extends Reaction { on: boolean }
export interface ReactionGroup { emoji:string; count:number; me:boolean; by:string[] }

export class BoardReactions {
  constructor(private readonly store:Store, private readonly forum:string) {
    store.db.exec(`CREATE TABLE IF NOT EXISTS board_reactions (
      forum TEXT NOT NULL, root TEXT NOT NULL, entry INTEGER NOT NULL, emoji TEXT NOT NULL, member TEXT NOT NULL,
      kind TEXT NOT NULL, copy TEXT NOT NULL, since INTEGER NOT NULL, PRIMARY KEY(forum,root,entry,emoji,member,kind,copy));
      CREATE INDEX IF NOT EXISTS board_reaction_copy ON board_reactions(forum,copy,root,entry);
      CREATE INDEX IF NOT EXISTS board_discord_message ON outbox(channel,message) WHERE message IS NOT NULL;`);
  }
  has(id:string,entry:number,mark:Reaction) {
    return Boolean(this.store.db.query('SELECT 1 FROM board_reactions WHERE forum=? AND root=? AND entry=? AND emoji=? AND member=? AND kind=? AND copy=?')
      .get(this.forum,id,entry,mark.emoji,mark.member,mark.kind,mark.copy));
  }
  project(id:string,entry:number,mark:ReactionChange,seq:number) {
    const args=[this.forum,id,entry,mark.emoji,mark.member,mark.kind,mark.copy] as const;
    if (mark.on) this.store.db.query('INSERT OR IGNORE INTO board_reactions VALUES (?,?,?,?,?,?,?,?)').run(...args,seq);
    else this.store.db.query('DELETE FROM board_reactions WHERE forum=? AND root=? AND entry=? AND emoji=? AND member=? AND kind=? AND copy=?').run(...args);
  }
  copy(id:string,entry:number,message:string) {
    return this.store.db.query<Reaction,[string,string,number,string]>(
      'SELECT emoji,member,kind,copy FROM board_reactions WHERE forum=? AND root=? AND entry=? AND copy=?').all(this.forum,id,entry,message);
  }
  groups(id:string,entry:number,actor:string,currentPost?:{channel:string;boundary:string;after:number}): ReactionGroup[] {
    const args:Array<string|number>=[this.forum,id,entry];
    let audience='';
    if (currentPost) {
      // A root can acquire another Discord copy when a post is replaced. Its old audience does not transfer.
      audience=` AND ((kind='board' AND since>?) OR (kind!='board' AND (length(copy),copy)>(length(?),?)
        AND (EXISTS (SELECT 1 FROM outbox o WHERE o.channel=? AND o.message=r.copy)
        OR EXISTS (SELECT 1 FROM board_events e WHERE e.forum=r.forum AND e.root=r.root AND e.seq=r.entry
          AND json_extract(e.fact,'$.source.channel')=? AND json_extract(e.fact,'$.source.message')=r.copy))))`;
      args.push(currentPost.after,currentPost.boundary,currentPost.boundary,currentPost.channel,currentPost.channel);
    }
    const rows=this.store.db.query<{emoji:string;member:string},Array<string|number>>(`SELECT emoji,member FROM board_reactions r
      WHERE forum=? AND root=? AND entry=? ${audience} GROUP BY emoji,member ORDER BY MIN(since),emoji,member`).all(...args);
    const groups=new Map<string,ReactionGroup>();
    for (const {emoji,member} of rows) {
      const group=groups.get(emoji) ?? {emoji,count:0,me:false,by:[]};
      group.count++;
      group.me ||= member===actor;
      group.by.push(member);
      groups.set(emoji,group);
    }
    return [...groups.values()];
  }
}
