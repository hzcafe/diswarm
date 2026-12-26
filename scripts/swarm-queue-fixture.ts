import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import type {ThreadChannel} from 'discord.js';
import {interactTaskBrowser} from '../src/discord-task-browser.js';
import type {BoardService} from '../src/board-service.js';

type View = {content:string;custom_id:string;components:Array<{toJSON():{components:Array<{label?:string;custom_id:string}>}}>};

function shown(view:View|undefined) {
  assert(view,'The task browser sent no response');
  return view;
}

function control(view:View|undefined,label:string) {
  const [row] = shown(view).components;
  const button = row?.toJSON().components.find(x=>x.label===label);
  assert(button,label+' control is missing');
  return button.custom_id;
}

/** Scripted mobile actions using the shipped handlers and the pilot's live Discord permissions. */
export async function exerciseReadyQueue(board:BoardService,member:string,channel:ThreadChannel,id:string) {
  const forum = board.tasks.forum;
  async function interact(command:string,customId?:string,modal=false) {
    let response:View|undefined;
    const input = {channel,channelId:channel.id,user:{id:member},id:randomUUID(),customId,
      isChatInputCommand:()=>!customId,isButton:()=>!!customId && !modal,isModalSubmit:()=>modal,isFromMessage:()=>modal,
      options:{getSubcommand:()=>command,getString:(key:string)=>key==='labels'?'lane=pilot':null,getBoolean:()=>true,getInteger:()=>null},
      fields:{getTextInputValue:(key:string)=>key==='key'?'lane':'pilot'},
      deferReply:async()=>{},deferUpdate:async()=>{},showModal:async(v:{toJSON():View})=>{response=v.toJSON();},
      editReply:async(v:View)=>{response=v;},reply:async(v:{content:string})=>{throw new Error(v.content);},followUp:async(v:{content:string})=>{throw new Error(v.content);}};
    await interactTaskBrowser(input as unknown as Parameters<typeof interactTaskBrowser>[0],board,forum);
    return response;
  }
  const labels = await interact('labels');
  const modal = shown(await interact('labels',control(labels,'Edit a label')));
  await interact('labels',modal.custom_id,true);
  assert.equal(board.tasks.labels(id).lane,'pilot');
  const queue = shown(await interact('list'));
  assert(queue.content.includes(id));
  const take = control(queue,'Take next');
  const [first,second] = (await Promise.all([interact('list',take),interact('list',take)])).map(shown);
  assert(first && second);
  assert.equal(first.content,second.content);
  const held = board.tasks.get(id);
  assert.equal(held.holder,'discord:'+member);
  assert.equal(held.epoch,1);
  await interact('list',control(first,'Release'));
  assert.equal(board.tasks.get(id).state,'ready');
  await assert.rejects(interact('list',take),/no longer available/);
  return {task:id,labels:held.labels,epoch:held.epoch,clicks:2,claims:board.tasks.events(0,id).filter(e=>e.type==='task.claimed').length,staleClickDenied:true};
}
