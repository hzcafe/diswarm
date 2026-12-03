import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {cpSync,mkdtempSync,readFileSync,statSync,unlinkSync,writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {once} from 'node:events';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';

const [mode,packageDir,workDir,storeDir]=process.argv.slice(2);
if (!packageDir || !['run','serve','client'].includes(mode!)) throw new Error('Usage: bun scripts/probe-board-authority.ts run PACKAGE_DIRECTORY');
const load=createRequire(resolve(packageDir,'package.json'));
const manifest=load.resolve('@vercel/board/package.json');
const pkg=JSON.parse(readFileSync(manifest,'utf8'));
assert.equal(pkg.version,'0.57.0','Install @vercel/board@0.57.0 in the scratch package');
const moduleAt=(suffix='')=>import(pathToFileURL(load.resolve('@vercel/board'+suffix)).href);
const {board}=await moduleAt();
const root=workDir ?? mkdtempSync(join(tmpdir(),'discordex-authority-'));
const credentials=join(root,'actors.json');

if (mode==='serve') {
  assert(storeDir);
  const {local}=await moduleAt('/backend-local');
  const backend=local({dir:storeDir});
  const actors=new Map<string,string>(Object.entries(JSON.parse(readFileSync(credentials,'utf8'))));
  const server=Bun.serve({hostname:'127.0.0.1',port:0,idleTimeout:0,fetch:(req):Promise<Response>=>authority.fetch(req)});
  const url:string=String(new URL('/api/board',server.url));
  const authority=board({url,backend,authenticate:({credential}:{credential:string|null})=>{
    const user=credential && actors.get(credential);
    return user ? {id:'vercel:user:'+user,kind:'person',handle:'same-name'} : null;
  }});
  process.on('SIGTERM',async()=>{await server.stop(true);await backend.close();process.exit(0);});
  console.log(url);
} else if (mode==='client') {
  // Use the published SDK with its ordinary URL and credential environment, just like a standalone client.
  const {channel,text,file}=JSON.parse(await Bun.stdin.text());
  assert.equal(new URL(process.env.BOARD_URL!).hostname,'127.0.0.1');
  const sdk=board().as(null);
  const attachment=file && await sdk.upload({name:'evidence.bin',data:Buffer.from(file,'base64')});
  const result=await sdk.post(channel,attachment ? {text,attachments:[attachment]} : text);
  console.log(JSON.stringify({id:result.id,by:result.by,attachment:result.attachments?.[0]?.id}));
} else {
  console.log('Authority fixture:',root);
  async function packaging() {
    const entry=join(root,'standalone.ts'),binary=join(root,'probe');
    async function compile(code:string) {
      writeFileSync(entry,code);
      const result=await Bun.build({entrypoints:[entry],compile:{outfile:binary}});
      assert(result.success,result.logs.map(String).join('\n'));
      return statSync(binary).size;
    }
    const baseline=await compile('console.log(Bun.version);');
    const bytes=await compile(`import {board} from ${JSON.stringify(load.resolve('@vercel/board'))};
      import {local} from ${JSON.stringify(load.resolve('@vercel/board/backend-local'))};
      const backend=local({dir:process.argv[2]});
      try {
        const team=board({backend}), id=process.argv[3];
        if (id) {
          const page=await team.channel('probe').messages();
          if(!page.messages.some(m=>m.id===id && m.text==='Compiled board')) throw Error('Missing message after restart');
        } else console.log((await team.post('probe','Compiled board')).id);
      } finally {await backend.close();}`);
    const run=async(args:string[])=>{
      const child=Bun.spawn([binary,join(root,'compiled-store'),...args],{cwd:root,env:{PATH:process.env.PATH},stdout:'pipe',stderr:'inherit'});
      const [output,code]=await Promise.all([new Response(child.stdout).text(),child.exited]);
      assert.equal(code,0);
      return output.trim();
    };
    const id=await run([]);
    assert(id);
    await run([id]);
    unlinkSync(binary);
    return {baseline,bytes,overhead:bytes-baseline,reopenedCompiledStore:true};
  }
  const [first,second,manager]=Array.from({length:3},()=>randomBytes(32).toString('base64url')) as [string,string,string];
  const alice='discordex-probe-alice',bob='discordex-probe-bob',owner='discordex-probe-manager';
  writeFileSync(credentials,JSON.stringify({[first]:alice,[second]:bob,[manager]:owner}),{flag:'wx',mode:0o600});
  async function start(dir:string) {
    const before=performance.now();
    const child=spawn(process.execPath,[import.meta.path,'serve',resolve(packageDir!),root,dir],{env:{PATH:process.env.PATH},stdio:['ignore','pipe','inherit']});
    const done=once(child,'exit');
    const lines=createInterface({input:child.stdout!});
    try {
      const [url]=await Promise.race([once(lines,'line',{signal:AbortSignal.timeout(30000)}),done.then(()=>{throw new Error('Authority exited before readiness');})]);
      assert.equal(new URL(url).hostname,'127.0.0.1');
      let stopped=false;
      return {pid:child.pid!,url:String(url),ms:Math.round(performance.now()-before),stop:async()=>{
        if (!stopped) {stopped=true;child.kill('SIGTERM');}
        const [code]=await done;
        assert.equal(code,0);
      }};
    } catch (error) {child.kill();await done;throw error;}
    finally {lines.close();}
  }
  const original=join(root,'original'),restored=join(root,'restored');
  let server=await start(original);
  const startup=[server.ms];
  async function rpc(token:string,path:string,body?:unknown,status?:number,method=body===undefined?'GET':'POST') {
    const res=await fetch(server.url+path,{method,headers:{authorization:'Bearer '+token,'content-type':'application/json'},
      body:body===undefined?undefined:JSON.stringify(body),redirect:'error'});
    const data=await res.json();
    assert(status===undefined ? res.ok : res.status===status,method+' '+path+' returned '+res.status+' '+JSON.stringify(data.error ?? {}));
    return data;
  }
  async function client(token:string,args:string[],input='') {
    const proc=Bun.spawn([process.execPath,...args],{env:{PATH:process.env.PATH,BOARD_URL:server.url,BOARD_TOKEN:token},
      cwd:root,stdin:new Blob([input]),stdout:'pipe',stderr:'inherit'});
    const [body,code]=await Promise.all([new Response(proc.stdout).text(),proc.exited]);
    if (code && !body.trim().startsWith('{')) throw new Error('Upstream client exited '+code);
    return JSON.parse(body);
  }
  try {
    const sdkArgs=[import.meta.path,'client',resolve(packageDir),root];
    const one=await client(first,sdkArgs,JSON.stringify({channel:'shared',text:'First contributor'}));
    const two=await client(second,sdkArgs,JSON.stringify({channel:'shared',text:'Second contributor'}));
    assert.deepEqual([one.by.actor,two.by.actor],['vercel:user:'+alice,'vercel:user:'+bob]);
    await rpc(randomBytes(32).toString('base64url'),'/me',undefined,401);
    const bytes=randomBytes(43);
    const secret=await client(first,sdkArgs,JSON.stringify({channel:'private/evidence',text:'Verified receipt',file:bytes.toString('base64')}));
    assert(secret.attachment);
    const {grants}=await rpc(manager,'/grants/batch',{grants:[
      {principals:[{kind:'everyone'}],can:{'private/':[]}},
      {principals:[{kind:'user',userId:owner}],can:{'private/':'all'}},
      {principals:[{kind:'user',userId:alice}],can:{'private/':'all'}}
    ]});
    const privatePath='/messages?channel=private%2Fevidence';
    const sharedBytes=randomBytes(43);
    const sharedEvidence=await client(manager,sdkArgs,JSON.stringify({channel:'private/evidence',text:'Team evidence',file:sharedBytes.toString('base64')}));
    assert(sharedEvidence.attachment);
    assert.equal((await rpc(second,privatePath)).messages.length,0,'Private channel listing exposed a message to the second contributor');
    await rpc(second,'/messages',{channel:'private/evidence',text:'Blocked test write'},403);
    assert((await rpc(first,privatePath)).messages.some((m:{id:string})=>m.id===secret.id));
    const create={channel:'shared',text:'Verify independent check',id:'stable-fixture'};
    const task=(await rpc(first,'/tasks',create)).task;
    const claim=(await rpc(first,'/tasks/'+task.id+'/claim',{})).claim;
    assert(claim.token);
    const cursor=(await rpc(first,'/events?channel=shared&after=0')).cursor;
    assert(cursor);
    const rss=process.platform==='linux' ? Number(/^VmRSS:\s+(\d+)/m.exec(readFileSync('/proc/'+server.pid+'/status','utf8'))?.[1])*1024 : undefined;
    await server.stop();
    cpSync(original,restored,{recursive:true});
    server=await start(restored);
    startup.push(server.ms);
    const after=(await rpc(first,'/tasks',create)).task;
    assert.equal(after.id,task.id);
    await rpc(second,'/tasks/'+task.id+'/claim',{},409);
    assert.equal((await rpc(second,privatePath)).messages.length,0,'Private channel listing exposed a message to the second contributor');
    const settled=await rpc(first,'/tasks/'+task.id+'/complete',{epoch:claim.epoch,token:claim.token,result:'Recovered after restart'});
    assert.equal(settled.task.task.state,'completed');
    const resume=await rpc(first,'/events?channel=shared&after='+encodeURIComponent(cursor));
    assert(resume.events.length && resume.cursor!==cursor);
    const evidencePath=server.url+'/attachments/'+encodeURIComponent(secret.attachment);
    const download=await fetch(evidencePath,{headers:{authorization:'Bearer '+first}});
    assert(download.ok);
    assert(bytes.equals(Buffer.from(await download.arrayBuffer())));
    const denied=await fetch(evidencePath,{headers:{authorization:'Bearer '+second}});
    assert([403,404].includes(denied.status),'Private evidence must require read access');
    await denied.arrayBuffer();
    const sharedPath=server.url+'/attachments/'+encodeURIComponent(sharedEvidence.attachment);
    const memberRead=await fetch(sharedPath,{headers:{authorization:'Bearer '+first}});
    assert(memberRead.ok && sharedBytes.equals(Buffer.from(await memberRead.arrayBuffer())));
    await rpc(manager,'/grants/'+grants[2].id+'/revoke',{});
    await rpc(first,'/messages',{channel:'private/evidence',text:'Revoked test write'},403);
    const revoked=await fetch(sharedPath,{headers:{authorization:'Bearer '+first}});
    assert([403,404].includes(revoked.status),'Revoked reader retained access to another contributor’s attachment');
    await revoked.arrayBuffer();
    // Upstream grants an independent read right to the uploader.
    const uploaderRead=await fetch(evidencePath,{headers:{authorization:'Bearer '+first}});
    assert(uploaderRead.ok && bytes.equals(Buffer.from(await uploaderRead.arrayBuffer())));
    await rpc(manager,'/grants/'+grants[0].id+'/revoke',{});
    assert((await rpc(second,privatePath)).messages.some((m:{id:string})=>m.id===secret.id));
    const report=await client(manager,[join(dirname(manifest),pkg.bin.vb),'conformance','--json']);
    const checks=report.checks as {group:string;name:string;status:string;detail?:string}[];
    const summary=Object.fromEntries(['passed','failed','skipped'].map(status=>[status,checks.filter(c=>c.status===status).length]));
    const compiled=await packaging();
    writeFileSync(join(root,'report.json'),JSON.stringify({version:pkg.version,bun:Bun.version,os:process.platform,arch:process.arch,startupMs:startup,
      task:task.id,serverRssAfterClaim:rss,compiled,restoredFileSha256:createHash('sha256').update(bytes).digest('hex'),resumedCursor:true,distinctActors:[one.by.actor,two.by.actor],closedAudienceEnforcedAfterRestore:true,preservedLease:true,revokedSharedAttachmentDenied:true,ownUploadAfterChannelRevocation:'accessible',summary,checks},null,2)+'\n',{mode:0o600});
    console.log(JSON.stringify(summary));
    assert(report.ok,'Read the failed checks in report.json');
  } finally {await server.stop();unlinkSync(credentials);}
}
