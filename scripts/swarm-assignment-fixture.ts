import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import type { ThreadChannel } from 'discord.js';
import { boardCli, type BoardService } from '../src/board-service.js';
import { interactAssignment } from '../src/discord-assignments.js';
import type { Config } from '../src/config.js';

interface AssignmentReply {
  content: string;
  components: Array<{ toJSON(): { components: Array<{ custom_id: string; options: Array<{ value: string }> }> } }>;
}

/** The pilot bot uses the production assignment picker in process. The upload uses a real Discord post. */
export async function shareAssignedEvidence({ board, config, owner, channel, agent, task, workspaceRoot, received, verify }: {
  board: BoardService;
  config: Config;
  owner: string;
  channel: ThreadChannel;
  agent: string;
  task: string;
  workspaceRoot: string;
  received: Promise<string>;
  verify: (seq:number,message:string,bytes:Buffer)=>Promise<string>;
}) {
  const select = async (target:string) => {
    let response: AssignmentReply | undefined;
    const handle = async (custom?:string) => interactAssignment({channel,channelId:channel.id,guildId:config.guildId,user:{id:owner},id:randomUUID(),
      isChatInputCommand:()=>!custom,isStringSelectMenu:()=>Boolean(custom),isButton:()=>false,customId:custom,values:[target],
      deferReply:async()=>{},deferUpdate:async()=>{},editReply:async(v:AssignmentReply)=>{response=v;},
      reply:async(v:{content:string})=>{throw new Error(v.content);},followUp:async(v:{content:string})=>{throw new Error(v.content);}
    } as unknown as Parameters<typeof interactAssignment>[0],board,config);
    await handle();
    assert(response);
    const menu = response.components[0]!.toJSON().components[0]!;
    assert(menu.options.some((o:{value:string})=>o.value===target));
    await handle(menu.custom_id);
    assert.match(response.content,/Assigned to/);
  };
  await select('agent:'+agent);
  const bytes=Buffer.from('Assignment handoff fixture '+randomUUID()+'\n');
  const file=join(workspaceRoot,'assignment-note.txt');
  writeFileSync(file,bytes,{flag:'wx',mode:0o600});
  const args=['post',task,'Evidence from the assigned worker.','--file',file,'--request-id','assignment-evidence',
    '--credential-file',join(config.stateDir,'replacement-agent.key')];
  const entry=JSON.parse(await boardCli(config.stateDir,args));
  assert.deepEqual(JSON.parse(await boardCli(config.stateDir,args)),entry);
  const message=await received;
  const hash=await verify(entry.seq,message,bytes);
  await select('pool');
  await assert.rejects(boardCli(config.stateDir,['show',task,'--credential-file',join(config.stateDir,'replacement-agent.key')]),/unavailable/);
  return {entry:entry.seq,message,hash,bytes:bytes.byteLength};
}
