import assert from 'node:assert/strict';
import { join } from 'node:path';
import { Routes, type REST } from 'discord.js';
import { boardCli, type BoardService } from '../src/board-service.js';
import { DiscordBoardReactions, discordReactionSnapshot } from '../src/discord-reactions.js';
import type { Store } from '../src/store.js';
import type { Config } from '../src/config.js';

export async function verifyForumReactions({board,store,config,rest,member,agent,channel,task,entry,message}:{
  board:BoardService;store:Store;config:Config;rest:REST;member:string;agent:string;
  channel:string;task:string;entry:number;message:string;
}) {
  assert.equal(board.tasks.inThread(channel)?.id,task);
  const makeMirror=()=>new DiscordBoardReactions(store,board,config,discordReactionSnapshot(rest,new Set(config.allowedUserIds)));
  let mirror=makeMirror();
  const native=Routes.channelMessageOwnReaction(channel,message,encodeURIComponent('👀'));
  const credential=['--credential-file',join(config.stateDir,'replacement-agent.key')];
  const react=['react',task,':eyes:','--entry',String(entry),'--request-id','reaction-evidence',...credential];
  const read=async()=>JSON.parse(await boardCli(config.stateDir,['reactions',task,'--entry',String(entry),...credential]));
  try {
    assert.equal(mirror.target(channel,message)?.entry,entry);
    await boardCli(config.stateDir,react);
    await boardCli(config.stateDir,react);
    await rest.put(native);
    await mirror.refresh(channel,message);
    const together=await read();
    assert.deepEqual(together.reactions,[{emoji:'eyes',count:2,me:true,by:['agent:'+agent,'discord:'+member]}]);
    const mobile=await board.browser.reactionSummary(member,channel,()=>mirror.target(channel,message)!.entry);
    assert.deepEqual(mobile,together);
    mirror.close();
    await rest.delete(native);
    mirror=makeMirror();
    await mirror.recover(board.tasks.get(task));
    const after=await read();
    assert.deepEqual(after.reactions,[{emoji:'eyes',count:1,me:true,by:['agent:'+agent]}]);
    assert.equal(board.tasks.get(task).state,'ready');
    return {entry,message,together:together.reactions,afterRecovery:after.reactions};
  } finally {mirror.close();}
}
