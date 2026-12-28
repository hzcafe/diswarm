import assert from 'node:assert/strict';
import { ApplicationFlags, ChannelType, Routes, type REST } from 'discord.js';
import type { ForumMessage, ForumThread } from '../../src/forum-api.js';
import type { checkout } from '../../src/forum-review.js';
import type { acknowledge, activity, watch } from '../../src/forum-activity.js';
import { ForumAgent } from '../../src/forum-agent.js';
import { forumCommand } from '../../src/forum-cli.js';

export const guild = '100000000000000001'; export const forum = '100000000000000002'; export const other = '100000000000000003';
export const owner = '100000000000000004'; export const alice = '100000000000000005'; export const bob = '100000000000000006';
export const carol = '100000000000000008';
export const publisher = '100000000000000023';
export const inboxBot = '100000000000000007';
export const intent = ApplicationFlags.GatewayMessageContentLimited;

type View = Awaited<ReturnType<ForumAgent['inspect']>>;
type Summary = Omit<View, 'messages'>;
type Scan = Omit<Awaited<ReturnType<ForumAgent['scan']>>, 'items'>;
export type Page = Scan & { items: View[] };
export type Result<C> = C extends 'list' ? Scan & { items: Summary[] } :
  C extends 'whoami' ? Pick<ForumAgent, 'me' | 'guild' | 'forum'> & { chatTags?: readonly string[] } :
  C extends 'search' | 'follow' | 'inbox' ? Page :
  C extends 'decisions' ? Awaited<ReturnType<typeof import('../../src/forum-decisions.js').findDecisions>> :
  C extends 'plan' ? Awaited<ReturnType<typeof import('../../src/forum-plan-scope.js').planStatus>> :
  C extends 'checkout' ? Awaited<ReturnType<typeof checkout>> :
  C extends 'activity' ? Awaited<ReturnType<typeof activity>> :
  C extends 'ack' ? ReturnType<typeof acknowledge> :
  C extends 'watch' ? Awaited<ReturnType<typeof watch>> :
  C extends 'post' | 'answer' ? View['messages'][number] :
  C extends 'show' | 'history' | 'create' ? View :
  C extends 'file' ? Awaited<ReturnType<ForumAgent['download']>> : Summary;
type Post = { thread: ForumThread & { thread_metadata: NonNullable<ForumThread['thread_metadata']> }; messages: ForumMessage[] };
type Body = { embeds?:unknown[]; content: string; allowed_mentions: { parse: string[]; replied_user: boolean }; message_reference?: ForumMessage['message_reference'] };

export function discord(step = 1n) {
  let seq = 0n; let time = Date.now();
  const now = () => time;
  const advance = (ms: number) => { time += ms; };
  const next = () => String((BigInt(time - 1420070400000) << 22n) + ++seq * step);
  const posts = new Map<string, Post>();
  const files = new Map<string,Buffer>();
  const reads = new Set<string>();
  const tags: Array<{ id: string; name: string }> = [];
  const beforeRead = new Map<string, () => void>();
  const send = (id:string, by:string, content:string, extra: Partial<ForumMessage> = {}) => {
    const {thread,messages} = posts.get(id)!;
    const m: ForumMessage = { mentions:[], embeds:[], components:[], channel_id:id, id:messages.length ? next() : id, content, attachments:[],
      author:{ id:by, username:'user-'+by, bot:by===alice || by===bob || by===carol || by===inboxBot || by===publisher }, ...extra };
    messages.push(m);
    thread.last_message_id = m.id;
    return m;
  };
  const create = (name:string, text:string, by=owner, {parent=forum, archived=false} = {}) => {
    const id=next();
    const thread = { id, name, owner_id:by, guild_id:guild, parent_id:parent, type:ChannelType.PublicThread,
      thread_metadata:{ archived, archive_timestamp:new Date(Number(seq)*1000).toISOString() } };
    posts.set(id,{thread,messages:[]});
    send(id,by,text);
    return id;
  };
  const api = (id:string, flags:number=intent, observed = reads) => {
    const rest: Pick<REST,'get'|'post'> = {
      async get(path,opts) {
        if (path===Routes.channel(forum)) return {id:forum,guild_id:guild,type:ChannelType.GuildForum,available_tags:tags};
        if (path===Routes.user('@me')) return {id,bot:true};
        if (path===Routes.currentApplication()) return {id,flags};
        const before=opts?.query?.get('before');
        const all=[...posts.values()].map(p=>p.thread);
        if (path===Routes.guildActiveThreads(guild)) return {threads:all.filter(t=>!t.thread_metadata.archived)};
        if (path===Routes.channelThreads(forum,'public')) {
          const old=all.filter(t=>t.parent_id===forum && t.thread_metadata.archived &&
            (!before || t.thread_metadata.archive_timestamp < before)).toReversed();
          return {threads:old.slice(0,1),has_more:old.length>1};
        }
        for (const [post, {thread,messages}] of posts) {
          if (path===Routes.channel(post)) return thread;
          if (path===Routes.channelMessages(post)) {
            observed.add(post);
            beforeRead.get(post)?.();
            return messages.filter(m=>!before || m.id<before).toReversed().slice(0,100);
          }
          if (path.startsWith(Routes.channelMessages(post) + '/')) {
            observed.add(post);
            const message = messages.find(m => path === Routes.channelMessage(post, m.id));
            if (message) return message;
            throw Object.assign(new Error('Unknown message'), { status: 404 });
          }
        }
        throw Object.assign(new Error('Unknown channel'),{status:404});
      },
      async post(path,opts) {
        if (path===Routes.threads(forum)) {
          const body = opts?.body as { message: Body; name: string; applied_tags?: string[] };
          assert.deepEqual(body.message.allowed_mentions.parse, []);
          const post=create(body.name,body.message.content,id);
          const thread = posts.get(post)!.thread;
          if (body.applied_tags?.length) thread.applied_tags = body.applied_tags;
          return thread;
        }
        for (const [post] of posts) {if (path===Routes.channelMessages(post)) {
          const body = opts?.body as Body;
          assert.deepEqual(body.allowed_mentions, {parse:[],replied_user:false});
          const attachments = opts?.files?.map(f=>{
            const file = next();
            const data = Buffer.from(f.data as Buffer);
            files.set(file,data);
            return {id:file,filename:f.name,size:data.length,url:'https://cdn.discordapp.com/attachments/'+post+'/'+file+'/'+f.name};
          }) ?? [];
          return send(post,id,body.content,{message_reference:body.message_reference,attachments,embeds:body.embeds ?? []});
        }}
        throw new Error('Unexpected Discord write '+path);
      }
    };
    return rest;
  };
  const open = (id:string, flags?:number) => ForumAgent.connect(api(id,flags),forum,now);
  const run = async <C extends string>(bot: string, command: C, ...args: string[]) =>
    await forumCommand(await open(bot), [command, ...args]) as Result<C>;
  return { create, send, open, api, run, now, advance, posts, files, reads, beforeRead, tags };
}
