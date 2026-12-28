import { expect, spyOn, test } from 'bun:test';
import { join,resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp,rm } from 'node:fs/promises';
import { Store } from '../src/store.js';
import { boardCli, BoardService } from '../src/board-service.js';
import { statSync } from 'node:fs';
import { MessageFlags } from 'discord.js';
import { credentialCommands } from '../scripts/board-cli-fixture.js';
import { chatDevice } from '../scripts/swarm-chat-fixture.js';
import { DiscordAdapter } from '../src/discord.js';
import { defaultArtifacts, readConfig } from '../src/config.js';
import { sha256Hex } from '../src/digest.js';
import { fixture, alice, bob, config, forum } from './board-navigation-fixture.js';

const settings = { allowedUserIds:[alice,bob], boardFileQuotaBytes:32 };
const a = { member:alice }; const b = { member:bob };
const phone = (f: ReturnType<typeof fixture>, member: string, channel = '80') => chatDevice({
  invoke: input => new DiscordAdapter(config,f.store,f.board)['interact'](input),
  guild: config.guildId,
  forum,
  channel,
  owner: member,
});
const attachment = { name:'report.txt',size:4,contentType:'text/plain',url:'https://cdn.discordapp.com/attachments/80/456/report.txt' };
const data = (text: string) => async () => Buffer.from(text);

test('mobile Files stores a private upload, shares one version and rejects old buttons after replacement or a recording change', async () => {
  const f = fixture(undefined,settings);
  const task = f.root('Delivery','80');
  f.root('Other','81');
  const owner = phone(f,alice); const reader = phone(f,bob);
  let text = 'v1.0';
  const fetcher = spyOn(globalThis,'fetch').mockImplementation((async (url, options) => {
    expect(url).toBe(attachment.url);
    expect(options?.redirect).toBe('manual');
    return new Response(text);
  }) as typeof fetch);
  try {
    const ask = { command:'files',upload:attachment,strings:{path:'private/report.txt'},id:'save' };
    const saved = await owner(ask);
    expect(saved.flags).toBe(MessageFlags.Ephemeral);
    expect(saved.content).toContain(sha256Hex(text));
    expect((await owner(ask)).content).toEqual(saved.content);
    const someone = await reader({command:'files'});
    expect(someone.content).not.toContain('report');
    expect((await reader({button:saved.control('Download')})).files).toEqual([]);
    const share = {button:saved.control('Share here')};
    expect((await phone(f,alice,'81')(share)).content).toContain('unavailable');
    const shared = await owner(share);
    expect(shared.content).toContain('<#80>');
    const open = {button:someone.control('Shared here')};
    const page = await reader(open);
    expect(page.content).toContain('report.txt');
    expect(page.content).not.toContain('private/');
    const download = {button:page.control('Download 1')};
    await f.restart();
    expect((await reader(download)).files[0]!.attachment.toString()).toBe(text);
    expect((await owner({button:shared.control('Withdraw all shares')})).content).toContain('1');
    expect((await reader(download)).files).toEqual([]);
    expect((await owner(share)).content).toContain('unavailable');
    await owner({button:(await owner(ask)).control('Share here')});
    const older = {button:(await reader(open)).control('Download 1')};
    text = 'v2.0';
    expect((await owner({...ask,id:'stale'})).content).toContain('changed');
    const update = await owner({...ask,id:'next',integers:{replace:1}});
    expect(update.content).toContain(sha256Hex(text));
    expect((await reader(older)).files).toEqual([]);
    expect((await owner({button:saved.control('Download')})).files).toEqual([]);
    await owner({button:update.control('Share here')});
    expect((await reader(older)).files).toEqual([]);
    const current = {button:(await reader(open)).control('Download 1')};
    expect((await reader(current)).files[0]!.attachment.toString()).toBe(text);
    f.board.unlink('80');
    f.board.act('discord:'+alice,'new',{action:'link',id:task.id,channel:'80',recordAfter:'450'});
    expect((await reader(current)).files).toEqual([]);
    expect((await reader(open)).content).toContain('unavailable');
    const confirm = await owner({button:update.control('Delete…')});
    expect((await owner({button:confirm.control('Delete file')})).content).toContain('Deleted');
    expect((await f.board.files!.list(a)).used).toBe(0);
    expect(f.store.bindings()).toEqual([]);
  } finally { fetcher.mockRestore(); await f.close(); }
});

test('the enrolled worker CLI publishes a version to one post and receives an authorized member file on disk', async () => {
  const f = fixture(undefined,{...settings,boardFileQuotaBytes:100});
  f.root('First','80');
  f.root('Second','81');
  const key = join(f.dir,'worker.key'); const target = join(f.dir,'out.txt');
  const worker = credentialCommands(f.run,key,'files');
  try {
    const { agent } = await f.run('pair',alice,'author','--credential-file',key);
    await expect(worker('put','worker.txt','--file',key)).rejects.toThrow('credential');
    const raw = join(f.dir,'source');
    await Bun.write(raw,'receipt');
    const save = ['put','runs/1/result.txt','--file',raw,'--request-id','create'];
    const out = await worker(...save);
    expect(out.hash).toBe(sha256Hex('receipt'));
    expect((await worker(...save)).version).toBe(out.version);
    const version = String(out.version);
    await expect(worker('share',version,'80')).rejects.toThrow();
    const grant = await f.board.decisions.link(alice,agent,'80','allow');
    const result = await worker('share',version,'80','--request-id','publish');
    expect(result.name).toBe('result.txt');
    expect((await worker('list','runs')).items).toEqual([out]);
    const files = f.board.files!; const scope = files.scope('80')!;
    expect((await files.list(a)).items).toEqual([]);
    expect((await files.shared(b,files.scope('81')!)).items).toEqual([]);
    expect((await files.download(b,result.share,scope)).bytes.toString()).toBe('receipt');
    const source = await files.put(b,{path:'reports/status.txt',request:'owner'},data('OK'));
    const { share } = await files.share(b,source.version,scope,'share');
    const download = ['download','80',String(share),'--output',target];
    await expect(worker('get',String(source.version),'--output',target)).rejects.toThrow();
    await expect(worker('download','81',String(share),'--output',target)).rejects.toThrow();
    expect(await Bun.file(target).exists()).toBe(false);
    await f.restart();
    expect((await worker('shared','80')).items.map((row: {name:string})=>row.name)).toEqual(['result.txt','status.txt']);
    expect((await worker(...download)).sha256).toBe(source.hash);
    expect(await Bun.file(target).text()).toBe('OK');
    expect(statSync(target).mode & 0o777).toBe(0o600);
    await expect(worker(...download)).rejects.toThrow();
    f.board.decisions.revoke(alice,grant.grantId);
    await expect(worker('shared','80')).rejects.toThrow();
    await expect(f.board.files!.download(b,result.share,scope)).rejects.toThrow();
    await f.board.decisions.link(alice,agent,'80','new-grant');
    await expect(f.board.files!.download(b,result.share,scope)).rejects.toThrow();
    await expect(worker('share',version,'80','--request-id','publish')).rejects.toThrow();
    expect((await worker('share',version,'80')).share).not.toBe(result.share);
    expect(await worker('withdraw',version)).toBe(1);
    expect(await worker('remove',version)).toBe(out.version);
    await expect(worker(...save)).rejects.toThrow();
    expect((await worker('list')).items).toEqual([]);
    await expect(f.run('files','list')).rejects.toThrow();
  } finally { await f.close(); }
});

test('file quota and path validation isolate each principal, serialize competing writes and detect damaged bytes', async () => {
  const f = fixture(undefined,{ ...settings,boardFileQuotaBytes:10,artifacts:{...defaultArtifacts,maxFileBytes:8} });
  const files = f.board.files!;
  const put = (path: string, text: string, expected = 0) => files.put(a,{ path,expected,request:crypto.randomUUID() },data(text));
  try {
    for (const path of ['../x','a//b','.','a/.','a/../../x','a\\b','/etc/passwd','a\x01b','x'.repeat(250),'trailing '])
      {await expect(put(path,'data')).rejects.toThrow('relative');}
    await expect(put('too-big','123456789')).rejects.toThrow('oversized');
    const original = await put('runs/1/a.txt','value');
    await expect(put('runs/1','data')).rejects.toThrow('overlap');
    await expect(put('runs/1/a.txt/nested','data')).rejects.toThrow('overlap');
    const reached = Promise.withResolvers<void>(); const proceed = Promise.withResolvers<Buffer>();
    const late = files.put(a,{ path:original.path,expected:original.version,request:'slow' },async () => {
      reached.resolve();
      return proceed.promise;
    });
    await reached.promise;
    const next = await put(original.path,'latest',original.version);
    proceed.resolve(Buffer.from('late'));
    await expect(late).rejects.toThrow('changed');
    await put('runs/10/b','more');
    await expect(put(original.path,'failure',next.version)).rejects.toThrow('quota');
    expect((await files.download(a,next.version)).bytes.toString()).toBe('latest');
    expect((await files.list(a,'runs/1')).items).toEqual([next]);
    expect((await files.list(a,'runs')).used).toBe(10);
    await files.put(b,{path:original.path,request:'same-name'},data('other'));
    expect((await files.list(b)).used).toBe(5);
    await expect(files.remove(b,next.version,'delete')).rejects.toThrow();
    f.store.db.query('UPDATE board_files SET data=? WHERE version=?').run(Buffer.from('broken'),next.version);
    await expect(files.download(a,next.version)).rejects.toThrow('checksum');
  } finally { await f.close(); }
});

test('sharing to a plan child checks both posts, the exact starter and the current rights of both parties', async () => {
  const f = fixture(undefined,settings); const files = f.board.files!;
  try {
    const origin = f.root('Package','80'); const actor = 'discord:' + alice;
    const scope = { task:origin.id,channel:'80',recordAfter:'100' };
    const { version } = f.board.plans.preview(actor,'plan',scope,[{text:'Documentation'}]);
    const receipt = await f.board.plans.applyDraft(actor,'plan','80',version);
    f.board.act(actor,'link',{ action:'link', id:receipt.tasks[0]!.id,channel:'81',recordAfter:'110' });
    const dest = files.scope('81')!;
    expect(dest.audience.map(s => s.channel)).toEqual(['80','81']);
    const item = await files.put(a,{path:'docs.txt',request:'upload'},data('Draft'));
    f.access(async (_,channel) => channel !== '80');
    await expect(files.share(a,item.version,dest,'share')).rejects.toThrow();
    f.access(async (_,channel,mode,message) => channel === message && (mode === 'read' || channel === '81'));
    const { share } = await files.share(a,item.version,dest,'share');
    expect((await files.download(b,share,dest)).bytes.toString()).toBe('Draft');
    for (const [blocked,denied] of [[alice,'80'],[alice,'81'],[bob,'80'],[bob,'81']]) {
      f.access(async (member,channel) => member !== blocked || channel !== denied);
      await expect(files.download(b,share,dest)).rejects.toThrow();
      if (blocked === alice) expect((await files.shared(b,dest)).items).toEqual([]);
      else await expect(files.shared(b,dest)).rejects.toThrow();
    }
    f.access(async () => true);
    f.board.unlink('80');
    expect(files.scope('81')).toBeUndefined();
    await expect(files.download(b,share,dest)).rejects.toThrow();
  } finally { await f.close(); }
});

test('a replacement during a permission check and a suspension during upload leave no stray file or share', async () => {
  const f = fixture(undefined,{...settings,boardOperatorUserIds:[bob]}); const files = f.board.files!;
  f.root('Public task','80');
  const task = files.scope('80')!;
  try {
    const original = await files.put(a,{path:'one.txt',request:'upload'},data('first'));
    const { share } = await files.share(a,original.version,task,'share');
    const pending = Promise.withResolvers<void>(); const wait = Promise.withResolvers<boolean>();
    f.access(async (member,channel) => {
      if (member === alice && channel === '80') { pending.resolve(); return wait.promise; }
      return true;
    });
    const active = files.download(b,share,task);
    await pending.promise;
    const next = await files.put(a,{path:original.path,request:'replace',expected:original.version},data('second'));
    wait.resolve(true);
    await expect(active).rejects.toThrow('unavailable');
    const file = await files.share(a,next.version,task,'again');
    const access = f.board.memberAccess;
    const upload = files.put(a,{path:'draft',request:'interrupted'},async () => {
      const block = await access.preview(bob,alice,true,'paused');
      await access.confirm(bob,block.panel,'suspend');
      await expect(files.download(b,file.share,task)).rejects.toThrow();
      const unblock = await access.preview(bob,alice,false);
      await access.confirm(bob,unblock.panel,'reinstate');
      return Buffer.from('unpublished');
    });
    await expect(upload).rejects.toThrow('unavailable');
    expect((await files.list(a)).items).toEqual([next]);
    expect((await files.shared(b,task)).items).toEqual([]);
    expect((await files.download(a,next.version)).bytes.toString()).toBe('second');
  } finally { await f.close(); }
});

test('Discord paging lists only the requested folder and only explicit shares for the current post', async () => {
  const f = fixture(undefined,settings); const files = f.board.files!;
  f.root('Current task','80');
  const owner = phone(f,alice); const visitor = phone(f,bob);
  const task = files.scope('80')!;
  try {
    for (let i = 0; i < 7; i++) {
      const item = await files.put(a,{path:'logs/' + i + '.txt',request:'add' + i},data(String(i)));
      if (i !== 5) await files.share(a,item.version,task,'share' + i);
    }
    await files.put(a,{path:'logs2/sibling.txt',request:'other'},data('x'));
    const first = await owner({command:'files',strings:{path:'logs/'}});
    const second = await owner({button:first.control('Next')});
    expect(second.content).toContain('5.txt');
    expect(second.content).not.toContain('sibling');
    const mine = await visitor({command:'files'});
    const view = await visitor({button:mine.control('Shared here')});
    const more = await visitor({button:view.control('Next')});
    expect(more.content).toContain('6.txt');
    expect(more.content).not.toContain('5.txt');
    expect((await visitor({button:more.control('Download 1')})).files[0]!.attachment.toString()).toBe('6');
    expect((await phone(f,alice,forum)({command:'files'})).controls.some((item)=>item.label==='Shared here')).toBe(false);
  } finally { await f.close(); }
});

test('folder storage is opt-in, with a Discord forum, enabled artifacts and a positive per-owner limit', async () => {
  const f = fixture(undefined,{allowedUserIds:settings.allowedUserIds});
  const file = join(f.dir,'config.json');
  const parse = async (extra: object) => {
    await Bun.write(file,JSON.stringify({ guildId:alice,channelId:bob,sessionForumId:'333333333333333333',allowedUserIds:[alice],approverUserIds:[alice],...extra }));
    return readConfig(file);
  };
  const enabled = {boardForumId:'333333333333333333',boardFileQuotaBytes:1024};
  try {
    expect((await parse({})).boardFileQuotaBytes).toBeUndefined();
    expect(f.board.files).toBeUndefined();
    await expect(parse({boardFileQuotaBytes:8})).rejects.toThrow('boardForumId');
    await expect(parse({...enabled,artifacts:{enabled:false}})).rejects.toThrow('enabled artifacts');
    for (const boardFileQuotaBytes of [-5,0,1.5,'100',2**31])
      {await expect(parse({...enabled,boardFileQuotaBytes})).rejects.toThrow('boardFileQuotaBytes');}
    expect((await parse(enabled)).boardFileQuotaBytes).toBe(1024);
    const pickupSession = 'claude-sdk/0b4f3c2a-9d1e-4f6a-8b7c-5d4e3f2a1b0c';
    expect(await parse({ ...enabled, pickupSession })).toMatchObject({ ...enabled, pickupSession });
    await expect(parse({ ...enabled, pickupSession, sessionForumId:'444444444444444444' })).rejects.toThrow('pickupSession');
  } finally { await f.close(); }
});

test('folder confirmation covers a stable subtree and retry cannot delete a newly uploaded file with the same name', async () => {
  const f = fixture(undefined,settings); const files = f.board.files!; const owner = phone(f,alice);
  f.root('Work','80');
  const task = files.scope('80')!;
  const put = (path:string) => files.put(a,{path,request:crypto.randomUUID()},data('a'));
  const show = async () => {
    const page = await owner({command:'files',strings:{path:'runs/1'}});
    return owner({button:page.control('Delete folder…')});
  };
  try {
    const first = await put('runs/1/a.txt');
    const other = await put('runs/10/b.txt');
    const { share } = await files.share(a,first.version,task,'share');
    const stale = await show();
    await put('runs/1/sub/c.txt');
    expect((await owner({button:stale.control('Delete folder')})).content).toContain('changed');
    expect((await files.download(b,share,task)).bytes.toString()).toBe('a');
    const current = await show();
    expect(current.content).toContain('2 files');
    const confirm = {button:current.control('Delete folder')};
    const result = await owner(confirm);
    expect(result.content).toContain('Deleted files · 2');
    expect((await files.shared(b,task)).items).toEqual([]);
    expect((await files.list(a)).items).toEqual([other]);
    const newer = await put(first.path);
    expect((await owner(confirm)).content).toBe(result.content);
    expect((await files.info(a,newer.version)).hash).toBe(newer.hash);
    await expect(files.removeFolder(a,'/','0','empty')).rejects.toThrow();
  } finally { await f.close(); }
});

test('the Bun entry point uploads and retrieves a private file across disable and re-enable with a real Board socket', async () => {
  const dir = await mkdtemp(join(tmpdir(),'files-'));
  const path = join(dir,'config.json'); const key = join(dir,'key'); const source = join(dir,'source'); const target = join(dir,'receipt');
  const options = {guildId:alice,channelId:bob,sessionForumId:'333333333333333333',boardForumId:'333333333333333333',stateDir:dir,allowedUserIds:[alice],approverUserIds:[alice]};
  async function launch(enabled: boolean) {
    await Bun.write(path,JSON.stringify(enabled ? {...options,boardFileQuotaBytes:1024} : options));
    const store = new Store(join(dir,'state.sqlite'));
    const board = new BoardService({ store, forum: options.boardForumId, flush: () => {},config: await readConfig(path),discordAccess: async () => true });
    board.listen(dir);
    return async () => { await board.close(); store.close(); };
  }
  const run = async (...args: string[]) => {
    const child = Bun.spawn([process.execPath,resolve(import.meta.dir,'../src/cli.ts'),'board','files',...args,'--credential-file',key],{
      cwd:dir,env:{PATH:process.env.PATH,DISWARM_CONFIG:path},stdout:'pipe',stderr:'pipe'
    });
    const [output,error,code] = await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]);
    if (code) throw new Error(error);
    return JSON.parse(output);
  };
  const local = credentialCommands((...args) => boardCli(dir,args),key);
  const content = 'Independent file read-back';
  let stop = await launch(true);
  try {
    await local('pair',alice,'reader');
    await Bun.write(source,content);
    const saved = await run('put','build/notes.txt','--file',source);
    expect(saved.hash).toBe(sha256Hex(content));
    await stop();
    stop = await launch(false);
    await expect(local('files','list')).rejects.toThrow();
    await expect(local('files','get',String(saved.version),'--output',target)).rejects.toThrow();
    expect(await Bun.file(target).exists()).toBe(false);
    await stop();
    stop = await launch(true);
    const result = await run('get',String(saved.version),'--output',target);
    expect(result.sha256).toBe(saved.hash);
    expect(await Bun.file(target).text()).toBe(content);
  } finally { await stop(); await rm(dir,{recursive:true,force:true}); }
},20000);

test('the same scoped file survives writer cutover and a cold restart without entering the shared task history', async () => {
  const f = fixture(undefined,settings);
  const scratch = await mkdtemp(join(tmpdir(),'file-stage-'));
  const key = join(f.dir,'worker.key'); const output = join(f.dir,'verified');
  const worker = credentialCommands(f.run,key,'files');
  const reader = phone(f,bob);
  try {
    const task = f.root('Recorded','88');
    const { agent } = await f.run('pair',bob,'worker','--credential-file',key);
    await f.board.decisions.link(bob,agent,'88','link');
    const files = f.board.files!;
    const entry = await files.put(a,{path:'private/file.txt',request:'save'},data('secret bytes'));
    const {share} = await files.share(a,entry.version,files.scope('88')!,'share');
    for (const row of f.store.outgoing()) f.store.delivered(row,'800');
    await f.run('drain');
    const { stageBoardTasks } = await import('../src/board-task-stage.js');
    const { checkTaskCutover, activateTaskWriter } = await import('../src/board-task-cutover.js');
    const stage = await stageBoardTasks(f.dir,forum,join(scratch,'stages'),'live');
    const staged = [...new Bun.Glob('**/*').scanSync({cwd:stage.directory,absolute:true,onlyFiles:true,dot:true})];
    expect(staged.length).toBeGreaterThan(0);
    for (const path of staged) {
      const bytes = Buffer.from(await Bun.file(path).arrayBuffer());
      expect(bytes.includes('private/file.txt')).toBe(false);
      expect(bytes.includes('secret bytes')).toBe(false);
      expect(bytes.includes(entry.hash)).toBe(false);
    }
    const { ticket } = (await checkTaskCutover(f.dir,forum,stage.directory,0)).handoff!;
    await expect(worker('shared','88')).rejects.toThrow();
    await activateTaskWriter(f.dir,forum,stage.directory,ticket);
    expect((await worker('shared','88')).items[0].share).toBe(share);
    expect(JSON.stringify(await f.run('history',task.id))).not.toContain('private/file.txt');
    await f.restart();
    expect((await worker('download','88',String(share),'--output',output)).sha256).toBe(entry.hash);
    const reopened = phone(f,bob,'88');
    const page = await reopened({ command:'files' });
    const shared = await reopened({button:page.control('Shared here')});
    expect(shared.content).toContain('file.txt');
    expect((await reopened({button:shared.control('Download 1')})).files[0]!.attachment.toString()).toBe('secret bytes');
    expect((await reader({command:'files'})).content).not.toContain('file.txt');
    await f.board.files!.withdraw(a,entry.version,'withdraw');
    expect((await worker('shared','88')).items).toEqual([]);
  } finally { await f.close(); await rm(scratch,{recursive:true,force:true}); }
},20000);
