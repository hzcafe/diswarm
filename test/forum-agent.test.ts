import { expect, spyOn, test } from 'bun:test';
import { ChannelType, DefaultRestOptions, Routes, type ResponseLike } from 'discord.js';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ForumAgent } from '../src/forum-agent.js';
import { forumCli } from '../src/forum-cli.js';
import { sha256Hex } from '../src/digest.js';
import { sessionStarter } from '../src/session-post.js';
import { prepareDiscordPayload } from '../src/components.js';

import { alice, bob, discord, forum, guild, intent, other, owner, type Page } from './fixtures/forum.js';
const texts = (page: Page) => page.items.flatMap(i => i.messages.map(m => m.text));
const json = (value: unknown) => Response.json(value) as unknown as ResponseLike;

test('CLI help starts without loading the Discord, Board or harness dependencies', () => {
  const probe = `
    await import(Bun.argv[1]);
    for (const file of Object.keys(require.cache)) {
      if (file.includes('/node_modules/')) console.error(file);
    }
  `;
  const cli = resolve(import.meta.dir, '../src/cli.ts');
  for (const [args, expected] of [
    [['help'], ['diswarm start']],
    [['agent', 'help'], ['claim --ready']],
    [['board'], ['diswarm board files', 'diswarm board run', 'diswarm board connect']],
  ] as const) {
    const result = Bun.spawnSync([process.execPath, '-e', probe, cli, ...args]);
    expect(result.stderr.toString()).toBe('');
    expect(result.exitCode).toBe(0);
    for (const line of expected) expect(result.stdout.toString()).toContain(line);
  }
});

test('bounded scans preserve post order and share a prerequisite still being read', async () => {
  const d = discord();
  const parent = d.create('Build', '!task');
  const children = Array.from({ length: 36 }, (_, i) => d.create(String(i), '!task after <#' + parent + '>'));
  const broken = [children[3]!, children[18]!];
  const missing = new Set<string>(broken.map(id => Routes.channelMessages(id)));
  const rest = d.api(alice);
  const get = rest.get;
  let active = 0; let peak = 0; let parentReads = 0;
  const release = Promise.withResolvers<void>();
  rest.get = async (route, options) => {
    if (!route.endsWith('/messages')) return get(route, options);
    peak = Math.max(peak, ++active);
    try {
      if (route === Routes.channelMessages(parent)) {
        parentReads++;
        await release.promise;
      } else if (route === Routes.channelMessages(children[1]!)) {
        await Bun.sleep(0);
        release.resolve();
      }
      if (missing.has(route)) throw Object.assign(new Error('gone'), { status: 404 });
      return await get(route, options);
    } finally { active--; }
  };
  const agent = await ForumAgent.connect(rest, forum);
  const page = await agent.scan();
  expect(peak).toBeGreaterThan(1);
  expect(peak).toBeLessThanOrEqual(16);
  expect(parentReads).toBe(1);
  expect(page.items.map(t => t.id)).toEqual([parent, ...children.filter(id => !broken.includes(id))]);
  expect(page.unavailable).toEqual(broken);
  expect(page.items.slice(1).every(t => t.state === 'waiting')).toBe(true);
  d.send(parent, owner, '!claim');
  d.send(parent, owner, '!done');
  expect((await agent.scan()).items.slice(1).every(t => t.state === 'ready')).toBe(true);
  expect(parentReads).toBe(2);
});

test('a single task reads nested branches within one limit, sharing ancestors without holding slots for children', async () => {
  const d = discord();
  const finish = (id: string) => {
    d.send(id, owner, '!claim');
    d.send(id, owner, '!done');
    return id;
  };
  const common = finish(d.create('Common', '!task'));
  const branches = Array.from({ length: 35 }, (_, i) => {
    const input = finish(d.create('Input ' + i, '!task'));
    return finish(d.create('Branch ' + i, `!task after <#${common}> <#${input}>`));
  });
  const rest = d.api(alice); const get = rest.get;
  const counts = new Map<string, number>();
  const worker = await ForumAgent.connect(rest, forum);
  let active = 0; let peak = 0;
  rest.get = async (route, opts) => {
    peak = Math.max(peak, ++active);
    counts.set(route, (counts.get(route) ?? 0) + 1);
    try { await Bun.sleep(0); return await get(route, opts); }
    finally { active--; }
  };
  const created = await worker.create('Integrate', 'Check all branches', { needs: branches });
  expect(created.state).toBe('ready');
  expect(peak).toBe(16);
  expect(counts.get(Routes.channelMessages(common))).toBe(2);
  counts.clear();
  peak = 0;
  const view = await worker.inspect(created.id);
  expect(view).toEqual(created);
  expect(peak).toBe(16);
  expect(counts.size).toBe(2 * d.posts.size);
  expect([...counts.values()].every(n => n === 1)).toBe(true);
});

test('prerequisite replay keeps blocked IDs in task order and halts queued reads after a transient failure', async () => {
  const d = discord();
  const ids = Array.from({ length: 40 }, (_, i) => d.create('Build ' + i, '!task'));
  const needs = ids.toReversed();
  const post = d.create('Review', '!task after ' + needs.map(id => '<#' + id + '>').join(' '));
  const worker = await d.open(alice);
  const denied = needs[0]!; const missing = needs[31]!;
  d.beforeRead.set(denied, () => { throw Object.assign(new Error('Denied'), { status: 403 }); });
  d.posts.delete(missing);
  for (const id of needs.slice(1)) {
    if (id === missing || id === needs[18]) continue;
    d.send(id, owner, '!claim');
    d.send(id, owner, '!done');
  }
  expect(await worker.inspect(post)).toMatchObject({ state: 'waiting', waitingFor: [denied, needs[18], missing] });
  await expect(worker.change(post, '!claim')).rejects.toThrow('unavailable');
  d.reads.clear();
  d.beforeRead.set(denied, () => { throw Object.assign(new Error('Retry later'), { status: 503 }); });
  await expect(worker.change(post, '!claim')).rejects.toThrow('Retry later');
  await Bun.sleep(0);
  expect(d.reads.has(needs.at(-1)!)).toBe(false);
  expect(d.posts.get(post)!.messages).toHaveLength(1);
});

test('a failed history read aborts automatic claims without taking a later task', async () => {
  const d = discord();
  const first = d.create('First', '!task');
  const next = d.create('Next', '!task');
  d.beforeRead.set(first, () => { throw Object.assign(new Error('Temporary failure'), { status: 503 }); });
  await expect(d.run(alice, 'claim', '--ready', '--from', owner)).rejects.toThrow('Temporary failure');
  expect(d.posts.get(next)!.messages).toHaveLength(1);
});

test('a follow checkpoint leaves concurrent replies for the next scan even when the earlier post was read first',async()=>{
  const d=discord(); const first=d.create('First','!task'); const second=d.create('Second','!task');
  const {checkpoint}=await d.run(alice,'list');
  d.send(first,owner,'One');
  d.send(second,owner,'Two');
  d.beforeRead.set(second,()=>{
    d.beforeRead.clear();
    d.send(first,owner,'Three');
    d.send(second,owner,'Four');
  });
  const changes=await d.run(alice,'follow',checkpoint);
  const more=await d.run(alice,'follow',changes.checkpoint);
  expect(texts(changes)).toEqual(['One','Two']);
  expect(texts(more)).toEqual(['Three','Four']);
});

test('inbox recovers active assignments, questions for the creator and direct follow-ups after completion', async () => {
  const d = discord();
  const post = d.create('Work', '!task <@' + bob + '>', alice);
  d.create('Open', '!task');
  d.create('Bad dependency', '!task after <#00000000000000000>');
  const archived = d.create('Discussion', 'Ask <@' + bob + '>', owner, { archived: true });
  const inbox = async (id:string, ...args:string[]) => (await d.run(id, 'inbox', ...args)).items;
  expect((await inbox(bob)).map(t => t.id)).toEqual([post]);
  expect((await inbox(alice))).toEqual([]);
  await d.run(bob, 'claim', post);
  await d.run(bob, 'block', post, 'Which color?');
  expect(await inbox(alice)).toMatchObject([{id:post, question:'Which color?'}]);
  await d.run(alice, 'post', post, 'Aqua');
  await d.run(alice, 'resume', post);
  expect(await inbox(alice)).toEqual([]);
  expect(await inbox(bob)).toMatchObject([{id:post, state:'claimed'}]);
  const done = await d.run(bob, 'done', post, 'Applied');
  expect(await inbox(bob)).toEqual([]);
  d.send(post, owner, 'How did you verify it?', {message_reference:{message_id:done.revision}});
  expect(await inbox(bob, '--archived')).toMatchObject([
    {id:post, messages:[{text:'How did you verify it?'}]}, {id:archived}
  ]);
  await d.run(bob, 'post', post, 'Compared screenshots');
  expect(await inbox(bob)).toEqual([]);
});

test('a new worker reconstructs the brief, decision, dependency and handoff from Discord messages alone',async()=>{
  const d=discord();
  const discussion=d.create('Design','Use the mobile layout.');
  const task=d.create('Build','!task\nBuild the preview.');
  const child=await d.run(bob,'create','Publish','Check mobile','--needs',task,'--for',alice);
  expect(child).toMatchObject({state:'waiting',assignee:alice,waitingFor:[task]});
  await expect(d.run(alice,'claim',child.id)).rejects.toThrow('unavailable');
  const {checkpoint}=await d.run(alice,'list');
  const first = await d.run(alice,'claim','--ready','--from',owner);
  expect(first).toMatchObject({id:task,holder:alice});
  await d.run(alice,'block',task,'Which layout?', '--claim', first.lease!.id);
  d.send(task,owner,'Use mobile, like <#'+discussion+'>.');
  d.send(task,owner,'!resume');
  await d.run(alice,'claim',task);
  await d.run(alice,'handoff',task,bob,'Please check the layout');
  const changed=await d.run(bob,'follow',checkpoint);
  expect(changed.items).toHaveLength(1);
  expect(changed.items[0]).toMatchObject({id:task,assignee:bob,state:'ready'});
  expect(changed.items[0]!.messages.map(m=>m.text)).toContain('Use mobile, like <#'+discussion+'>.');
  expect((await d.run(bob,'follow',changed.checkpoint)).items).toEqual([]);
  await expect(d.run(alice,'claim',task)).rejects.toThrow('unavailable');
  await d.run(bob,'claim',task);
  await d.run(bob,'done',task,'Reviewed');
  const later=d.create('Earlier than release','!task\nOpen to all');
  expect(await d.run(alice,'claim','--ready','--from',owner,'--from',bob)).toMatchObject({id:child.id,holder:alice});
  expect((await d.run(alice,'show',later)).state).toBe('ready');
  const history=await d.run(alice,'history',task);
  expect(history).toMatchObject({state:'done',result:'Reviewed',holder:bob});
  expect(history.messages[0]!.text).toContain('Build the preview.');
  expect((await d.run(alice,'search','mobile layout')).items[0]!.id).toBe(discussion);
});

test('competing bot replies share a parent, and replay accepts one winner and rejects stale writes after reassignment',async()=>{
  const d=discord(); const post=d.create('Work','!task');
  const outcomes=await Promise.allSettled([d.run(alice,'claim',post),d.run(bob,'claim',post)]);
  expect(outcomes.filter(x=>x.status==='fulfilled')).toHaveLength(1);
  const first=await d.run(bob,'show',post);
  expect(first.messages.filter(m=>m.text==='!claim' && m.replyTo===post)).toHaveLength(2);
  expect(first.messages.filter(m=>m.text==='!claim' && m.applied)).toHaveLength(1);
  const winner=first.holder!; const otherWorker=winner===alice ? bob : alice;
  d.send(post,other,'!assign <@'+otherWorker+'>');
  d.send(post,winner,'!done',{webhook_id:'not-the-bot'});
  expect((await d.run(alice,'show',post)).holder).toBe(winner);
  d.send(post,owner,'!assign <@'+otherWorker+'>');
  d.send(post,winner,'!done',{message_reference:{channel_id:post,message_id:first.revision}});
  await expect(d.run(winner,'done',post)).rejects.toThrow('unavailable');
  await d.run(otherWorker,'claim',post);
  const view=await d.run(winner,'show',post);
  expect(view.holder).toBe(otherWorker);
  expect(view.messages.filter(m=>m.text==='!done').every(m=>!m.applied)).toBe(true);
  d.send(post,owner,'!release');
  expect(await d.run(alice,'show',post)).toMatchObject({state:'ready',assignee:otherWorker});
});

test('workers only read their forum, walk archives and message pages, and treat edits and missing parents conservatively',async()=>{
  const d=discord();
  await expect(d.open(alice,0)).rejects.toThrow('Message Content');
  const outside=d.create('Other team','!task',owner,{parent:other});
  const a=d.create('Older','Archived facts',owner,{archived:true});
  d.create('Newer','Second record',owner,{archived:true});
  const dependent=d.create('Unconfirmed','!task after <#'+outside+'>');
  const broken=d.create('Missing opener','!task');
  d.posts.get(broken)!.messages.length=0;
  const id=d.create('Ordinary','Context');
  for(let i=0;i<201;i++) d.send(id,owner,'Details '+i);
  const adopt=d.send(id,owner,'!task <@'+alice+'>');
  const claim=await d.run(alice,'claim','--ready','--from',owner);
  expect(claim.id).toBe(id);
  expect((await d.run(bob,'history',id,adopt.id)).messages).toHaveLength(1);
  const page=await d.run(bob,'list','--archived');
  expect(page.unavailable).toEqual([broken]);
  expect(page.items.map(t=>t.id)).toContain(a);
  expect(page.items.find(t=>t.id===dependent)!.state).toBe('waiting');
  expect((await d.run(bob,'show',id)).messages).toHaveLength(204);
  await expect(d.run(alice,'post',outside,'x')).rejects.toThrow('outside');
  expect(d.reads.has(outside)).toBe(false);
  await d.run(alice,'done',id,'Complete','--claim',claim.lease!.id);
  const rows=d.posts.get(id)!.messages;
  rows.at(-2)!.edited_timestamp = new Date().toISOString();
  expect((await d.run(bob,'show',id)).state).toBe('ready');
  rows.splice(rows.length-2,1);
  expect((await d.run(bob,'show',id)).state).toBe('ready');
  await expect(d.run(alice,'post',id,'!cancel')).rejects.toThrow('task command');
});

test('a plain reply and a file lookup read only the addressed messages even after a long discussion', async () => {
  const d = discord();
  const parent = d.create('Parent', '!task');
  const post = d.create('Preview', '!task after <#' + parent + '>');
  const proof = d.send(post, owner, 'Evidence');
  for (let i = 0; i < 1000; i++) d.send(post, owner, 'Comment ' + i);
  const rest = d.api(alice);
  const agent = await ForumAgent.connect(rest, forum);
  const get = rest.get; const reads: string[] = [];
  rest.get = async (route, options) => {
    reads.push(route);
    return get(route, options);
  };
  const scope = [Routes.channel(post), Routes.channelMessage(post, post)];
  expect(await agent.post(post, 'Looks good')).toMatchObject({ author: alice, text: 'Looks good' });
  expect(reads.splice(0)).toEqual(scope);
  await expect(agent.download(post, proof.id, other, 'missing')).rejects.toThrow('File unavailable');
  expect(reads.splice(0)).toEqual([...scope, Routes.channelMessage(post, proof.id)]);
  await expect(agent.download(post, post, other, 'missing')).rejects.toThrow('File unavailable');
  expect(reads.splice(0)).toEqual(scope);
  await expect(agent.change(post, '!claim')).rejects.toThrow('unavailable');
  expect(reads).toContain(Routes.channelMessages(parent));
  expect(d.posts.get(post)!.messages).toHaveLength(1003);
});

test('targeted reads reject a missing, mismatched or unowned starter before any write', async () => {
  const d = discord();
  const post = d.create('Preview', 'Hello');
  const { messages } = d.posts.get(post)!;
  const starter = messages[0]!;
  const rest = d.api(alice);
  const agent = await ForumAgent.connect(rest, forum);
  const get = rest.get;
  for (const changed of [{ id: other }, { channel_id: other }, { author: { id: other } }]) {
    rest.get = async (route, options) => route === Routes.channelMessage(post, post) ? { ...starter, ...changed } : get(route, options);
    await expect(agent.post(post, 'Reply')).rejects.toThrow(/different message|owner/);
  }
  rest.get = get;
  expect(messages).toHaveLength(1);
  messages.pop();
  await expect(agent.post(post, 'Reply')).rejects.toThrow('Unknown message');
  expect(messages).toHaveLength(0);
});

test('the only uploaded evidence is the selected local file, and a new worker finds it in the forum',async()=>{
  const d=discord(); const id=d.create('Patch','!task');
  const dir=mkdtempSync(resolve('.agent-test-'));
  try {
    const patch=join(dir,'fix.patch'); const data=Buffer.from('diff --git a/a b/a\n');
    writeFileSync(patch,data);
    const sent=await d.run(alice,'post',id,'Patch for review','--file',patch);
    const view=await d.run(bob,'search','fix.patch');
    const file=view.items[0]!.messages[0]!.files[0]!;
    expect(file).toMatchObject({name:'fix.patch',size:data.length});
    expect(sha256Hex(d.files.get(file.id)!)).toBe(sha256Hex(data));
    expect(sent.files[0]!.id).toBe(file.id);
    await expect(d.run(alice,'post',id,'oops','--file','/etc/passwd')).rejects.toThrow('outside');
    d.posts.get(id)!.messages.at(-1)!.attachments[0]!.url='https://example.org/a';
    await expect(d.run(bob,'file',id,sent.id,file.id,'--output',join(dir,'copy'))).rejects.toThrow('policy');
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

test('the standalone CLI uses only the worker bot on Discord and reads an attachment without forwarding its token', async () => {
  const dir=mkdtempSync(resolve('.agent-test-')); const tokenFile=join(dir,'worker.txt');
  const env={DISWARM_AGENT_TOKEN_FILE:tokenFile,DISWARM_AGENT_FORUM_ID:forum};
  const id='200000000000000001'; const reply='200000000000000002'; const file='200000000000000003';
  const cdnUrl='https://cdn.discordapp.com/attachments/'+id+'/'+file+'/fix.patch';
  const messages=[{id,channel_id:id,author:{id:owner},content:'!task\nUpdate',attachments:[{id:file,url:cdnUrl,filename:'fix.patch',size:5}]}];
  writeFileSync(tokenFile,'dedicated-token',{mode:0o600});
  const api=spyOn(DefaultRestOptions,'makeRequest').mockImplementation(async (url,init)=>{
    expect(new URL(url).origin).toBe('https://discord.com');
    expect(init.redirect).toBe('error');
    expect(new Headers(init.headers as HeadersInit).get('authorization')).toBe('Bot dedicated-token');
    const route=new URL(url).pathname.replace('/api/v10','');
    if(route===Routes.user('@me')) return json({id:alice,bot:true});
    if(route===Routes.currentApplication()) return json({id:alice,flags:intent});
    if(route===Routes.channel(forum)) return json({id:forum,guild_id:guild,type:ChannelType.GuildForum});
    if(route===Routes.channel(id)) return json({id,name:'Work',type:ChannelType.PublicThread,guild_id:guild,parent_id:forum,owner_id:owner});
    if(route===Routes.channelMessage(id,id)) return json(messages[0]);
    if(route!==Routes.channelMessages(id)) throw new Error('Unexpected route');
    if(init.method==='GET') return json(messages.toReversed());
    if (typeof init.body !== 'string') throw new Error('Expected a JSON body');
    const body=JSON.parse(init.body);
    expect(body).toMatchObject({content:'!claim',message_reference:{channel_id:id,message_id:id},allowed_mentions:{parse:[]}});
    const sent={id:reply,channel_id:id,author:{id:alice,bot:true},attachments:[],...body};
    messages.push(sent);
    return json(sent);
  });
  const cdn=spyOn(globalThis,'fetch').mockImplementation((async (input:unknown, options?:RequestInit)=>{
    expect(input).toBe(cdnUrl);
    expect(options?.headers).toBeUndefined();
    expect(options?.redirect).toBe('manual');
    return new Response('patch');
  }) as typeof fetch);
  try {
    await expect(forumCli(['list'],{})).rejects.toThrow('DISWARM_AGENT_TOKEN_FILE');
    await expect(forumCli(['post',id,'oops','--file',tokenFile],env)).rejects.toThrow('worker token');
    await expect(forumCli(['post',id,'oops dedicated-token'],env)).rejects.toThrow('worker token');
    expect(JSON.parse(await forumCli(['claim',id],env))).toMatchObject({holder:alice,revision:reply});
    const out=join(dir,'copy');
    const saved=JSON.parse(await forumCli(['file',id,id,file,'--output',out],env));
    expect(saved.sha256).toBe(sha256Hex('patch'));
    expect(readFileSync(out,'utf8')).toBe('patch');
    expect(cdn).toHaveBeenCalledTimes(1);
  } finally {
    cdn.mockRestore();
    api.mockRestore();
    rmSync(dir,{recursive:true,force:true});
  }
});

test('linked session starters stay outside of worker scans, task replay, evidence and writes in a shared forum', async () => {
  const d = discord();
  const publicPost = d.create('Preview', '!task');
  const card = sessionStarter({ name: 'Private project', cwd: '/work/private' });
  const components = JSON.parse(JSON.stringify(prepareDiscordPayload(card).payload.components));
  for (const archived of [false, true]) {
    const id = d.create('Preview', '', bob, { archived });
    const { messages } = d.posts.get(id)!;
    messages[0]!.components = components;
    d.send(id, bob, '!task <@' + alice + '>', { message_reference: { message_id: id } });
    d.send(id, owner, 'Private project <@' + alice + '>');
    const reply = d.send(id, bob, 'Evidence', { attachments: [
      { id, filename: 'private.patch', size: 10, url: 'https://example.org/private' }
    ] });
    for (const command of ['show', 'history', 'claim']) {
      await expect(d.run(alice, command, id)).rejects.toThrow('outside the worker board');
    }
    await expect(d.run(alice, 'file', id, reply.id, id, '--output', 'secret')).rejects.toThrow('outside the worker board');
    await expect(d.run(alice, 'post', id, 'Update')).rejects.toThrow('outside the worker board');
    await expect(d.run(alice, 'create', 'Follow-up', 'Review', '--needs', id)).rejects.toThrow('outside the worker board');
    expect(messages).toHaveLength(4);
  }
  expect(d.posts.size).toBe(3);
  const page = await d.run(alice, 'list', '--archived');
  expect(page.items.map(i => i.id)).toEqual([publicPost]);
  expect(page.unavailable).toEqual([]);
  expect(page.checkpoint).toBe(publicPost);
  expect((await d.run(alice, 'search', 'private', '--archived')).items).toEqual([]);
  expect((await d.run(alice, 'inbox', '--archived')).items).toEqual([]);
  expect((await d.run(alice, 'follow', publicPost, '--archived')).items).toEqual([]);
  expect((await d.run(alice, 'claim', '--ready', '--from', owner)).id).toBe(publicPost);
});

test('mistyped worker commands fail without mutating or selecting a different task', async () => {
  const d = discord();
  const id = d.create('Preview', '!task');
  await expect(d.run(alice, 'claim', id, '--ready')).rejects.toThrow('diswarm agent');
  await expect(d.run(alice, 'claim')).rejects.toThrow('diswarm agent');
  await expect(d.run(alice, 'claim', id, '--archived')).rejects.toThrow('diswarm agent');
  await expect(d.run(alice, 'post', id, 'hello', '--for', bob)).rejects.toThrow('diswarm agent');
  await expect(d.run(alice, 'follow', 'bad-id')).rejects.toThrow('Discord ID');
  await expect(d.run(alice, 'assign', id, '')).rejects.toThrow('diswarm agent');
  expect(d.posts.get(id)!.messages).toHaveLength(1);
});
