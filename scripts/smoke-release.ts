import { BoardService } from '../src/board-service.js';
import { BoardNotes } from '../src/board-notes.js';
import { Store } from '../src/store.js';
import { copyFile, mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// Bun's ShellError carries a failed command's output but not the command, so the last one started is kept to name it.
let running = '';
const shellText = (v: unknown) => Array.isArray(v) ? v.join(' ') : String(v);
const sh = (...args: Parameters<typeof Bun.$>) => {
  const [strings, ...values] = args;
  running = String.raw({ raw: strings }, ...values.map(shellText));
  return Bun.$(...args);
};

async function checkExecutable({ executable, cwd, temp, snapshot, doc, online, onlineStore, id, task, previousStage }: {
  executable: string;
  cwd: string;
  temp: string;
  snapshot: string;
  doc: string;
  online: BoardService;
  onlineStore: Store;
  id: string;
  task: ReturnType<BoardService['act']>;
  previousStage?: string;
}) {
  const bundle = join(import.meta.dir,'../test/fixtures/msgboard-public-channel.zip');
  const archive = await sh`${executable} board prepare-history ${bundle}`.cwd(cwd).env({PATH:'/usr/bin:/bin',HOME:cwd}).json();
  if (archive.counts.messages!==3 || archive.counts.bytes!==40 || archive.digest.length!==64)
    {throw new Error('Packaged msgboard channel verification failed');}
  const checked=await sh`${executable} board verify-notes-backup ${snapshot}`.cwd(cwd).env({PATH:'/usr/bin:/bin',HOME:cwd}).json();
  if (checked.scopes!==1 || checked.versions!==1 || checked.bytes!==Buffer.byteLength(doc)) throw new Error('Packaged Board note verification failed');
  const staged=await sh`${executable} board stage-tasks ${snapshot} 200000000000000000 ${join(temp,'stages')}`.cwd(cwd).env({PATH:'/usr/bin:/bin',HOME:cwd}).json();
  if (staged.tasks!==1 || staged.reused!==Boolean(previousStage) || (previousStage && previousStage!==staged.sourceDigest))
    {throw new Error('Packaged Board task staging failed');}
  const search=await sh`${executable} board search all searchable --sort relevance`.cwd(cwd).env({PATH:'/usr/bin:/bin',HOME:cwd}).json();
  if(search.total!==1 || search.hits[0]?.actor!=='discord:'+id) throw new Error('Packaged Board search failed');
  const directory=await sh`${executable} board directory all searchable`.cwd(cwd).env({PATH:'/usr/bin:/bin',HOME:cwd}).json();
  if(directory.entries[0]?.id!==id) throw new Error('Packaged Board directory failed');
  const key=join(temp,'chat-'+crypto.randomUUID()+'.key');
  const {agent}=await sh`${executable} board pair ${id} ReleaseChat --credential-file ${key}`.cwd(cwd).env({PATH:'/usr/bin:/bin',HOME:cwd}).json();
  await online.chats.toggle(id, agent, { expected: 0, enabled: true, request: crypto.randomUUID() });
  await sh`${executable} board chat-send "Packaged private message" --credential-file ${key}`.cwd(cwd).env({PATH:'/usr/bin:/bin',HOME:cwd}).quiet();
  const chat=await sh`${executable} board chat-read --credential-file ${key}`.cwd(cwd).env({PATH:'/usr/bin:/bin',HOME:cwd}).json();
  if(chat.items[0]?.body!=='Packaged private message' || chat.items[0]?.author!=='agent:'+agent) throw new Error('Packaged private chat failed');
  const ready=await sh`${executable} board ready`.cwd(cwd).env({PATH:'/usr/bin:/bin',HOME:cwd}).json();
  const health=await sh`${executable} board health ${id}`.cwd(cwd).env({PATH:'/usr/bin:/bin',HOME:cwd}).json();
  if (!ready.ready || !health.ready || !health.registryReadable || health.storage.kind!=='memory' || 'host' in health)
    {throw new Error('Packaged Board health or readiness probe failed');}
  const analytics=await sh`${executable} board analytics ${id}`.cwd(cwd).env({PATH:'/usr/bin:/bin',HOME:cwd}).json();
  if (!analytics.posters.some((p:{actor:string})=>p.actor==='agent:'+agent)) throw new Error('Packaged analytics CLI missed the enrolled author');
  const filename=join(temp,'reader-state.sqlite');
  await Bun.write(filename,onlineStore.db.serialize());
  await sh`${executable} help`.cwd(cwd).env({PATH:'/usr/bin:/bin',HOME:cwd,
    BUN_OPTIONS:'--preload='+join(import.meta.dir,'smoke-analytics-reader.ts'),
    DISWARM_ANALYTICS_FIXTURE:JSON.stringify({filename,member:id,forum:online.tasks.forum,agent})}).quiet();
  const question=await sh`${executable} board propose chat release "Keep this private?" --reply-to 1 --credential-file ${key}`.cwd(cwd).env({PATH:'/usr/bin:/bin',HOME:cwd}).json();
  if(question.destination!=='chat'||question.anchor!=='1') throw new Error('Packaged private question failed');
  const permission=await online.spaces!.grant({ reader: {member:id},name: 'release',pattern: 'work',target: 'agent:'+agent,rights: 'writer',request: crypto.randomUUID() });
  const posted=await sh`${executable} board space post release work "Packaged Board" --credential-file ${key}`.cwd(cwd).env({PATH:'/usr/bin:/bin',HOME:cwd}).json();
  const named=await sh`${executable} board space message release work ${posted.id} --credential-file ${key}`.cwd(cwd).env({PATH:'/usr/bin:/bin',HOME:cwd}).json();
  if(named.text!=='Packaged Board' || named.author!=='agent:'+agent)throw new Error('Packaged named Board did not retain the author and body');
  const ruleLane='automation/rules';
  const manager=await online.spaces!.grant({ reader: {member:id},name: 'release',pattern: ruleLane,target: 'agent:'+agent,rights: 'manager',request: crypto.randomUUID() });
  const rule=JSON.stringify({id:'draft',source:'all',prefix:'Draft:',action:'reject',value:'Finish the draft.'});
  const cmd=(...args:string[])=>sh`${executable} board space ${args} --credential-file ${key}`.cwd(cwd).env({PATH:'/usr/bin:/bin',HOME:cwd}).quiet();
  const preview=await cmd('preview-rule','release',ruleLane,rule).json();
  const applied=await cmd('apply-rule','release',ruleLane,String(preview.version),rule).json();
  const active=await cmd('rules','release',ruleLane).json();
  if(applied.version!==preview.version+1 || active.version!==applied.version || active.rules[0]?.id!=='draft')throw new Error('Packaged posting rule did not persist');
  const sample=await cmd('test-rules','release',ruleLane,'api','edit','Draft: release').json();
  const declined=await cmd('post','release',ruleLane,'Draft: release').nothrow();
  if(sample.rejection!=='Finish the draft.' || !declined.exitCode || !declined.stderr.toString().includes(sample.rejection))throw new Error('Packaged rule preview differs from write');
  const watch=JSON.stringify({id:'release-watch',event:'message.posted',reply:'Packaged receipt'});
  const proposed=await cmd('preview-watcher','release',ruleLane,watch).json();
  const installed=await cmd('install-watcher','release',ruleLane,proposed.expected,watch).json();
  const triggered=await cmd('post','release',ruleLane,'Request packaged receipt').json();
  const until=Date.now()+10_000;
  for(;;){
    const details=await cmd('watcher','release',ruleLane,installed.generation).json();
    if(details.effects.some((e:{source:string;state:string;acked:boolean})=>e.source===triggered.id && e.state==='sent' && e.acked))break;
    if(Date.now()>until)throw new Error('Packaged watcher failed to acknowledge its reply');
    await Bun.sleep(100);
  }
  const stopped=await cmd('stop-watcher','release',ruleLane,installed.generation).json();
  if(stopped.state!=='stopped')throw new Error('Packaged watcher failed to stop');
  await online.spaces!.revoke({ reader: {member:id},name: 'release',id: manager.id,request: crypto.randomUUID() });
  const readNative="const r=await fetch(process.env.BOARD_URL+'/me',{headers:{authorization:'Bearer '+process.env.BOARD_TOKEN}}); if(!r.ok) throw Error('Connection failed'); console.log(await r.text())";
  const connected=await sh`${executable} board connect release work --credential-file ${key} -- ${process.execPath} -e ${readNative}`.cwd(cwd).env({PATH:'/usr/bin:/bin',HOME:cwd}).json();
  if(!connected.can.work?.includes('post'))throw new Error('Packaged standard client connection failed');
  const timerProgram="const r=await fetch(process.env.BOARD_URL+'/schedules',{method:'POST',headers:{authorization:'Bearer '+process.env.BOARD_TOKEN,'content-type':'application/json'},body:JSON.stringify({channel:'work',text:'Packaged reminder',in:'1h',noSync:true})}); if(!r.ok)throw Error(await r.text()); console.log(await r.text());";
  const {schedule}=await sh`${executable} board connect release work --credential-file ${key} -- ${process.execPath} -e ${timerProgram}`.cwd(cwd).env({PATH:'/usr/bin:/bin',HOME:cwd}).json();
  const scheduled=await sh`${executable} board space schedules release work --credential-file ${key}`.cwd(cwd).env({PATH:'/usr/bin:/bin',HOME:cwd}).json();
  if(!scheduled.some((s:{id:string;state:string})=>s.id===schedule.id && s.state==='pending'))throw new Error('Packaged client could not find its schedule');
  const cancel=await sh`${executable} board space cancel-schedule release work ${schedule.id} --credential-file ${key}`.cwd(cwd).env({PATH:'/usr/bin:/bin',HOME:cwd}).json();
  if(!cancel.canceled || cancel.schedule.state!=='canceled')throw new Error('Packaged client could not cancel its schedule');

  const providerKey='release-'+crypto.randomUUID().slice(0,8);
  const approved=await online.spaces!.install({ reader: {member:id},name: 'release',spec: {key:providerKey,channel:'work',agent,platform:'tickets',destination:'-'},request: crypto.randomUUID() });
  const connector=await sh`${executable} board connect release work --integration ${providerKey} --credential-file ${key} -- ${process.execPath} -e ${readNative}`.cwd(cwd).env({PATH:'/usr/bin:/bin',HOME:cwd}).json();
  if(!connector.can.work?.includes('sync') || connector.principal===connected.principal)throw new Error('Packaged integration grant failed');
  await online.spaces!.revoke({ reader: {member:id},name: 'release',id: approved.id,request: crypto.randomUUID() });
  await online.spaces!.revoke({ reader: {member:id},name: 'release',id: permission.id,request: crypto.randomUUID() });
  const denied=await sh`${executable} board space message release work ${posted.id} --credential-file ${key}`.cwd(cwd).env({PATH:'/usr/bin:/bin',HOME:cwd}).quiet().nothrow();
  if(!denied.exitCode || !denied.stderr.toString().includes('unavailable'))throw new Error('Packaged named Board accepted a revoked reader');
  const mode=await sh`${executable} board activity-follow ${task.id} follow --profile package-test`.cwd(cwd).env({PATH:'/usr/bin:/bin',HOME:cwd}).json();
  if(!mode.following) throw new Error('Packaged Activity subscription failed');
  const entry={text:'Release notification'};
  const {seq}=online.post({ actor: task.owner,request: crypto.randomUUID(),input: entry,id: task.id,entry });
  const activity=await sh`${executable} board activity ${task.id} unread --profile package-test`.cwd(cwd).env({PATH:'/usr/bin:/bin',HOME:cwd}).json();
  if(activity.items[0]?.entry!==seq) throw new Error('Packaged Activity did not contain the release notification');
  const ack=await sh`${executable} board activity-read ${task.id} page --cursor ${activity.panel} --profile package-test`.cwd(cwd).env({PATH:'/usr/bin:/bin',HOME:cwd}).json();
  if(ack.marked!==1) throw new Error('Packaged Activity acknowledgement failed');
  const output = await sh`${executable} doctor`.cwd(cwd)
    .env({ PATH: '/usr/bin:/bin', HOME: cwd }).json();
  if (output.codex !== 'connected' || output.loadedSessions !== 1 || !output.config || !output.discordTokenConfigured) {
    throw new Error(`doctor failed for ${executable}`);
  }
  return staged.sourceDigest as string;
}

const name = `diswarm-${process.platform}-${process.arch}`;
const binary = resolve('dist/releases', name);
const temp = await mkdtemp(join(tmpdir(), 'dx-'));
// macOS temporary directory paths can exceed the Unix socket path limit.
const socketDir = await mkdtemp('/tmp/dx-sock-');
const socket = join(socketDir, 'peer');
try {
  // Install the standalone download by itself, renamed as in the README.
  const standalone = join(temp, 'diswarm');
  await copyFile(binary, standalone);
  await sh`tar -xzf ${binary + '.tar.gz'} -C ${temp}`;
  const cwd = join(temp, 'project');
  await mkdir(cwd);
  const id = '100000000000000000';
  await Bun.write(join(cwd, 'diswarm.config.json'), JSON.stringify({
    guildId: id, channelId: id, sessionForumId:'200000000000000000', boardForumId:'200000000000000000',
    boardSpaces:true, stateDir:socketDir, allowedUserIds: [id], approverUserIds: [id], socketPath: socket,
  }));
  await Bun.write(join(cwd, '.env'), 'DISWARM_DISCORD_TOKEN=smoke-test\n');
  const peer = Bun.serve({
    unix: socket,
    fetch(req, server) { if (!server.upgrade(req)) return new Response('Upgrade required', { status: 400 }); return undefined; },
    websocket: {
      message(ws, data) {
        const request = JSON.parse(String(data));
        if (request.method === 'initialize') ws.send(JSON.stringify({ id: request.id, result: {} }));
        if (request.method === 'thread/loaded/list') ws.send(JSON.stringify({ id: request.id, result: { data: ['session'] } }));
      },
    },
  });
  const onlineStore=new Store(':memory:');
  const online=new BoardService({ store: onlineStore,forum: '200000000000000000',flush: ()=>{},config: {projectRoots:[],boardSpaces:true,boardOperatorUserIds:[id]},discordAccess: async()=>true });
  try {
    const task=online.act('discord:'+id,'root',{action:'create',text:'Release searchable evidence',needs:[],channel:id,recordAfter:id});
    online.listen(socketDir);
    await online.spaces!.create({member:id},'release');
    const snapshot=join(temp,'notes-backup');
    const store=new Store(join(snapshot,'diswarm.sqlite'));
    const board=new BoardService({ store,forum: '200000000000000000',flush: ()=>{},config: undefined,discordAccess: async()=>true });
    const notes=new BoardNotes(store,board,snapshot);
    const doc='# Linux and macOS release check\n'+'海'.repeat(2200);
    try {
      board.act('discord:'+id,'create',{action:'create',text:'Release smoke test',needs:[],channel:id,recordAfter:id});
      await notes.save(notes.member(id,id),'doc',0,doc);
    } finally {await notes.close();await board.close();store.close();}
    let previousStage:string|undefined;
    for (const executable of [standalone, join(temp, name, 'diswarm')]) {
      previousStage = await checkExecutable({ executable, cwd, temp, snapshot, doc, online, onlineStore, id, task, previousStage });
    }
    console.log(`Verified standalone and archived executables for ${name}`);
  } finally { await online.close();onlineStore.close();await peer.stop(true); }
} catch (error) {
  console.error('The release smoke test failed while running: ' + running);
  throw error;
} finally {
  await rm(temp, { recursive: true, force: true });
  await rm(socketDir, { recursive: true, force: true });
}
