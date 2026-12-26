import { boardCommands } from '../scripts/board-cli-fixture.js';
import {expect,test} from 'bun:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ChannelType,GatewayDispatchEvents,GatewayIntentBits,type Interaction,type REST} from 'discord.js';
import {DiscordAdapter} from '../src/discord.js';
import type {Bridge} from '../src/bridge.js';
import {boardCli,BoardService} from '../src/board-service.js';
import {reactionName} from '../src/board-emoji.js';
import {DiscordBoardReactions,discordReactionSnapshot} from '../src/discord-reactions.js';
import type {Config} from '../src/config.js';
import {Store} from '../src/store.js';

const guild='1000'; const forum='1001'; const channel='1002'; const alice='111111111111111111'; const bob='222222222222222222';
const partialConfig:Partial<Config>={guildId:guild,boardForumId:forum,allowedUserIds:[alice,bob]};
const config=partialConfig as Config;
function fixture() {
  const dir=mkdtempSync(join(tmpdir(),'board-reactions-')); const path=join(dir,'db.sqlite');
  let store=new Store(path); let allowed=true;
  const start=()=>{
    const service=new BoardService({ store,forum,flush: ()=>{},config: undefined,discordAccess: async()=>allowed });
    service.listen(dir);
    return service;
  };
  let board=start();
  const task=board.act('discord:'+alice,'adopt',{action:'create',text:'Test reactions',needs:[],channel,recordAfter:'1100'});
  const source={channel,message:'1101'};
  const entry=board.post({ actor: 'discord:'+bob,request: 'msg',input: source,id: task.id,entry: {text:'Check evidence',source} }).seq;
  const run=boardCommands(dir);
  return {task,source,entry,dir,run,get board(){return board;},get store(){return store;},access(value:boolean){allowed=value;},
    async restart(){await board.close();store.close();store=new Store(path);store.db.query('DELETE FROM board_tasks').run();board=start();},
    async close(){await board.close();store.close();rmSync(dir,{force:true,recursive:true});}};
}

test('worker reactions normalize aliases, preserve attribution and receipts, and fold stable entry IDs across restart',async()=>{
  const f=fixture();
  try {
    const key=join(f.dir,'worker.key');
    const {agent}=await f.run('pair',alice,'reviewer','--credential-file',key);
    const worker=(...args:string[])=>f.run(...args,'--credential-file',key);
    const grant=()=>f.board.act('discord:'+alice,crypto.randomUUID(),{action:'assign',id:f.task.id,assignee:agent});
    await expect(worker('react',f.task.id,'check')).rejects.toThrow('unavailable');
    grant();
    const source={...f.source,editedAt:2};
    const edited=f.board.post({ actor: 'discord:'+bob,request: 'edit',input: source,id: f.task.id,entry: {text:'Check updated evidence',source} }).seq;
    const target=['--entry',String(edited)];
    const first=await worker('react',f.task.id,'+1',...target,'--request-id','thumb');
    expect(first).toEqual({entry:f.entry,reactions:[{emoji:'thumbs_up',me:true,by:['agent:'+agent],count:1}]});
    const cursor=f.board.tasks.lastSequence();
    expect(await worker('react',f.task.id,'👍',...target,'--request-id','thumb')).toEqual(first);
    expect(await worker('react',f.task.id,':thumbsup:',...target)).toEqual(first);
    expect(f.board.tasks.lastSequence()).toBe(cursor);
    await expect(worker('react',f.task.id,'👍',...target,'--remove','--request-id','thumb')).rejects.toThrow('another action');
    await f.run('react',f.task.id,'thumbs_up',...target,'--profile','lead');
    expect((await worker('reactions',f.task.id,...target)).reactions[0].count).toBe(2);
    await worker('react',f.task.id,'👨‍👩‍👧‍👧');
    expect((await worker('reactions',f.task.id)).reactions).toHaveLength(1);
    await f.restart();
    expect(await worker('react',f.task.id,'👍',...target,'--request-id','thumb')).toEqual(first);
    const out=await worker('react',f.task.id,'thumbs_up',...target,'--remove');
    expect(out.reactions[0]).toMatchObject({count:1,me:false,by:['local:'+process.getuid!()+'+lead']});
    f.access(false);
    await expect(worker('reactions',f.task.id)).rejects.toThrow('unavailable');
    await expect(worker('react',f.task.id,'eyes')).rejects.toThrow('unavailable');
    f.access(true);
    f.board.removeMessage(channel,f.source.message);
    await expect(worker('react',f.task.id,'👍',...target,'--request-id','thumb')).rejects.toThrow('removed');
    expect(f.board.tasks.get(f.task.id).state).toBe('ready');
    expect(f.board.tasks.events(0,f.task.id).filter(e=>e.type==='message.edited')).toHaveLength(1);
  } finally {await f.close();}
});

test('a reaction leaves the reply tip on the reply it targets',async()=>{
  const f=fixture();
  try {
    const before=await f.run('reply-tip',f.task.id);
    expect(before.entry).toBe(f.entry);
    const cursor=f.board.tasks.lastSequence();
    await f.run('react',f.task.id,'eyes','--entry',String(f.entry));
    expect(f.board.tasks.lastSequence()).toBeGreaterThan(cursor);
    expect(await f.run('reply-tip',f.task.id)).toEqual(before);
  } finally {await f.close();}
});

test('native reactions combine normal and burst membership, distinguish custom IDs and clear only the affected copy',async()=>{
  const f=fixture();
  try {
    const mirror=new DiscordBoardReactions(f.store,f.board,config,async()=>[]);
    const observe=(action:'add'|'remove'|'clear',user:string|undefined,emoji:{id:string|null;name:string}|undefined,type=0)=>
      mirror.notice(action,{guild_id:guild,channel_id:channel,message_id:f.source.message,emoji,user_id:user,type},'1100');
    let leaseChanges=0;
    f.board.onWorkChanged=()=>{leaseChanges++;};
    const groups=()=>f.board.tasks.reactionGroups('discord:'+alice,f.task.id,f.entry).reactions;
    const eye={name:'👀',id:null};
    observe('add',alice,eye);observe('add',alice,eye);observe('add',bob,eye);
    observe('add',alice,eye,1);observe('remove',alice,eye);
    observe('add','stranger',eye);
    expect(groups()).toEqual([{emoji:'eyes',count:2,me:true,by:['discord:'+bob,'discord:'+alice]}]);
    observe('add',alice,{name:'eyes',id:'6000'});
    observe('add',bob,{name:'renamed',id:'6000'});
    observe('add',bob,{name:'eyes',id:'6001'});
    expect(groups().map(g=>[g.emoji,g.count])).toEqual([['eyes',2],['discord:6000',2],['discord:6001',1]]);
    await f.run('react',f.task.id,'eyes','--entry',String(f.entry),'--profile','local-worker');
    observe('clear',undefined,{name:'eyes',id:'6000'});
    expect(groups().map(g=>g.emoji)).toEqual(['eyes','discord:6001']);
    observe('clear',undefined,undefined);
    expect(groups()[0]).toMatchObject({emoji:'eyes',count:1,me:false});
    expect(f.board.tasks.events(0,f.task.id).filter(e=>e.type==='message.reacted' && !e.change.on && e.via==='gateway').every(e=>e.actor==='discord')).toBe(true);
    f.board.removeMessage(channel,f.source.message);
    const end=f.board.tasks.lastSequence();
    observe('add',alice,eye);
    expect(f.board.tasks.lastSequence()).toBe(end);
    expect(leaseChanges).toBe(0);
  } finally {await f.close();}
});

test('HTTP reaction recovery pages by user and type and never commits an old snapshot across a Gateway change or re-adoption',async()=>{
  const f=fixture();
  try {
    const calls:string[]=[];
    const rest={get:async(route:string,opts?:{query:URLSearchParams})=>{
      if (!opts) return {id:f.source.message,channel_id:channel,reactions:[{emoji:{id:'553',name:'rose'},count:102,count_details:{normal:101,burst:1}}]};
      calls.push(opts.query.toString());
      expect(decodeURIComponent(route)).toContain('rose:553');
      if (opts.query.get('type')==='1') return [{id:bob}];
      return opts.query.get('after')==='0' ? Array.from({length:100},(_,i)=>({id:String(i+1)})) : [{id:alice}];
    }} as unknown as REST;
    const snapshot=discordReactionSnapshot(rest,new Set([alice,bob]));
    const marks=await snapshot(channel,f.source.message);
    expect(calls).toEqual(['limit=100&type=0&after=0','limit=100&type=0&after=100','limit=100&type=1&after=0']);
    expect(marks.map(m=>[m.member,m.kind])).toEqual([['discord:'+alice,'normal'],['discord:'+bob,'burst']]);
    const first=Promise.withResolvers<typeof marks>();
    let reads=0;
    const sync=new DiscordBoardReactions(f.store,f.board,config,async()=>++reads===1?first.promise:[]);
    const recovering=sync.refresh(channel,f.source.message);
    sync.notice('remove',{guild_id:guild,channel_id:channel,message_id:f.source.message,emoji:{id:'553',name:'rose'},type:0,user_id:alice},'1100');
    first.resolve(marks);await recovering;
    expect(reads).toBe(2);
    expect(f.board.tasks.reactionGroups('',f.task.id,f.entry).reactions).toEqual([]);
    const gate=Promise.withResolvers<typeof marks>();
    const delayed=new DiscordBoardReactions(f.store,f.board,config,()=>gate.promise);
    const pending=delayed.refresh(channel,f.source.message);
    f.board.unlink(channel);
    f.board.act('discord:'+bob,'new',{action:'create',text:'New post',needs:[],channel,recordAfter:'2000'});
    gate.resolve(marks);await pending;
    expect(f.board.tasks.reactionGroups('',f.task.id,f.entry).reactions).toEqual([]);
    expect(reactionName('<a:pet:123>')).toBe('discord:123');
    expect(reactionName('white_check_mark')).toBe('check');
    expect(reactionName('cry')).toBe('cry');
    expect(()=>reactionName('not one emoji')).toThrow();
  } finally {await f.close();}
});

test('uncached Gateway events and mobile message links use only the adopted forum and leave session input and approvals alone',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'board-emoji-gateway-'));
  const store=new Store(join(dir,'board.sqlite'));
  let readable=true;
  const configured={...config,channelId:'9999',stateDir:dir,projectRoots:[dir]};
  const discord=new DiscordAdapter(configured,store);
  const off=new DiscordAdapter({...configured,boardForumId:undefined},store);
  expect(discord.client.options.intents.has(GatewayIntentBits.GuildMessageReactions)).toBe(true);
  expect(off.client.options.intents.has(GatewayIntentBits.GuildMessageReactions)).toBe(false);
  const parent={id:forum,guildId:guild,type:ChannelType.GuildForum,permissionsFor:()=>({has:()=>readable}),isThread:()=>false};
  const thread={id:channel,parentId:forum,guildId:guild,type:ChannelType.PublicThread,isThread:()=>true,name:'Pilot',parent,
    guild:{members:{fetch:async()=>({isCommunicationDisabled:()=>false})},roles:{fetch:async()=>{}}},
    messages:{fetch:async()=>new Map()}};
  discord.client.channels.fetch=(async(id:string)=>id===forum?parent:thread) as unknown as typeof discord.client.channels.fetch;
  discord.client.rest.get=(async(route:string)=>{
    if (route==='/users/@me') return {id:'8888'};
    return {id:route.split('/').at(-1),channel_id:channel,reactions:[]};
  });
  discord.connect({flush:async()=>{},eligible:()=>false} as unknown as Bridge);
  const board=discord['board']!;
  const task=board.act('discord:'+alice,'foo',{action:'create',text:'Check screenshot',needs:[],channel,recordAfter:'1100'});
  const source={channel,message:'1101'};
  const entry=board.post({ actor: 'discord:'+bob,request: 'native',input: source,id: task.id,entry: {text:'Look here',source} }).seq;
  const native={guild_id:guild,channel_id:channel,message_id:source.message,user_id:alice,emoji:{name:'🌟',id:null},type:0};
  const inspect=async(message:string)=>{
    let output:{content:string;allowedMentions?:unknown}|undefined;
    let replyFlags=0;
    const input={deferred:false,channel:thread,channelId:channel,guildId:guild,user:{id:alice},commandName:'diswarm',id:crypto.randomUUID(),
      isChatInputCommand:()=>true,isButton:()=>false,isModalSubmit:()=>false,isStringSelectMenu:()=>false,options:{
        getSubcommandGroup:()=>'task',getSubcommand:()=>'reactions',getString:()=>message,getInteger:()=>null},
      deferReply:async({flags}:{flags:number})=>{replyFlags=flags;input.deferred=true;},editReply:async(v:typeof output)=>{output=v;},reply:async(v:typeof output)=>{output=v;}};
    await discord['interact'](input as unknown as Interaction);
    expect(replyFlags).toBe(64);
    return output!;
  };
  try {
    const tail=board.tasks.lastSequence();
    const waiting=boardCli(dir,['wait',String(tail),task.id],AbortSignal.timeout(3000)).then(JSON.parse);
    discord.client.ws.emit(GatewayDispatchEvents.MessageReactionAdd,{...native,channel_id:'9999'},0);
    discord.client.ws.emit(GatewayDispatchEvents.MessageReactionAdd,{...native,guild_id:'wrong'},0);
    discord.client.ws.emit(GatewayDispatchEvents.MessageReactionAdd,{...native,user_id:'not-allowed'},0);
    discord.client.ws.emit(GatewayDispatchEvents.MessageReactionAdd,{...native,message_id:'1000'},0);
    discord.client.ws.emit(GatewayDispatchEvents.MessageReactionAdd,native,0);
    const delta=await waiting;
    expect(delta).toHaveLength(1);
    expect(delta[0]).toMatchObject({actor:'discord:'+alice,type:'message.reacted',entry,via:'gateway'});
    const view=await inspect('https://discord.com/channels/'+guild+'/'+channel+'/'+source.message);
    expect(view.content).toContain('discord:'+alice);
    expect(view.content).toContain(' · you');
    expect(view.allowedMentions).toEqual({parse:[]});
    expect((await inspect('https://discord.com/channels/'+guild+'/9999/1101')).content).toContain('this task post');
    readable=false;
    expect((await inspect(source.message)).content).not.toContain(alice);
    readable=true;
    const clear=boardCli(dir,['wait',String(board.tasks.lastSequence()),task.id],AbortSignal.timeout(3000)).then(JSON.parse);
    discord.client.ws.emit(GatewayDispatchEvents.MessageReactionRemoveAll,{guild_id:guild,channel_id:channel,message_id:source.message},0);
    expect((await clear)[0]).toMatchObject({actor:'discord',entry,change:{on:false,member:'discord:'+alice}});
    expect((await inspect(source.message)).content).toContain('No reactions yet.');
    expect(store.db.query('SELECT COUNT(*) AS n FROM inputs').get()).toEqual({n:0});
    expect(store.db.query('SELECT COUNT(*) AS n FROM approvals').get()).toEqual({n:0});
  } finally {await discord.close();await off.close();store.close();rmSync(dir,{force:true,recursive:true});}
});

test('offline repair restores current reactions from multiple pages without reviving a deleted reply or exposing an earlier post',async()=>{
  const f=fixture();
  try {
    const native={guild_id:guild,channel_id:channel,message_id:f.source.message,user_id:alice,emoji:{name:'👀',id:null}};
    new DiscordBoardReactions(f.store,f.board,config,async()=>[]).notice('add',native,'1100');
    const card='1110'; const key='board:'+forum+':'+f.task.id+':'+channel;
    f.store.db.query('UPDATE outbox SET message=? WHERE key=?').run(card,key);
    await f.run('react',f.task.id,'wave');
    for (let i=0;i<103;i++) {
      const source={channel,message:String(1200+i)};
      f.board.post({ actor: 'discord:'+alice,request: 'm'+i,input: source,id: f.task.id,entry: {text:'check',source} });
    }
    await f.restart();
    let missing=false;
    const visited:string[]=[];
    const sync=new DiscordBoardReactions(f.store,f.board,config,async(_channel,message)=>{
      visited.push(message);
      if (missing && message===f.source.message) throw Object.assign(new Error('Unknown Message'),{code:10008,status:404});
      return [f.source.message,card].includes(message) ? [{copy:message,emoji:'check',member:'discord:'+bob,kind:'normal'}] : [];
    });
    await sync.recover(f.board.tasks.get(f.task.id));
    expect(new Set(visited).size).toBe(105);
    expect(f.board.tasks.reactionGroups('',f.task.id,f.entry).reactions.map(g=>g.emoji)).toEqual(['check']);
    const root=await f.board.browser.reactionSummary(bob,channel,()=>undefined);
    expect(root.reactions.map(g=>[g.emoji,g.me])).toEqual([['wave',false],['check',true]]);
    missing=true;
    await sync.refresh(channel,f.source.message);
    expect(()=>f.board.tasks.reactionGroups('',f.task.id,f.entry)).toThrow('removed');
    f.board.unlink(channel);
    const newChannel='888';
    f.board.act('discord:'+alice,'link-again',{action:'link',id:f.task.id,channel:newChannel,recordAfter:'2000'});
    expect((await f.board.browser.reactionSummary(alice,newChannel,()=>undefined)).reactions).toEqual([]);
    expect((await f.run('reactions',f.task.id)).reactions).toHaveLength(2);
    const sequence=f.board.tasks.lastSequence();
    await sync.recover(f.task);
    expect(f.board.tasks.lastSequence()).toEqual(sequence);
  } finally {await f.close();}
});
