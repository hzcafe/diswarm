import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import type {ThreadChannel} from 'discord.js';
import {interactTaskBrowser} from '../src/discord-task-browser.js';
import type {BoardService} from '../src/board-service.js';

/** Scripted mobile actions using the shipped handlers and the pilot's live Discord permissions. */
export async function exerciseReadyQueue(board:BoardService,member:string,channel:ThreadChannel,id:string) {
  const forum = board.tasks.forum;
  async function interact(command:string,customId?:string,modal=false) {
    let response:any;
    const input = {channel,channelId:channel.id,user:{id:member},id:randomUUID(),customId,
      isChatInputCommand:()=>!customId,isButton:()=>!!customId && !modal,isModalSubmit:()=>modal,isFromMessage:()=>modal,
      options:{getSubcommand:()=>command,getString:(key:string)=>key==='labels'?'lane=pilot':null,getBoolean:()=>true,getInteger:()=>null},
      fields:{getTextInputValue:(key:string)=>key==='key'?'lane':'pilot'},
      deferReply:async()=>{},deferUpdate:async()=>{},showModal:async(v:any)=>{response=v.toJSON();},
      editReply:async(v:any)=>{response=v;},reply:async(v:any)=>{throw new Error(v.content);},followUp:async(v:any)=>{throw new Error(v.content);}};
    await interactTaskBrowser(input as unknown as Parameters<typeof interactTaskBrowser>[0],board,forum);
    return response;
  }
  const control = (view:any,label:string) => {
    const button = view.components[0].toJSON().components.find((x:any)=>x.label===label);
    assert(button,label+' control is missing');
    return button.custom_id as string;
  };
  const labels = await interact('labels');
  const modal = await interact('labels',control(labels,'Edit a label'));
  await interact('labels',modal.custom_id,true);
  assert.equal(board.tasks.labels(id).lane,'pilot');
  const queue = await interact('list');
  assert(queue.content.includes(id));
  const take = control(queue,'Take next');
  const clicks = await Promise.all([interact('list',take),interact('list',take)]);
  assert.equal(clicks[0].content,clicks[1].content);
  const held = board.tasks.get(id);
  assert.equal(held.holder,'discord:'+member);
  assert.equal(held.epoch,1);
  await interact('list',control(clicks[0],'Release'));
  assert.equal(board.tasks.get(id).state,'ready');
  await assert.rejects(interact('list',take),/no longer available/);
  return {task:id,labels:held.labels,epoch:held.epoch,clicks:2,claims:board.tasks.events(0,id).filter(e=>e.type==='task.claimed').length,staleClickDenied:true};
}
