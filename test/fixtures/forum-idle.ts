import { Routes } from 'discord.js';
import { ForumAgent } from '../../src/forum-agent.js';
import { forumCommand } from '../../src/forum-cli.js';
import type { Respond } from '../../src/forum-native.js';
import type { Options } from '../../src/forum-options.js';
import { serviceScan } from '../../src/forum-service.js';
import { alice, bob, discord, forum, guild, inboxBot, owner, publisher } from './forum.js';
import { phone } from './forum-phone.js';

type Board = ReturnType<typeof discord>;
const settings = { bot:inboxBot, allowAnswers:true, forumQuestionOwners:{ [publisher]:owner }, forumPlanPublishers:[publisher] };
export const standby = {publisher,via:inboxBot,from:[owner],limit:'2',text:true};

export async function proposal(d:Board, rows:unknown[], suffix='') {
  const post = d.create('Plan test','!plan <@'+publisher+'>'+suffix+'\n'+JSON.stringify(rows));
  await using ui = phone(d,{...settings,channelId:post});
  await ui.interact((await ui.interact('plan')).press('Confirm publication'));
  const before = new Set(d.posts.keys());
  const result = await forumCommand(await d.open(publisher),['publish','--from',owner,'--via',inboxBot,'--post',post]) as
    { plan:string; release:string; receipt:string };
  const tasks = [...d.posts.keys()].filter(id=>!before.has(id) && id!==result.plan);
  if (tasks.length!==rows.length) throw new Error('Missing tasks');
  return {post,...result,tasks,task:tasks[0]!};
}

const fallback = async ()=>{ throw new Error('Unexpected model call'); };

export async function idleScan(d:Board, where:Options, respond?:Respond, role:'publish'|'work'|'review'='work') {
  const actor = role==='publish' ? publisher : role==='work' ? alice : bob;
  const api = d.api(actor);
  const agent = await ForumAgent.connect(api,forum,d.now);
  const get = api.get;
  let directory = 0; let posts = 0;
  api.get = async (path,options)=>{
    if (path===Routes.guildActiveThreads(guild)) directory++;
    else posts++;
    return get(path,options);
  };
  const options = {
    publish:{via:inboxBot,from:[owner]}, work:standby,
    review:{publisher,via:inboxBot,from:[owner],limit:'2',by:[alice]}
  }[role];
  const values = {...options,...where};
  const tick = serviceScan({agent,id:role,arg:role==='publish'?'':'codex',values,respond:respond ?? fallback});
  return {api,agent,tick,cost:()=>({directory,posts}),reset:()=>{directory=0;posts=0;d.reads.clear();}};
}
