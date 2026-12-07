import { startLinearFixture } from './swarm-linear-fixture.js';
import { PilotForum } from './swarm-forum.js';
import { downloadBoardAttachment } from '../src/inbound-media.js';
import { openBoardConnection } from '../src/board-connect.js';
import { profilePhone } from './swarm-profile-fixture.js';
import type { Config } from '../src/config.js';
import { chatDevice } from './swarm-chat-fixture.js';
import { interactSpaces } from '../src/discord-spaces.js';
import { Client, ClientUser, ChannelType, Routes, type AutocompleteInteraction, type APIMessage } from 'discord.js';
import { discordDecisionAccess } from '../src/discord-decisions.js';
import { discordDirectoryNames } from '../src/discord-directory.js';
import { autocompleteSpaceRecipient } from '../src/discord-mention-picker.js';
import { discordToken, registryPath } from '../src/install.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { copyRegular, present } from '../src/board-backup.js';
import { BoardService } from '../src/board-service.js';
import { Store } from '../src/store.js';

const [fixture, binary, extra] = process.argv.slice(2);
if (!fixture || !binary)
  throw new Error('Use bun scripts/verify-swarm-spaces-backup.ts PILOT_RESULT_DIRECTORY STANDALONE_BINARY');
const pilot = resolve(fixture),
  executable = resolve(binary);
const result = JSON.parse(await readFile(join(pilot, 'result.json'), 'utf8'));
const proof = result.spaceReceipt,
  forum = result.forumReceipt.forum;
assert(proof && proof.channel === result.forumReceipt.post && proof.reviewedPatchSha256 === result.sha256);
if(extra==='--guild-linear-mirror')assert(result.linearMirrorReceipt,'A Linear mirror pilot is required.');
if(extra==='--guild-linear') assert(result.linearReceipt,'A Linear source pilot is required.');
if(extra==='--guild-thread') assert(result.threadReceipt,'An exact-reply pilot is required.');
if(extra==='--guild-composer') assert(result.composerReceipt,'The display profile composer pilot is required.');
if(extra==='--guild-profile') assert(result.profileReceipt,'The participant profile pilot is required.');
if(extra==='--guild-enrollment-channels')assert(result.startingReceipt,'The starting-channel pilot is required.');
if(extra==='--guild-enrollment')assert(result.enrollmentReceipt,'The enrollment pilot is required.');
if(extra==='--guild-guest')assert(result.guestReceipt,'The guest pilot is required.');
if(extra==='--guild-reader')assert(result.readerReceipt,'The reader pilot is required.');
const owner = proof.actor.slice('discord:'.length),
  viewer = { member: owner };
const scratch = await mkdtemp(join(tmpdir(), 'dx-space-restore-')),
  config = join(scratch, 'discordex.config.json'),
  key = join(pilot, 'replacement-agent.key');
const native = join('board', 'spaces', forum);
// Hash the stopped source files as well as checking what a restored reader can see.
async function sourceSnapshotDigest() {
  const files = ['board.sqlite'];
  for (const sidecar of ['board.sqlite-wal','board.sqlite-shm','board.sqlite-journal'])
    if (await present(join(pilot,sidecar))) files.push(sidecar);
  for await (const file of new Bun.Glob('**/*').scan({cwd:join(pilot,native),onlyFiles:true,dot:true}))
    files.push(join(native,file));
  const digest=createHash('sha256');
  for(const file of files.sort()) {
    const body=createHash('sha256');
    for await (const chunk of Bun.file(join(pilot,file)).stream()) body.update(chunk);
    digest.update(file).update('\0').update(body.digest());
  }
  return digest.digest('hex');
}
async function restoreSnapshot() {
  const dir = await mkdtemp(join(scratch, 'state-'));
  await copyRegular(join(pilot, 'board.sqlite'), registryPath(dir));
  if (await present(join(pilot, 'board.sqlite-wal')))
    await copyRegular(join(pilot, 'board.sqlite-wal'), registryPath(dir) + '-wal');
  await copyRegular(join(pilot, native), join(dir, native));
  if (result.historyReceipt) {
    const archives = join('board', 'history', forum);
    await copyRegular(join(pilot, archives), join(dir, archives));
  }
  return dir;
}
async function withService(
  dir: string,
  enabled: boolean,
  work: (board: BoardService, read: (...args: string[]) => Promise<any>, host: (...args: string[]) => Promise<any>) => Promise<void>,
  guildClient?: Client,
  operators?: string[],
  linear?: ReturnType<typeof startLinearFixture>
) {
  const staff=result.memberReceipt?[owner,result.memberReceipt.operator]:[owner];
  const members=[...staff,...[result.guestReceipt?.owner,result.startingReceipt?.owner,result.profileReceipt?.viewer,result.composerReceipt?.guest,result.threadReceipt?.guest].filter(Boolean)];
  await writeFile(
    config,
    JSON.stringify({
      guildId: result.forumReceipt.guild,
      channelId: proof.channel,
      boardForumId: forum,
      stateDir: dir,
      boardSpaces: enabled, boardLinearSources:linear?[linear.source]:undefined, boardLinearWebhookPort:linear?0:undefined,
      boardRequireEnrollmentInvite: !!(result.enrollmentReceipt || result.startingReceipt),
      boardDirectMessages:enabled && !!result.dmReceipt,
      boardOperatorUserIds: operators ?? staff,
      allowedUserIds: members,
      approverUserIds: [owner]
    })
  );
  const store = new Store(registryPath(dir));
  const board = new BoardService(
    store,
    forum,
    () => {},
    { projectRoots: [], boardNotes: false, boardSpaces: enabled, boardLinearSources:linear?[linear.source]:undefined, boardLinearWebhookPort:linear?0:undefined, boardRequireEnrollmentInvite: !!(result.enrollmentReceipt || result.startingReceipt), boardDirectMessages:enabled && !!result.dmReceipt, boardOperatorUserIds: operators ?? staff,allowedUserIds:members },
    guildClient
      ? (member,channel,mode,message) => discordDecisionAccess(
          guildClient, {guildId:result.forumReceipt.guild,allowedUserIds:members,boardForumId:forum},
          member === result.memberReceipt?.operator || member === result.guestReceipt?.owner || member === result.startingReceipt?.owner || member === result.profileReceipt?.viewer || member === result.composerReceipt?.guest || member === result.threadReceipt?.guest ? owner : member, channel, mode, message)
      : async (id) => members.includes(id),
    undefined,guildClient?(kind,id)=>discordDirectoryNames(guildClient,result.forumReceipt.guild,forum,kind,id):undefined,undefined,linear?.request
  );
  try {
    board.listen(dir);
    const host = async (...args:string[]) => {
      const cmd = Bun.spawn([executable, 'board', ...args], {
        cwd: scratch,
        env: { PATH: '/usr/bin:/bin', DISWARM_CONFIG: config },
        stdout: 'pipe',
        stderr: 'pipe'
      });
      const [out, err, code] = await Promise.all([
        new Response(cmd.stdout).text(),
        new Response(cmd.stderr).text(),
        cmd.exited
      ]);
      if (code) throw new Error(err.trim());
      return JSON.parse(out);
    };
    await work(board, (...args)=>host('space',...args,'--credential-file',key), host);
  } finally {
    await board.close();
    store.close();
  }
}
async function channelHistory(board: BoardService) {
  const entries: {id:string; text:string}[] = [];
  let cursor: string | null = '0';
  do {
    const page = await board.spaces!.history(viewer, proof.board, proof.path, cursor);
    entries.push(...page.items);
    cursor = page.next;
  } while (cursor);
  return entries;
}
async function pilotClient() {
  const client = new Client({ intents: [] });
  try {
    const token = discordToken();
    assert(token, 'A configured Discord bot is required.');
    client.rest.setToken(token);
    const parent = (await client.rest.get(Routes.channel(forum))) as {
      type: number;
      name: string;
      guild_id: string;
    };
    assert(
      parent.type === ChannelType.GuildForum &&
        parent.name === 'swarm-pilot' &&
        parent.guild_id === result.forumReceipt.guild
    );
    client.user = Reflect.construct(ClientUser as Function, [client, await client.rest.get(Routes.user('@me'))]);
    assert.equal(client.user!.id, owner);
    await client.guilds.fetch(parent.guild_id);
    return client;
  } catch (error) {
    await client.destroy();
    throw error;
  }
}

async function readReviewedFile(guild:Client,copy:string,post:string,size:number,file:string) {
  const candidate = await guild.rest.get(Routes.channelMessage(post, result.forumReceipt.candidate)) as APIMessage;
  const verdict = await guild.rest.get(Routes.channelMessage(post, result.forumReceipt.verdict)) as APIMessage;
  assert([candidate, verdict].every(message => message.channel_id === post && message.author.id === owner));
  const registry = new Store(registryPath(copy));
  let attachments;
  try { attachments = JSON.parse(registry.getMeta('attachments:' + post + ':' + candidate.id) ?? '[]'); }
  finally { registry.close(); }
  assert.equal(attachments.length, 1);
  assert.equal(attachments[0].id, result.forumReceipt.attachment);
  const transport = await PilotForum.connect(result.forumReceipt.guild, forum);
  const {bytes} = await transport.candidate(post, candidate.id, attachments[0], size);
  assert(bytes.equals(await readFile(join(pilot, file))));
}

try {
  const originalDigest = result.profileReceipt?.picture || result.composerReceipt || result.threadReceipt || result.linearReceipt || result.linearMirrorReceipt ? await sourceSnapshotDigest() : undefined;
  const recovered = await restoreSnapshot();
  const originalIds: string[] = [proof.evidence, proof.workerEntry, ...(proof.protocol ? [proof.protocol.reply] : [])];
  if(result.linearMirrorReceipt){
    const r=result.linearMirrorReceipt,copy=await restoreSnapshot();
    const guild=extra==='--guild-linear-mirror'?await pilotClient():undefined;
    const remote=startLinearFixture(true);
    const {source}=remote;const binding={key:source.installation,channel:r.path};
    assert.deepEqual([r.task,r.post,r.reviewed,r.file,r.patchSha256],[result.task,proof.channel,proof.protocol.reply,proof.protocol.file,result.sha256]);
    try{
      if(guild)await readReviewedFile(guild,copy,r.post,r.bytes,'mirror-reviewed.patch');
      await withService(copy,true,async(board,worker)=>{
        const spaces=board.spaces!, port=spaces.linearMirrors!.port!;
        assert.equal(await remote.send(port,remote.event('Issue','create')),404);
        await assert.rejects(worker('thread',r.board,r.path,r.root),/unavailable/i);
        const access=await spaces.grant(viewer,r.board,r.path,'agent:'+r.agent,'reader','restored-mirror-lane');
        const before=await worker('thread',r.board,r.path,r.root);
        assert.equal(before.items[0].id,r.parent);assert(before.items[0].deleted);
        assert.equal(before.items[1].id,r.child);assert.equal(before.items[1].replyTo,r.parent);
        assert(before.items[1].text.includes(r.marker));
        const grant=await spaces.install(viewer,r.board,{...binding,agent:r.agent,platform:'linear',destination:'-'},'restored-mirror-install');
        const status=async()=>(await spaces.integrationStatus(viewer,r.board,r.path))[0]!.linearMirror!;
        const stopped=await status();assert(!stopped.enabled);
        await spaces.changeLinearMirror(viewer,r.board,{...binding,grant:grant.id},stopped.version,'start');
        remote.mirrorIssue.title='Reconciled after restoration';remote.mirrorIssue.description=r.marker;
        assert.equal(await remote.send(port,remote.event('Issue','update'),'restored-event'),202);
        const end=Date.now()+15000;
        while((await status()).counts.imported!==1){assert(Date.now()<end,'Restored Linear update timed out');await Bun.sleep(100);}
        const after=await worker('thread',r.board,r.path,r.root);
        assert(after.root.text.includes('Reconciled after restoration'));assert.equal(after.items.length,2);
        assert.equal((await worker('threads',r.board,r.path)).items.length,1);
        await spaces.revoke(viewer,r.board,grant.id,'restored-mirror-revoke');
        await spaces.revoke(viewer,r.board,access.id,'restored-reader-end');
        await assert.rejects(worker('thread',r.board,r.path,r.root),/unavailable/i);
      },guild,undefined,remote);
    }finally{remote.close();await guild?.destroy();}
  }
  if (result.linearReceipt) {
    const r=result.linearReceipt, copy=await restoreSnapshot();
    assert.deepEqual([r.task,r.post,r.reviewed,r.file,r.patchSha256],[result.task,proof.channel,proof.protocol.reply,proof.protocol.file,result.sha256]);
    const guild=extra==='--guild-linear' ? await pilotClient() : undefined;
    const provider=startLinearFixture();
    const marker='Private Linear source · '+r.task+' · '+r.patchSha256;
    provider.setMarker(marker);
    try {
      if (guild) await readReviewedFile(guild,copy,r.post,r.bytes,'linear-reviewed.patch');
      await withService(copy,true,async(board,read)=>{
        const spaces=board.spaces!;
        const spec={key:r.key,platform:'linear',channel:r.path,agent:r.agent,destination:'-'};
        const readIssue=()=>read('linear-read',r.board,r.path,r.key,'ENG-100');
        await assert.rejects(readIssue(),/unavailable/i);
        assert.equal(provider.requests,0);
        const fresh=await spaces.install(viewer,r.board,spec,'restored-linear-installation');
        assert(![r.grant,r.replacement].includes(fresh.id));
        const first=await readIssue();
        assert.equal(first.issue.id,r.issueId);
        assert.equal(first.issue.description,marker);
        const more=await read('linear-read',r.board,r.path,r.key,'ENG-100','--cursor',first.next);
        assert.equal(first.comments.length+more.comments.length,r.comments);
        assert.equal(first.comments.at(-1).id,more.comments[0].parent.id);
        assert.deepEqual((await spaces.history(viewer,r.board,r.path)).items,[]);
        await spaces.revoke(viewer,r.board,fresh.id,'restored-linear-withdraw');
        await assert.rejects(readIssue(),/unavailable/i);
      },guild,undefined,provider);
    } finally {provider.close(); await guild?.destroy();}
  }
  if (result.threadReceipt) {
    const r = result.threadReceipt,
      copy = await restoreSnapshot(),
      actor = 'agent:' + r.agent;
    assert.deepEqual(
      [r.task, r.post, r.root, r.reviewed, r.patchSha256],
      [result.task, proof.channel, proof.evidence, proof.protocol.reply, result.sha256]
    );
    originalIds.push(r.human, r.worker);
    const guild = extra === '--guild-thread' ? await pilotClient() : undefined;
    try {
      if (guild) await readReviewedFile(guild, copy, r.post, r.bytes, 'thread-reviewed.patch');
      await withService(
        copy,
        true,
        async (board, worker) => {
          const spaces = board.spaces!;
          await assert.rejects(worker('thread', r.board, r.path, r.worker), /unavailable/i);
          await assert.rejects(spaces.threads({ member: r.guest }, r.board, r.path), /unavailable/i);
          await spaces.grant(viewer, r.board, r.path, actor, 'writer', 'restored-thread-writer');
          const old = await worker(
            'reply',
            r.board,
            r.path,
            r.human,
            r.body + ' worker',
            '--as',
            'reviewer',
            '--request-id',
            'thread-worker-proof'
          );
          assert.equal(old.id, r.worker);
          const view = await worker('thread', r.board, r.path, r.worker);
          assert.deepEqual([view.root.id, view.parent, view.replies, view.participants], [r.root, r.human, 3, 2]);
          assert.deepEqual(
            view.items.map((m: any) => [m.id, m.replyTo]),
            [
              [r.reviewed, r.root],
              [r.human, r.reviewed],
              [r.worker, r.human]
            ]
          );
          const output = join(scratch, 'restored-thread.patch');
          await worker('file', r.board, r.path, r.reviewed, r.file, '--output', output);
          assert((await readFile(output)).equals(await readFile(join(pilot, 'candidate.patch.txt'))));
          const phone = profilePhone(
            () => board,
            { guildId: result.forumReceipt.guild, boardForumId: forum } as Config,
            r.post,
            owner
          );
          const lane = await phone({ command: 'space', strings: { board: r.board, path: r.path } });
          const choice = lane.controls
            .find((c: any) => c.placeholder === 'Open a message')
            .options.find((o: any) => o.label.startsWith(r.worker + ' ·'));
          assert(choice);
          const detail = await phone({ select: lane.control('Open a message'), values: [choice.value] });
          const form = await phone({ button: detail.control('Reply to #' + r.worker) });
          const sent = await phone({
            submit: form.modal.custom_id,
            fields: { body: 'Follow-up after restart' },
            selectedFields: { as: ['self'] },
            id: 'restore-thread-reply'
          });
          assert.equal(sent.embeds[0].description, 'Follow-up after restart');
        },
        guild
      );
      await withService(
        copy,
        true,
        async (_, worker) => {
          const first = await worker('thread', r.board, r.path, r.worker);
          const latest = await worker('thread',r.board,r.path,r.root,'--cursor','latest');
          assert.deepEqual(latest.items.map((m:any)=>m.text).slice(-1),['Follow-up after restart']);
          assert.equal(first.next, r.worker);
          assert.equal(first.replies, 4);
          const next = await worker('thread', r.board, r.path, r.root, '--cursor', first.next);
          assert.deepEqual(
            next.items.map((m: any) => [m.replyTo, m.text]),
            [[r.worker, 'Follow-up after restart']]
          );
        },
        guild
      );
    } finally {
      await guild?.destroy();
    }
  }
  if (result.composerReceipt) {
    const r = result.composerReceipt, actor = 'agent:' + r.agent;
    assert.equal(r.task, result.task);
    assert.equal(r.post, proof.channel);
    assert.equal(r.patchSha256, result.sha256);
    assert.equal(r.reviewedMessage, proof.protocol.reply);
    const copy = await restoreSnapshot();
    const guild = extra === '--guild-composer' ? await pilotClient() : undefined;
    try {
      if (guild) await readReviewedFile(guild,copy,r.post,r.bytes,'composer-reviewed.patch');
      await withService(copy, true, async (board, worker) => {
        const spaces = board.spaces!;
        await assert.rejects(worker('profiles', r.board, r.path), /unavailable/i);
        await assert.rejects(spaces.composerProfiles({member:r.guest}, r.board, r.path), /unavailable/i);
        const phone = profilePhone(() => board, {guildId:result.forumReceipt.guild, boardForumId:forum} as Config, r.post, owner);
        const page = await phone({command:'space', strings:{board:r.board, path:r.path}});
        const picker = await phone({button:page.control('Write')});
        const options = picker.modal.components.find((c:any) => c.component?.custom_id === 'as').component.options;
        assert(options.some((o:any) => o.value === 'profile:' + r.alias));
        const entries = await channelHistory(board);
        assert.deepEqual(entries.slice(0,originalIds.length).map(m => m.id),originalIds);
        const authored = entries.slice(originalIds.length);
        assert.deepEqual(authored.map(m => m.text), [r.body, r.body + ' again', r.body + ' worker']);
        assert.equal(authored[2]!.id, r.workerMessage);
        originalIds.push(...authored.map(m => m.id));
        await spaces.grant(viewer, r.board, r.path, actor, 'writer', 'restore-composer');
        assert((await worker('profiles', r.board, r.path)).includes(r.alias));
        const sent = await worker('message', r.board, r.path, r.workerMessage);
        assert.deepEqual([sent.participant.actor, sent.participant.via, sent.participant.avatar], [actor, r.alias, r.workerURL]);
        const output = join(scratch, 'composer.patch');
        await worker('file', r.board, r.path, r.reviewedMessage, r.file, '--output', output);
        assert((await readFile(output)).equals(await readFile(join(pilot, 'candidate.patch.txt'))));
        await worker('post', r.board, r.path, 'New picture', '--as', r.alias, '--avatar', r.url, '--request-id', 'restore-new-picture');
      }, guild);
      await withService(copy, true, async (_, worker) => {
        const replay = await worker('post', r.board, r.path, r.body + ' worker', '--as', r.alias,
          '--avatar', r.workerURL, '--request-id', 'pilot-worker-profile');
        assert.equal(replay.id, r.workerMessage);
        const next = await worker('post', r.board, r.path, 'Remembered picture', '--as', r.alias, '--request-id', 'restore-remember');
        const message = await worker('message', r.board, r.path, next.id);
        assert.equal(message.participant.avatar, r.url);
      }, guild);
    } finally { await guild?.destroy(); }
  }
  if(result.profileReceipt) {
    const r=result.profileReceipt,copy=await restoreSnapshot(),actor='agent:'+r.agent;
    assert.equal(r.task,result.task);assert.equal(r.post,proof.channel);assert.equal(r.sha256,result.sha256);
    const guild=extra==='--guild-profile'?await pilotClient():undefined;
    try {
      if(guild && r.picture) {
        const get=(id:string)=>guild.rest.get(Routes.channelMessage(r.post,id)) as Promise<APIMessage>;
        const [sample,candidate,verdict]=await Promise.all([get(r.picture.message),get(result.forumReceipt.candidate),get(result.forumReceipt.verdict)]);
        assert([sample,candidate,verdict].every(m=>m.channel_id===r.post && m.author.id===owner));
        assert(sample.attachments.some(a=>a.id===r.picture.firstUpload));
        const thumbnail=sample.embeds[0]?.thumbnail;
        assert(thumbnail && thumbnail.width===56 && thumbnail.height===56);
        const image=await downloadBoardAttachment({name:'second.png',url:thumbnail.url,size:0,contentType:'image/png'},256*1024);
        assert.equal(createHash('sha256').update(image).digest('hex'),r.picture.sha256);
        const registry=new Store(registryPath(copy));
        let uploaded;
        try { uploaded=JSON.parse(registry.getMeta('attachments:'+r.post+':'+candidate.id)??'[]'); }
        finally { registry.close(); }
        assert.equal(uploaded.length,1);
        assert.equal(uploaded[0].id,result.forumReceipt.attachment);
        const pilotForum=await PilotForum.connect(result.forumReceipt.guild,forum);
        const {bytes}=await pilotForum.candidate(r.post,candidate.id,uploaded[0],result.forumReceipt.bytes);
        assert.equal(createHash('sha256').update(bytes).digest('hex'),result.sha256);
      }
      await withService(copy,true,async(board,worker,host)=>{
        const spaces=board.spaces!;
        await assert.rejects(worker('profile',r.board,'me'),/unavailable/i);
        await assert.rejects(spaces.profile({member:r.viewer},r.board,actor,r.path),/unavailable/i);
        const original=await spaces.profile({member:owner},r.board,actor);
        assert.equal(original.activity.count,r.full);
        if(r.via)assert.deepEqual(original.activity.via,[{profile:r.via,count:1}]);
        if(r.picture) {
          assert.equal(original.picture.source,'upload'); assert.equal(original.picture.sha256,r.picture.sha256);
          assert.equal(original.picture.revision,r.picture.revision);
          const history=await spaces.history({member:owner},r.board,r.hidden);
          const signed=history.items.find(m=>m.author===actor+' via '+r.via);
          assert(signed);
          const signedMessage=await spaces.message({member:owner},r.board,r.hidden,signed.id);
          assert(!('history' in signedMessage) && signedMessage.participant?.actor===actor && signedMessage.participant.via===r.via);
          await assert.rejects(worker('history',r.board,r.hidden),/unavailable/i);
          await assert.rejects(worker('picture',r.board,'me','--output',join(scratch,'withdrawn-picture.png')),/unavailable/i);
        }
        assert.equal(original.runtime?.fields.version,'verified-transport-only');
        const phone=profilePhone(()=>board,{guildId:result.forumReceipt.guild,boardForumId:forum} as Config,r.post,owner);
        const card=await phone({command:'directory',strings:{profile:actor}});
        const download=await phone({button:card.control('Download details')});
        const forumProfile=JSON.parse(download.files[0].attachment.toString());
        assert.equal(forumProfile.actor,actor);assert.equal(forumProfile.activity.count,r.forumCount);
        await spaces.grant({member:owner},r.board,r.path,actor,'reader','restore-profile-reader');
        const scoped=await worker('profile',r.board,'me');
        assert.equal(scoped.activity.count,r.partial);
        assert.deepEqual(scoped.activity.via,[]);
        assert.deepEqual(scoped.activity.channels.map((c:any)=>c.channel),[r.path]);
        if(r.picture) {
          const out=join(scratch,'restored-picture.png');
          assert.equal((await worker('picture',r.board,'me','--output',out)).sha256,r.picture.sha256);
          assert((await readFile(out)).equals(await readFile(join(pilot,'profile-picture.png'))));
          assert((card.files[0].attachment as Buffer).equals(await readFile(out)));
          const priorMessage=await worker('message',r.board,r.path,r.message);
          assert.equal(priorMessage.participant.actor,actor);
          assert.equal(priorMessage.participant.picture.sha256,r.picture.sha256);
          const channelCard=await phone({command:'space',strings:{board:r.board,path:r.path}});
          const item=channelCard.controls.find((c:any)=>c.placeholder==='Open a message')?.options.find((o:any)=>o.label.startsWith(r.message+' ·'));
          assert(item,'Reviewed message is missing from its original channel page.');
          const messageCard=await phone({select:channelCard.control('Open a message'),values:[item.value]});
          assert((messageCard.files[0].attachment as Buffer).equals(await readFile(out)));
          assert.equal(messageCard.embeds[0].author.icon_url,'attachment://'+messageCard.files[0].name);
          const sdk=await openBoardConnection(copy,r.board,r.path,key);
          try {
            const mark=await fetch(sdk.url+'/avatars/codex',{headers:{authorization:'Bearer '+sdk.token}});
            assert(mark.ok && mark.headers.get('content-type')?.includes('image/svg+xml'));
            assert((await mark.text()).includes('<svg'));
          } finally {await sdk.close();}
          await host('picture','remove','--request-id','restored-picture-remove','--credential-file',key);
        }
        const output=join(scratch,'profile-recovered.patch');
        await worker('file',r.board,r.path,r.message,r.file,'--output',output);
        assert((await readFile(output)).equals(await readFile(join(pilot,'candidate.patch.txt'))));
        await host('runtime','set','null','--request-id','restored-clear','--credential-file',key);
      },guild);
      await withService(copy,true,async(_,worker,host)=>{
        await host('runtime','set',JSON.stringify({harness:'pilot fixture',model:'declared-model',tools:['bun']}),'--request-id','profile-description','--credential-file',key);
        const view=await worker('profile',r.board,'me');
        assert.equal(view.runtime,null);
        if(r.picture) {
          await host('picture','set','--file',join(pilot,'pilot-replacement.png'),'--request-id','stored-picture','--credential-file',key);
          const restored=await worker('profile',r.board,'me');
          assert.equal(restored.picture.source,'pattern'); assert.equal(restored.picture.seed,r.picture.seed);
          assert.equal(restored.picture.revision,r.picture.revision+1);
          const priorMessage=await worker('message',r.board,r.path,r.message);
          assert.equal(priorMessage.participant.actor,actor);
          assert.equal(priorMessage.participant.picture.source,'pattern');
        }
        assert.equal(view.activity.count,r.partial);
      },guild);
    } finally {await guild?.destroy();}
  }
  if (result.startingReceipt) {
    const r = result.startingReceipt, dir = await restoreSnapshot();
    assert.equal(r.task, result.task);
    assert.equal(r.post, proof.channel);
    assert.equal(r.sha256, result.sha256);
    const guild = extra === '--guild-enrollment-channels' ? await pilotClient() : undefined;
    const pool = join(pilot, 'starting-invite.key'), first = join(pilot, 'starting-worker.key');
    const second = join(pilot, 'starting-second.key'), third = join(scratch, 'third.key');
    const patch = await readFile(join(pilot, 'candidate.patch.txt'));
    const joinArgs = (name: string, key: string) => ['enrollment','join',name,'--invite-file',pool,'--credential-file',key];
    let thirdAgent: string;
    try {
      await withService(dir, false, async (board, _, host) => {
        assert.equal((await host(...joinArgs('first', first))).agent, r.first);
        await assert.rejects(host(...joinArgs('third', third)), /unavailable/i);
        assert.equal((await board.enrollmentInvites.inspect(owner, r.id)).used, 2);
      }, guild);
      await withService(dir, true, async (board, _, host) => {
        const access = async (action: 'invite-read'|'invite-write') => {
          const spaces = board.spaces!, target = 'discord:' + r.owner;
          const {panel} = await spaces.guestAccess(owner, r.secondBoard, target, action, r.notes);
          await spaces.guestAccess(owner, r.secondBoard, target, action, r.notes, {panel:panel!,request:'restore-'+action});
        };
        const download = async (key: string, file: string) => {
          const dest = join(scratch, file);
          await host('space','file',r.board,r.path,r.message,r.file,'--output',dest,'--credential-file',key);
          assert((await readFile(dest)).equals(patch));
        };
        assert.equal((await board.enrollmentInvites.history(owner, r.id, 0)).channelCount, 2);
        await assert.rejects(host('space','history',r.board,r.path,'--credential-file',first), /unavailable/i);
        await host('space','post',r.secondBoard,r.notes,'Restored permission','--credential-file',first);
        await assert.rejects(host('space','history',r.secondBoard,r.hidden,'--credential-file',first), /unavailable/i);
        await download(second, 'second-download.patch');
        await access('invite-read');
        await assert.rejects(host(...joinArgs('third', third)), /unavailable/i);
        assert.equal((await board.enrollmentInvites.inspect(owner, r.id)).used, 2);
        await access('invite-write');
        thirdAgent = (await host(...joinArgs('third', third))).agent;
        await download(third, 'third-download.patch');
        await assert.rejects(host('space','post',r.board,r.path,'read only','--credential-file',third), /unavailable/i);
      }, guild);
      await withService(dir, true, async (board, _, host) => {
        assert.equal((await host(...joinArgs('third', third))).agent, thirdAgent);
        await assert.rejects(host(...joinArgs('fourth', join(scratch,'fourth.key'))), /used up/i);
        assert.equal((await board.enrollmentInvites.inspect(owner, r.id)).used, 3);
      }, guild);
    } finally { await guild?.destroy(); }
  }
  if (result.enrollmentReceipt) {
    const r=result.enrollmentReceipt, dir=await restoreSnapshot();
    assert.equal(r.task,result.task);assert.equal(r.post,proof.channel);assert.equal(r.sha256,result.sha256);
    const pool=join(pilot,'enrollment-pool.key'), first=join(pilot,'enrollment-first.key'), second=join(scratch,'enrollment-second.key');
    const guild=extra==='--guild-enrollment'?await pilotClient():undefined;
    let secondAgent='';
    try {
      await withService(dir,true,async(board,_,host)=>{
        const data=await board.enrollmentInvites.inspect(owner,r.invitation);
        assert.equal(data.state,'revoked');
        assert.deepEqual((await board.enrollmentInvites.history(owner,r.invitation,0)).agents.map(a=>a.agent),[r.agent]);
        await assert.rejects(host('pair',owner,'unexpected','--credential-file',join(scratch,'uninvited.key')),/owner-approved/);
        await assert.rejects(host('enrollment','join','--invite-file',join(pilot,'enrollment-invitation.key'),'--credential-file',join(scratch,'refused.key')),/unavailable/i);
        const dest=join(scratch,'enrolled.patch');
        await host('space','file',r.board,r.path,r.message,r.file,'--output',dest,'--credential-file',join(pilot,'enrollment-worker.key'));
        assert((await readFile(dest)).equals(await readFile(join(pilot,'candidate.patch.txt'))));
        assert.equal((await host('enrollment','join','FIRST','--invite-file',pool,'--credential-file',first)).agent,r.first);
        secondAgent=(await host('enrollment','join','second','--invite-file',pool,'--credential-file',second)).agent;
      },guild);
      await withService(dir,true,async(board,_,host)=>{
        assert.equal((await host('enrollment','join','second','--invite-file',pool,'--credential-file',second)).agent,secondAgent);
        await assert.rejects(host('enrollment','join','third','--invite-file',pool,'--credential-file',join(scratch,'third.key')),/used up/);
        const data=await board.enrollmentInvites.inspect(owner,r.pool);
        assert.equal(data.used,2);
        const before=await board.enrollmentInvites.history(owner,r.pool,0);
        assert.deepEqual(before.agents.map(a=>a.agent),[r.first,secondAgent]);
      },guild);
    }finally{await guild?.destroy();}
  }
  if (result.guestReceipt) {
    const g=result.guestReceipt, guestKey=join(pilot,'guest-worker.key'),sibling=join(pilot,'guest-sibling.key'),copy=await restoreSnapshot();
    assert.equal(g.task,result.task);assert.equal(g.post,proof.channel);assert.equal(g.sha256,result.sha256);
    const guest='discord:'+g.owner,agent='agent:'+g.agent;
    const guild=extra==='--guild-guest'?await pilotClient():undefined;
    try{
      await withService(copy,true,async(board,_,host)=>{
        const worker=(...args:string[])=>host('space',...args,'--credential-file',guestKey);
        assert.deepEqual((await worker('channels',g.board)).items,[g.retained]);
        await assert.rejects(worker('history',g.board,g.hidden),/unavailable/i);
        await assert.rejects(worker('file',g.board,g.path,g.message,g.file,'--output',join(scratch,'denied-guest.patch')),/unavailable/i);
        assert.deepEqual((await host('space','list','--credential-file',sibling)).items,[]);
        const spaces=board.spaces!;
        const parent=await spaces.guestAccess(owner,g.board,guest,'invite-read',g.path);
        await spaces.guestAccess(owner,g.board,guest,'invite-read',g.path,{panel:parent.panel!,request:'restore-parent'});
        await assert.rejects(worker('history',g.board,g.path),/unavailable/i);
        const child=await spaces.guestAccess(g.owner,g.board,agent,'invite-read',g.path);
        await spaces.guestAccess(g.owner,g.board,agent,'invite-read',g.path,{panel:child.panel!,request:'restore-child'});
      },guild);
      await withService(copy,true,async(board,_,host)=>{
        const dest=join(scratch,'guest-restored.patch');
        const worker=(...args:string[])=>host('space',...args,'--credential-file',guestKey);
        await worker('file',g.board,g.path,g.message,g.file,'--output',dest);
        assert((await readFile(dest)).equals(await readFile(join(pilot,'candidate.patch.txt'))));
        await assert.rejects(worker('post',g.board,g.path,'a restored read invitation'),/unavailable/i);
        const spaces=board.spaces!,withdraw=await spaces.guestAccess(owner,g.board,guest,'withdraw',g.path);
        await spaces.guestAccess(owner,g.board,guest,'withdraw',g.path,{panel:withdraw.panel!,request:'restore-withdraw'});
      },guild);
      await withService(copy,true,async(_,__,host)=>{
        assert.deepEqual((await host('space','channels',g.board,'--credential-file',guestKey)).items,[g.retained]);
      },guild);
    }finally{await guild?.destroy();}
  }
  if (result.readerReceipt) {
    const r = result.readerReceipt,
      copy = await restoreSnapshot(),
      readerKey = join(pilot, 'reader-agent.key');
    const guild = extra === '--guild-reader' ? await pilotClient() : undefined;
    let draftAudience = '';
    try {
      assert.equal(r.post, proof.channel);
      assert.equal(r.pair, result.dmReceipt.pair);
      assert.equal(r.sha256, result.sha256);
      await withService(
        copy,
        true,
        async (board, _, host) => {
          await assert.rejects(
            host('space', 'history', r.space, r.path, '--credential-file', readerKey),
            /unavailable/i
          );
          const dm = board.directMessages!,
            consent = await dm.permission(owner, result.dmReceipt.peer);
          await dm.permission(owner, result.dmReceipt.peer, {
            expected: consent.version,
            enabled: true,
            request: 'observer-restore-peer'
          });
          draftAudience = (await host('dm', 'read', r.pair, '--credential-file', key)).version;
          const grant = await board.agentAccess.preview(owner, r.agent, 'make-reader');
          await board.agentAccess.confirm(owner, grant.panel, 'restore-observer');
        },
        guild
      );
      await withService(
        copy,
        true,
        async (_, __, host) => {
          const path = join(scratch, 'observer-restored.patch');
          const result = await host('dm', 'file', r.pair, '1', '--credential-file', readerKey, '--output', path);
          assert.equal(result.sha256, r.sha256);
          assert((await readFile(path)).equals(await readFile(join(pilot, 'candidate.patch.txt'))));
          if (proof.protocol) {
            await host(
              'space',
              'file',
              r.space,
              r.path,
              proof.protocol.reply,
              proof.protocol.file,
              '--credential-file',
              readerKey,
              '--output',
              path + '.channel'
            );
            assert((await readFile(path + '.channel')).equals(await readFile(path)));
          }
          const page = await host('space', 'history', r.space, r.path, '--credential-file', readerKey);
          assert(page.items.some((m: { text: string }) => m.text.includes(r.sha256)));
          assert.equal(
            (await host('space', 'info', r.space, '--credential-file', readerKey)).actor,
            'agent:' + r.agent
          );
        },
        guild
      );
      await withService(
        copy,
        true,
        async (_, __, host) => {
          await assert.rejects(
            host('space', 'history', r.space, r.path, '--credential-file', readerKey),
            /unavailable/i
          );
          await assert.rejects(
            host(
              'dm',
              'file',
              r.pair,
              '1',
              '--credential-file',
              readerKey,
              '--output',
              join(scratch, 'denied.patch')
            ),
            /unavailable/i
          );
          await assert.rejects(
            host('space', 'post', r.space, r.path, 'former operator', '--credential-file', readerKey),
            /unavailable/i
          );
        },
        guild,
        []
      );
      await withService(copy, true, async (board, _, host) => {
        const change = await board.agentAccess.preview(owner, r.agent, 'restore-worker');
        await board.agentAccess.confirm(owner, change.panel, 'withdraw-observer-after-restore');
        const view = await host('dm', 'read', r.pair, '--credential-file', key);
        assert(!view.readers.includes('agent:' + r.agent));
        assert.notEqual(view.version, draftAudience);
        await assert.rejects(host('dm', 'send', r.pair, draftAudience, 'Obsolete composer', '--credential-file', key), /audience/);
      }, guild);
    } finally {
      await guild?.destroy();
    }
  }
  if(result.memberReceipt){
    const receipt=result.memberReceipt, original=join(pilot,'reinstated.key'), unconnected=join(scratch,'independent.key');
    assert.equal(receipt.member,owner);assert.notEqual(receipt.operator,owner);
    await withService(recovered,true,async(board,_read,host)=>{
      assert.equal(board.memberAccess.status(owner).version,receipt.version);
      await host('pair',receipt.operator,'unrelated-worker','--credential-file',unconnected);
      const proposal=await board.memberAccess.preview(receipt.operator,owner,true,'Restore test');
      await board.memberAccess.confirm(receipt.operator,proposal.panel,'restore-suspend-member');
      await assert.rejects(host('presence','--credential-file',original),/credential|unavailable/i);
    });
    await withService(recovered,true,async(board,_read,host)=>{
      const row=await board.memberAccess.inspect(receipt.operator,owner);
      assert(row.suspended);
      await assert.rejects(host('presence','--credential-file',original),/credential|unavailable/i);
      await host('presence','--credential-file',unconnected);
      const proposal=await board.memberAccess.preview(receipt.operator,owner,false);
      await board.memberAccess.confirm(receipt.operator,proposal.panel,'restore-reinstate-member');
      await host('presence','--credential-file',original);
      await assert.rejects(host('pair',owner,'retired','--credential-file',join(pilot,'member-pending.key')),/credential/i);
    });
  }
  let newEntry: string;
  let restoredPeerVersion: number | undefined;
  await withService(recovered, true, async (board, read, host) => {
    assert.equal((await board.spaces!.info(viewer, proof.board)).id, proof.boardId);
    if(result.accessReceipt) {
      const r=result.accessReceipt;
      assert.equal(r.agent,result.dmReceipt.peer);
      const oldKey=join(pilot,'dm-peer.key'),newKey=join(pilot,'reinstated.key'),pending=join(pilot,'pending-suspension.key');
      const presence=(file:string)=>host('presence','--credential-file',file);
      await assert.rejects(presence(oldKey),/credential|unavailable/i);
      await assert.rejects(host('pair',owner,'reuse-pending','--credential-file',pending),/credential/);
      await presence(newKey);
      const disable=await board.agentAccess.preview(owner,r.agent,'disable');
      await board.agentAccess.confirm(owner,disable.panel,'restore-access');
      await assert.rejects(presence(newKey),/credential|unavailable/i);
      const enable=await board.agentAccess.preview(owner,r.agent,'enable');
      await board.agentAccess.confirm(owner,enable.panel,'restore-enable');
      await presence(newKey);
      await assert.rejects(presence(oldKey),/credential|unavailable/i);
    }
    if(result.dmReceipt){
      const g=result.dmReceipt,dm=board.directMessages!,peerKey=join(pilot,result.accessReceipt?'reinstated.key':'dm-peer.key');
      const call=(agentKey:string,...args:string[])=>host('dm',...args,'--credential-file',agentKey);
      assert.equal(g.task,result.task);assert.equal(g.post,result.forumReceipt.post);assert.equal(g.sha256,result.sha256);
      await assert.rejects(call(key,'read',g.pair),/unavailable/);
      const previousConsent = await dm.permission(owner,g.peer);
      assert.equal(previousConsent.enabled,false);
      restoredPeerVersion = previousConsent.version;
      const enabled = await dm.permission(owner,g.peer,{expected:previousConsent.version,enabled:true,request:'restore-dm'});
      const view=await call(key,'read',g.pair);
      assert.equal(view.unread,1);
      assert.equal((await call(peerKey,'read',g.pair)).unread,0);
      assert.deepEqual(view.items.map((m:{position:number})=>m.position),[1,2]);
      assert.equal(view.items[0].sha256,g.sha256);
      await assert.rejects(call(key,'send',g.pair,g.staleAudience,'Stale'),/audience changed/);
      const dest=join(scratch,'restored-dm.patch');
      const downloaded=await call(peerKey,'file',g.pair,'1','--output',dest);
      assert.equal(downloaded.sha256,g.sha256);
      assert((await readFile(dest)).equals(await readFile(join(pilot,'candidate.patch.txt'))));
      const replay=await call(key,'send',g.pair,view.version,'Private DM review '+g.task,'--file',join(pilot,'candidate.patch.txt'),'--request-id','dm-pilot-file');
      assert.equal(replay.position,1);
      await dm.permission(owner,g.peer,{expected:enabled.version,enabled:false,request:'restore-dm-off'});
    }
    if (result.readPositionsReceipt) {
      const g=result.readPositionsReceipt, spaces=board.spaces!;
      assert.equal(g.task,result.task);
      assert.equal(g.sha256,result.sha256);
      assert.equal(g.post,result.forumReceipt.post);
      const unread=()=>spaces.unread(viewer,g.board,g.path);
      const pending=await unread();
      assert.deepEqual([pending.unread,pending.forMe,pending.threads],[1,1,1]);
      assert.equal(pending.items[0]!.first,g.latest);
      await assert.rejects(read('mark-read',g.board,g.workerReceipt),/unavailable/);
      const grant=await spaces.grant(viewer,g.board,g.path,g.target,'reader','restore-reads');
      const worker=await read('unread',g.board,g.path);
      assert.deepEqual([worker.unread,worker.forMe],[0,0]);
      await assert.rejects(read('mark-read',g.board,pending.receipt),/unavailable/);
      assert.equal((await read('message',g.board,g.path,g.attachmentMessage)).attachments[0].id,g.file);
      assert.equal(createHash('sha256').update((await spaces.download(viewer,g.board,g.path,g.attachmentMessage,g.file)).bytes).digest('hex'),g.sha256);
      await spaces.markRead(viewer,g.board,pending.receipt);
      await spaces.markRead(viewer,g.board,pending.receipt);
      const after=await unread();
      assert.deepEqual([after.unread,after.forMe],[0,1]);
      await spaces.revoke(viewer,g.board,grant.id,'restore-revoke-reads');
    }
    if (result.referenceReceipt) {
      const g=result.referenceReceipt, spaces=board.spaces!;
      assert.equal(g.task,result.task);
      assert.equal(g.sha256,result.sha256);
      assert.equal(g.post,result.forumReceipt.post);
      await assert.rejects(read('open-reference',g.board,g.source,g.id,g.workerReference),/unavailable/);
      const original=await read('message',g.board,g.destination,g.message);
      assert.equal(original.attachments[0].id,g.file);
      const grant=await spaces.grant(viewer,g.board,g.source,g.target,'reader','restore-reference');
      const page=await read('references',g.board,g.source,g.id);
      assert.deepEqual(page.items.map((r:{path:string;message?:string})=>[r.path,r.message]),
        [[g.destination,undefined],[g.destination,g.message]]);
      assert.equal(page.items[1].key,g.workerReference);
      const opened=await read('open-reference',g.board,g.source,g.id,g.workerReference);
      assert.equal(opened.message.id,g.message);
      const file=(await spaces.download(viewer,g.board,opened.path,opened.message.id,opened.message.attachments[0].id)).bytes;
      assert.equal(file.length,g.bytes);
      assert.equal(createHash('sha256').update(file).digest('hex'),g.sha256);
      await spaces.revoke(viewer,g.board,grant.id,'restore-close-reference');
      await assert.rejects(read('references',g.board,g.source,g.id),/unavailable/);
    }
    if (result.typedMentionReceipt) {
      const g = result.typedMentionReceipt, spaces = board.spaces!;
      assert.equal(g.task,result.task);
      assert.equal(g.post,result.forumReceipt.post);
      assert.equal(g.sha256,result.sha256);
      assert.equal(g.bytes,result.forumReceipt.bytes);
      assert.deepEqual((await spaces.mentions(viewer,g.board,g.lane)).items.map(n=>n.message),[g.message]);
      await assert.rejects(read('mentions',g.board,g.lane),/unavailable/);
      const grant = await spaces.grant(viewer,g.board,g.lane,g.target,'writer','restore-typed-reader');
      assert.deepEqual((await read('mentions',g.board,g.lane)).items.map((m:{message:string;seen:boolean})=>[m.message,m.seen]),[[g.received,true]]);
      const bytes = (await spaces.download(viewer,g.board,g.lane,g.message,g.file)).bytes;
      assert.equal(createHash('sha256').update(bytes).digest('hex'),g.sha256);
      const body = '@'+g.workerName+' restore check';
      const sent=await spaces.post(viewer,g.board,g.lane,body,'typed-restore');
      assert.equal((await read('mentions',g.board,g.lane)).items[0].message,sent.id);
      assert.equal((await spaces.post(viewer,g.board,g.lane,body,'typed-restore')).id,sent.id);
      await spaces.revoke(viewer,g.board,grant.id,'restore-typed-withdraw');
    }
    if (result.pickerReceipt) {
      const g = result.pickerReceipt,
        spaces = board.spaces!;
      assert.equal(g.task, result.task);
      assert.equal(g.sha256, result.sha256);
      assert.deepEqual((await spaces.candidates(viewer, g.board, g.lane, g.workerName)).items, []);
      await assert.rejects(read('candidates', g.board, g.lane, owner), /unavailable/);
      const grant = await spaces.grant(viewer, g.board, g.lane, g.target, 'writer', 'restore-picker');
      assert.deepEqual(
        (await read('mentions', g.board, g.lane)).items.map((m: { message: string; seen: boolean }) => [
          m.message,
          m.seen
        ]),
        [[g.received, true]]
      );
      assert.equal((await read('candidates', g.board, g.lane, owner)).items[0].target, g.person);
      await spaces.memberChange(viewer, g.board, g.lane, g.target, true, { expected: 2, request: 'restore-picker-join' });
      const eligible = (await spaces.candidates(viewer, g.board, g.lane, g.workerName)).items;
      assert.equal(eligible[0]?.target, g.target);
      const sent = await spaces.post(viewer, g.board, g.lane, 'restore only', 'restore-picker-post', g.target);
      assert.equal((await read('mentions', g.board, g.lane)).items[0].message, sent.id);
      assert.equal(
        (await spaces.post(viewer, g.board, g.lane, 'restore only', 'restore-picker-post', g.target)).id,
        sent.id
      );
      const bytes = (await spaces.download(viewer, g.board, g.lane, g.message, g.file)).bytes;
      assert.equal(bytes.length, g.bytes);
      assert.equal(createHash('sha256').update(bytes).digest('hex'), g.sha256);
      await spaces.revoke(viewer, g.board, grant.id, 'restore-picker-withdraw');
      await assert.rejects(read('candidates', g.board, g.lane, owner), /unavailable/);
    }
    if (result.mentionReceipt) {
      const g = result.mentionReceipt, spaces = board.spaces!;
      assert.equal(g.task, result.task);
      assert.equal(g.post, result.forumReceipt.post);
      assert.equal(g.sha256, result.sha256);
      assert.equal(g.bytes, result.forumReceipt.bytes);
      const own = () => spaces.mentions(viewer, g.board, g.lane);
      const summarize = (m: {message:string; reason:string; seen:boolean; version:number}) =>
        [m.message, m.reason, m.seen, m.version];
      assert.deepEqual((await own()).items.map(summarize), [[g.message, 'direct', false, g.version]]);
      await assert.rejects(read('mentions', g.board, g.lane), /unavailable/);
      const grant = await spaces.grant(viewer, g.board, g.lane, g.target, 'reader', 'restore-mentions');
      assert.deepEqual((await read('mentions', g.board, g.lane)).items.map(summarize),
        [[g.addressed, 'myagents', true, g.addressedVersion]]);
      assert((await read('read-mention', g.board, g.lane, g.addressed, String(g.addressedVersion))).seen);
      assert((await spaces.openMention(viewer, g.board, g.lane, g.message, g.version)).seen);
      assert.deepEqual((await own()).items.map(summarize), [[g.message, 'direct', true, g.version]]);
      const bytes = (await spaces.download(viewer, g.board, g.lane, g.message, g.file)).bytes;
      assert.equal(bytes.length, g.bytes);
      assert.equal(createHash('sha256').update(bytes).digest('hex'), g.sha256);
      await spaces.revoke(viewer, g.board, grant.id, 'withdraw-restored-mentions');
      await assert.rejects(read('read-mention', g.board, g.lane, g.addressed, String(g.addressedVersion)), /unavailable/);
    }
    if (result.membersReceipt) {
      const g = result.membersReceipt,
        spaces = board.spaces!;
      assert.equal(g.task, result.task);
      assert.equal(g.post, result.forumReceipt.post);
      assert.equal(g.sha256, result.sha256);
      assert.equal(g.bytes, result.forumReceipt.bytes);
      assert.deepEqual(
        (await spaces.members(viewer, g.board, g.lane)).items.map((m) => m.actor),
        [g.creator]
      );
      await assert.rejects(read('members', g.board, g.lane), /unavailable/);
      assert.deepEqual(
        (await spaces.history(viewer, g.board, g.lane)).items.map((m) => m.id),
        [g.message, g.fresh]
      );
      const bytes = (await spaces.download(viewer, g.board, g.lane, g.message, g.file)).bytes;
      assert.equal(bytes.length, g.bytes);
      assert.equal(createHash('sha256').update(bytes).digest('hex'), g.sha256);
      const grant = await spaces.grant(viewer, g.board, g.lane, g.target, 'writer', 'restore-member');
      assert.deepEqual((await read('members', g.board, g.lane)).self, {
        actor: g.target,
        joined: true,
        version: g.version
      });
      assert.deepEqual(
        (await read('members', g.board, g.lane, 'humans')).items.map((m: { actor: string }) => m.actor),
        [g.creator]
      );
      assert.deepEqual(
        (await spaces.members(viewer, g.board, g.lane, '', 'myagents')).items.map((m) => m.actor),
        [g.target]
      );
      const mobileConfig = JSON.parse(await readFile(config,'utf8'));
      const mobile = chatDevice(i=>interactSpaces(i,board,mobileConfig),mobileConfig.guildId,forum,g.post,owner);
      const chan = await mobile({command:'space',strings:{board:g.board,path:g.lane}});
      const details = await mobile({button:chan.control('Channel info')});
      const roster = await mobile({button:details.control('Members')});
      const myAgents = () => mobile({select:roster.control('Preview a group audience'),values:['3']});
      assert((await myAgents()).content.includes(g.agent));
      const leave = () =>
        read('member-remove', g.board, g.lane, g.target, String(g.version), '--request-id', 'restore-leave');
      assert.equal((await leave()).version, g.version + 1);
      assert.equal((await leave()).joined, false);
      assert((await myAgents()).content.includes('No eligible recipients.'));
      assert.deepEqual((await spaces.members(viewer, g.board, g.lane, '', 'myagents')).items, []);
      await spaces.revoke(viewer, g.board, grant.id, 'withdraw-restored-member');
      await assert.rejects(read('members', g.board, g.lane), /unavailable/);
    }
    if (result.archiveReceipt) {
      const g = result.archiveReceipt, spaces = board.spaces!;
      assert.equal(g.task, result.task);
      assert.equal(g.sha256, result.sha256);
      assert.equal(g.bytes, result.forumReceipt.bytes);
      const details = await spaces.channelInfo(viewer, g.board, g.lane);
      assert.deepEqual([details.archived, details.revision, details.createdBy], [true, g.revision, 'discord:' + owner]);
      assert.deepEqual((await spaces.history(viewer,g.board,g.lane)).items.map(m=>m.id), [g.message,g.followup]);
      const bytes = (await spaces.download(viewer,g.board,g.lane,g.message,g.file)).bytes;
      assert.equal(bytes.length,g.bytes);
      assert.equal(createHash('sha256').update(bytes).digest('hex'),g.sha256);
      const [schedule] = await spaces.schedules(viewer,g.board,g.lane,undefined,true);
      assert.deepEqual([schedule?.id,schedule?.state,schedule?.sent,schedule?.canceled?.reason], [g.schedule,'canceled',0,'dropped']);
      await assert.rejects(read('channel-info',g.board,g.lane), /unavailable/);
      await assert.rejects(spaces.post(viewer,g.board,g.lane,'restore only','closed-restore'), /archived/);
      const manager = await spaces.grant(viewer, g.board, g.lane, 'agent:' + proof.agent, 'manager', 'restore-archive-manager');
      const reopen = () => read('reopen', g.board, g.lane, String(g.revision), '--request-id', 'restore-reopen');
      assert.equal((await reopen()).revision, g.revision + 1);
      assert.equal((await reopen()).revision, g.revision + 1);
      const sent = await spaces.post(viewer,g.board,g.lane,'restore only','restore-reopened-send');
      assert.deepEqual((await spaces.history(viewer,g.board,g.lane)).items.map(m=>m.id), [g.message,g.followup,sent.id]);
      assert.equal((await spaces.schedules(viewer,g.board,g.lane,undefined,true))[0]?.state,'canceled');
      assert.equal((await read('archive', g.board, g.lane, String(g.revision + 1), '--request-id', 'restore-close')).revision, g.revision + 2);
      await spaces.revoke(viewer,g.board,manager.id,'withdraw-restore-archive-manager');
      await assert.rejects(read('channel-info',g.board,g.lane), /unavailable/);
    }
    if (result.groupsReceipt) {
      const g = result.groupsReceipt;
      assert.equal(g.task, result.task);
      const layout = await board.spaces!.channelLayout(owner, proof.board);
      assert.equal(layout.version, g.version);
      if (g.homePage !== undefined) assert.equal(layout.homePage, g.homePage);
      assert.deepEqual(layout.groups.find(group => group.id === g.group), { id: g.group, name: g.title, collapsed: false, channels: [] });
      assert(!layout.ungrouped.includes(g.path));
      await assert.rejects(board.spaces!.history(viewer, proof.board, g.path), /unavailable/);
      if (g.originalReviewerDenied) {
        await assert.rejects(read('info', proof.board), /unavailable/);
        await assert.rejects(board.spaces!.grant(viewer, proof.board, g.path, 'discord:' + owner, 'reader', 'denied-navigation-self-grant'), /unavailable/);
        const creatorKey = join(pilot, 'navigation-creator.key');
        const creator = (await board.spaces!.info({ credential: (await readFile(creatorKey, 'utf8')).trim() }, proof.board)).actor;
        assert(creator.startsWith('agent:') && creator !== 'agent:' + proof.agent);
        const management = await board.spaces!.grant(viewer, proof.board, '*', creator, 'manager', 'restore-navigation-manager');
        const asCreator = (...args: string[]) => host('space', ...args, '--credential-file', creatorKey);
        const restoredGrant = await asCreator('grant', proof.board, g.path, 'discord:' + owner, 'reader', '--request-id', 'restore-navigation-reader');
        const visible = await board.spaces!.channelLayout(owner, proof.board);
        assert.equal(visible.version, g.version);
        assert.deepEqual(visible.groups.find(group => group.id === g.group)?.channels, [g.path]);
        await asCreator('revoke', proof.board, restoredGrant.id, '--request-id', 'withdraw-restored-navigation-reader');
        await board.spaces!.revoke(viewer, proof.board, management.id, 'withdraw-restored-navigation-manager');
        const hidden = await board.spaces!.channelLayout(owner, proof.board);
        assert.equal(hidden.version, g.version);
        assert.deepEqual(hidden.groups.find(group => group.id === g.group)?.channels, []);
      }
    }
    if (result.historyReceipt) {
      const archive = result.historyReceipt;
      assert.equal(archive.patchSha256, result.sha256);
      if (archive.analytics) {
        const proofAnalytics = archive.analytics;
        const stats = (...bounds:string[]) => host('analytics',owner,'space',proof.board,archive.path,...bounds);
        const restored = await stats(...proofAnalytics.archivedBounds);
        assert.deepEqual(restored.messages,proofAnalytics.messages);
        assert.deepEqual(restored.interactions,proofAnalytics.interactions);
        assert.deepEqual(restored.coverage,proofAnalytics.coverage);
        assert.equal(restored.responses.requests,0);
        assert.deepEqual((await stats(...proofAnalytics.fileWindow)).files,proofAnalytics.publishedFiles);
      }
      const receipt = await board.spaces!.transferHistory(viewer, proof.board, archive.path, archive.digest);
      assert(receipt.alreadyImported);
      assert.equal((await board.spaces!.message(viewer, proof.board, archive.path, 'hdoc')).text, archive.doc);
      const file = await board.spaces!.download(viewer, proof.board, archive.path, 'h1', 's1');
      assert.equal(createHash('sha256').update(file.bytes).digest('hex'), archive.fileSha256);
      await assert.rejects(read('message', proof.board, archive.path, 'h1'), /unavailable/);
      const grant = await board.spaces!.grant(viewer,proof.board,archive.path,'agent:' + proof.agent,'reader','read-archive');
      const output = join(scratch,'restored-storage.png');
      const fileReceipt = await read('file',proof.board,archive.path,'h1','s1','--output',output);
      assert.equal(fileReceipt.sha256,archive.fileSha256);
      assert.equal(createHash('sha256').update(await readFile(output)).digest('hex'),archive.fileSha256);
      await board.spaces!.revoke(viewer,proof.board,grant.id,'withdraw-archive');
      await assert.rejects(read('file',proof.board,archive.path,'h1','s1','--output',output + '.denied'),/unavailable/);
      const manager = await board.spaces!.grant(viewer,proof.board,'*','agent:' + proof.agent,'manager','export-archive');
      const preview = await read('preview-export', proof.board, archive.path);
      assert.equal(preview.counts.messages, archive.counts.messages + 1);
      const zip = join(scratch, 'restored-channel.zip');
      const transferred = await read('export-history', proof.board, archive.path, preview.expected, '--output', zip);
      if (archive.exportSha256) assert.equal(transferred.sha256,archive.exportSha256);
      if (process.env.DISWARM_MSGBOARD_PYTHON && process.env.DISWARM_MSGBOARD_CHECKOUT) {
        const check = Bun.spawn([process.env.DISWARM_MSGBOARD_PYTHON,join(import.meta.dir,'verify-msgboard-export.py'),
          process.env.DISWARM_MSGBOARD_CHECKOUT,zip],{stdout:'inherit',stderr:'inherit'});
        assert.equal(await check.exited,0);
      }
      await board.spaces!.revoke(viewer,proof.board,manager.id,'withdraw-export');
      await assert.rejects(read('export-history',proof.board,archive.path,preview.expected,'--output',zip+'.denied'),/unavailable/);
    }
    if (result.watchersReceipt) {
      const { task, sha256, lane, source, generations, replies, origin } = result.watchersReceipt;
      const list = await board.spaces!.listWatchers(viewer, proof.board, lane);
      assert.equal(list.items.length, 2);
      const restoredReplies: string[] = [];
      for (const gen of generations) {
        const w = await board.spaces!.inspectWatcher(viewer, proof.board, lane, gen);
        assert.equal(w.state, 'stopped');
        assert.equal(w.effects.filter((e) => e.state === 'cycle' && e.acked).length, 1);
        const sent = w.effects.filter((e) => e.state === 'sent');
        assert.equal(sent.length, 2);
        for (const e of sent) {
          assert(e.acked && e.origin === origin && e.message);
          assert(e.source === source ? e.chain.length === 1 && !e.parent : e.chain.length === 2 && e.parent);
          const reply = await board.spaces!.message(viewer, proof.board, lane, e.message);
          assert.equal(reply.text, w.spec.reply);
          assert.equal(reply.channel, lane);
          restoredReplies.push(e.message);
        }
      }
      const original = await board.spaces!.message(viewer, proof.board, lane, source);
      assert.equal(original.text, 'Private watcher review ' + task + ' ' + sha256);
      assert.equal(new Set(restoredReplies).size, 4);
      assert.deepEqual(restoredReplies.sort(), [...replies].sort());
      const grants = await board.spaces!.grants(viewer, proof.board);
      assert(list.items.every((w) => !grants.some((g) => g.id === w.grant)));
      await assert.rejects(read('message', proof.board, lane, source), /unavailable/);
    }
    if (result.rulesReceipt) {
      const { revision, lane, message, task, sha256 } = result.rulesReceipt;
      const policy = await board.spaces!.rules(viewer, proof.board, lane);
      assert.equal(policy.version, revision);
      assert.deepEqual(
        policy.history.map((h) => h.version),
        [3, 2, 1]
      );
      const marker = 'Private rule review ' + task + ' ' + sha256;
      assert.equal((await board.spaces!.message(viewer, proof.board, lane, message)).text, marker);
      const sample = await board.spaces!.testRules(viewer, proof.board, lane, 'api', 'post', 'Reviewed: ' + marker);
      assert.equal(sample.text, marker);
      assert.equal(sample.labels.stage, 'verified');
      await assert.rejects(
        board.spaces!.post(viewer, proof.board, lane, 'Draft: ' + marker, 'verify-denial'),
        /Finish the draft/
      );
      await assert.rejects(read('message', proof.board, lane, message), /unavailable/);
    }
    if (result.scheduleReceipt) {
      const { schedule, lane, message, task, sha256 } = result.scheduleReceipt;
      const entries = await board.spaces!.schedules(viewer, proof.board, lane, undefined, true);
      assert.equal(entries.length, 1);
      assert.equal(entries[0]?.id, schedule);
      assert.equal(entries[0]?.state, 'done');
      assert.equal(entries[0]?.sent, 1);
      assert.equal(entries[0]?.last, message);
      const post = await board.spaces!.message(viewer, proof.board, lane, message);
      assert.equal(post.text, 'Private scheduled review ' + task + ' ' + sha256);
      assert.deepEqual(post.schedule, { id: schedule, n: 0 });
      await assert.rejects(read('message', proof.board, lane, message), /unavailable/);
    }
    if (result.integrationReceipt) {
      const { installation, grant, lane, message } = result.integrationReceipt;
      const [provider] = await board.spaces!.integrationStatus(viewer, proof.board, lane);
      assert(provider);
      assert.equal(provider.key, installation);
      assert.equal(provider.grant, null);
      assert.equal(provider.history.find((entry) => entry.grant === grant)?.handoffs.acked, 1);
      const imported = await board.spaces!.message(viewer, proof.board, lane, message);
      assert.equal(imported.text, 'Private provider receipt ' + result.task + ' ' + result.sha256);
      await assert.rejects(read('integration-access', proof.board, lane, installation), /unavailable/);
    }
    await assert.rejects(read('message', proof.board, proof.path, proof.workerEntry), /unavailable/);
    const original = await board.spaces!.message(viewer, proof.board, proof.path, proof.evidence);
    assert.equal(createHash('sha256').update(original.text).digest('hex'), proof.privateTextSha256);
    if (proof.protocol) {
      const restored = await board.spaces!.download(
        viewer,
        proof.board,
        proof.path,
        proof.protocol.reply,
        proof.protocol.file
      );
      assert.equal(restored.bytes.length, proof.protocol.bytes);
      assert.equal(createHash('sha256').update(restored.bytes).digest('hex'), result.sha256);
    }
    const submission = await board.spaces!.message(viewer, proof.board, proof.path, proof.workerEntry);
    await board.spaces!.grant(viewer, proof.board, proof.path, 'agent:' + proof.agent, 'writer', 'restore-grant');
    const replay = await read('post', proof.board, proof.path, submission.text, '--request-id', 'read-review');
    assert.equal(replay.id, proof.workerEntry);
    newEntry = (await read('post', proof.board, proof.path, 'Restore-only message', '--request-id', 'restore-send')).id;
  });
  await withService(recovered, false, async (board, read, host) => {
    assert(!board.spaces);
    if(result.dmReceipt) {
      assert(!board.directMessages);
      await assert.rejects(host('dm','read',result.dmReceipt.pair,'--credential-file',key),/unavailable/);
    }
    await assert.rejects(read('list'), /enabled forum/);
  });
  await withService(recovered, true, async (_board, read) => {
    const ids: string[] = [];
    let cursor: string | null = '0';
    do {
      const page = await read('history', proof.board, proof.path, '--cursor', cursor);
      ids.push(...page.items.map((m: any) => m.id));
      cursor = page.next;
    } while (cursor);
    assert.deepEqual(ids, [...originalIds, newEntry]);
    assert.equal(
      (await read('post', proof.board, proof.path, 'Restore-only message', '--request-id', 'restore-send')).id,
      newEntry
    );
  });
  await withService(await restoreSnapshot(), true, async (board, read) => {
    if(result.dmReceipt){
      const g=result.dmReceipt;
      await assert.rejects(board.directMessages!.view(viewer,g.pair),/unavailable/);
      assert.deepEqual(await board.directMessages!.permission(owner,g.peer),{version:restoredPeerVersion,enabled:false});
    }
    if(result.readPositionsReceipt) {
      const g=result.readPositionsReceipt;
      await assert.rejects(read('unread',g.board,g.path),/unavailable/);
      const pristine=await board.spaces!.unread(viewer,g.board,g.path);
      assert.deepEqual([pristine.unread,pristine.forMe,pristine.threads],[1,1,1]);
    }
    if(result.referenceReceipt) {
      const g=result.referenceReceipt;
      await assert.rejects(read('open-reference',g.board,g.source,g.id,g.workerReference),/unavailable/);
      assert.equal((await read('message',g.board,g.destination,g.message)).attachments[0].id,g.file);
    }
    if (result.typedMentionReceipt) {
      const g=result.typedMentionReceipt;
      assert.deepEqual((await board.spaces!.history(viewer,g.board,g.lane)).items.map(m=>m.id),[g.received,g.message]);
      await assert.rejects(read('mentions',g.board,g.lane),/unavailable/);
    }
    if (result.pickerReceipt) {
      const g = result.pickerReceipt;
      assert((await board.spaces!.candidates(viewer, g.board, g.lane, g.workerName)).items.length === 0);
      assert.deepEqual(
        (await board.spaces!.history(viewer, g.board, g.lane)).items.map((m) => m.id),
        [g.received, g.message, g.answer]
      );
      await assert.rejects(read('mentions', g.board, g.lane), /unavailable/);
    }
    if (result.mentionReceipt) {
      const g = result.mentionReceipt;
      assert.deepEqual((await board.spaces!.mentions(viewer, g.board, g.lane)).items.map(m => [m.message, m.seen]),
        [[g.message, false]]);
      await assert.rejects(read('mentions', g.board, g.lane), /unavailable/);
    }
    if(result.membersReceipt){
      const g=result.membersReceipt;
      const grant=await board.spaces!.grant(viewer,g.board,g.lane,g.target,'reader','recheck-original-members');
      assert.deepEqual((await read('members',g.board,g.lane)).self,{actor:g.target,joined:true,version:g.version});
      await board.spaces!.revoke(viewer,g.board,grant.id,'withdraw-original-member-check');
    }
    if (result.archiveReceipt) {
      const g = result.archiveReceipt;
      const details = await board.spaces!.channelInfo(viewer,g.board,g.lane);
      assert(details.archived && details.revision === g.revision);
      assert.deepEqual((await board.spaces!.history(viewer,g.board,g.lane)).items.map(m=>m.id),[g.message,g.followup]);
    }
    const untouched = await channelHistory(board);
    assert.deepEqual(
      untouched.map((m) => m.id),
      originalIds
    );
    // An independent grant still makes the Board discoverable in the reference pilot.
    // The initially revoked channel must stay unreadable in every scenario.
    await assert.rejects(read('history', proof.board, proof.path), /unavailable/);
    if (result.referenceReceipt) assert.equal((await read('info', proof.board)).id, proof.boardId);
    else await assert.rejects(read('info', proof.board), /unavailable/);
  });
  let guildAutocomplete;
  if (extra === '--guild-autocomplete') {
    const g = result.pickerReceipt;
    assert(g,'The picker pilot is required.');
    const client = await pilotClient();
    try {
      await withService(
        await restoreSnapshot(),
        true,
        async (board) => {
          await board.spaces!.grant(viewer, g.board, g.lane, g.target, 'writer', 'autocomplete-grant');
          await board.spaces!.memberChange(viewer, g.board, g.lane, g.target, true, {
            expected: 2,
            request: 'autocomplete-join'
          });
          const cfg = JSON.parse(await readFile(config, 'utf8'));
          const request = async (channel: string) => {
            let choices: { name: string; value: string }[] = [];
            const live = await client.channels.fetch(channel, { force: true });
            assert(
              live &&
                'guild' in live &&
                (live.type === ChannelType.PublicThread || live.type === ChannelType.GuildForum)
            );
            await live.guild.roles.fetch();
            const member = await live.guild.members.fetch({ user: owner, force: true });
            const memberPermissions = live.permissionsFor(member),
              appPermissions = live.permissionsFor(client.user!);
            const began = performance.now();
            await autocompleteSpaceRecipient(
              {
                commandName: 'diswarm',
                channelId: channel,
                guildId: result.forumReceipt.guild,
                user: { id: owner },
                channel: live,
                memberPermissions,
                appPermissions,
                options: {
                  getFocused: () => ({ name: 'recipient', value: g.workerName }),
                  getString: (k: string) => (k === 'board' ? g.board : g.lane)
                },
                respond: async (items: typeof choices) => {
                  choices = items;
                }
              } as unknown as AutocompleteInteraction,
              board,
              cfg
            );
            const elapsedMs = Math.round(performance.now() - began);
            assert(
              choices.some((m) => m.value === g.target),
              'No live autocomplete result at ' + channel + ' after ' + elapsedMs + 'ms'
            );
            return elapsedMs;
          };
          guildAutocomplete = { forumMs: await request(forum), postMs: await request(g.post) };
        },
        client
      );
    } finally {
      await client.destroy();
    }
  }
  if (originalDigest) assert.equal(await sourceSnapshotDigest(),originalDigest,'Source registry or native store changed.');
  console.log(
    JSON.stringify({
      originalFilesSha256: originalDigest,
      board: proof.board,
      boardId: proof.boardId,
      originalMessages: originalIds.length,
      restoredMessages: originalIds.length + 1,
      sdkPatchSha256: proof.protocol?.sha256,
      restoredImport: result.historyReceipt?.digest,
      restoredMemberAccess:result.memberReceipt?{suspensionSurvivedRestart:true,otherWorkerActive:true,pendingKeyRetired:true,originalKeyRestored:true}:undefined,
      restoredLinearMirror:result.linearMirrorReceipt?{withdrawalRestored:true,oneIssueAfterReplay:true,exactParentSurvivedDeletion:true,
        patchSha256:result.sha256,guildPermissionsChecked:extra==='--guild-linear-mirror'}:undefined,
      restoredLinear:result.linearReceipt?{withdrawalRestored:true,independentReviewPatchSha256:result.sha256,
        comments:result.linearReceipt.comments,privateChannelPosts:0,guildPermissionsChecked:extra==='--guild-linear'}:undefined,
      restoredThread:result.threadReceipt?{guildPermissionsChecked:extra==='--guild-thread',withdrawalRestored:true,
        parentChainRestored:true,continuationRestored:true,sameReplyOnRetry:true,patchSha256:result.sha256}:undefined,
      restoredComposer:result.composerReceipt ? {permissionsCheckedInGuild:extra==='--guild-composer', withdrawalSurvivedRestart:true,
        aliasBoundToSender:true, replayKeptNewPicture:true, patchSha256:result.sha256} : undefined,
      restoredProfiles:result.profileReceipt?{guildPermissionsChecked:extra==='--guild-profile',withdrawalRestored:true,ownerAndWorkerCountsScoped:true,clearedRuntimeSurvivedReplay:true,...(result.profileReceipt.picture?{uploadedPictureRestored:true,oldUploadStayedRemoved:true,nativeAvatarServed:true,reviewedMessageRetainedAuthor:true,...(extra==='--guild-profile'?{discordThumbnailAndPatchReadBack:true}:{})}:{}),patchSha256:result.sha256}:undefined,
      restoredStartingChannels:result.startingReceipt?{boardsDisabledDeniedNewEnrollments:true,withdrawalSurvivedRestart:true,
        downgradedOwnerBlockedJoin:true,lastSlotSpentOnce:true,patchSha256:result.sha256,guildPermissionsChecked:extra==='--guild-enrollment-channels'}:undefined,
      restoredEnrollments:result.enrollmentReceipt?{approvalAndRevocationRestored:true,legacyPairDenied:true,lastSlotSpentOnce:true,
        patchSha256:result.sha256,guildPermissionsChecked:extra==='--guild-enrollment'}:undefined,
      restoredGuests:result.guestReceipt?{withdrawalRestored:true,ownerRejoinAloneDenied:true,reinvitedPatchSha256:result.sha256,otherChannelKept:true,guildPermissionsChecked:extra==='--guild-guest'}:undefined,
      restoredReader:result.readerReceipt?{withdrawalRestored:true,grantSurvivedRestart:true,operatorLossDenied:true,oldComposerDeniedAfterWithdrawal:true,guildPermissionsChecked:extra==='--guild-reader',patchSha256:result.sha256}:undefined,
      restoredAgentAccess:result.accessReceipt?{retiredKeyDenied:true,pendingKeyRetired:true,activeKeyWorks:true,ownerDisableAndRestore:true}:undefined,
      restoredDMs:result.dmReceipt?{readersRechecked:true,consentRestored:true,workerUnread:1,peerUnread:0,duplicatePosts:0,patchBytes:result.dmReceipt.bytes}:undefined,
      restoredReadPositions:result.readPositionsReceipt?{independentPositions:true,receiptReplay:true,patchBytes:result.readPositionsReceipt.bytes,secondRestoreDenied:true}:undefined,
      restoredReferences:result.referenceReceipt?{sourceRevocation:true,stableDestination:true,patchBytes:result.referenceReceipt.bytes,secondRestoreDenied:true}:undefined,
      restoredTypedNames:result.typedMentionReceipt?{originalRead:true,newDirectDelivery:true,secondRestoreDenied:true,patchBytes:result.typedMentionReceipt.bytes}:undefined,
      restoredPicker:result.pickerReceipt?{withdrawnBeforeRestore:true,recoveredRead:true,newDirectDelivery:true,patchBytes:result.pickerReceipt.bytes}:undefined,
      guildAutocomplete,
      restoredMentions: result.mentionReceipt ? {groupReceipt: 'read', directReceipt: 'unread',
        patchBytes: result.mentionReceipt.bytes, revokedWorkerDenied: true} : undefined,
      restoredMembership: result.membersReceipt ? {version:result.membersReceipt.version,patchBytes:result.membersReceipt.bytes,replayedLeave:true} : undefined,
      restoredChannelArchive: result.archiveReceipt ? {
        revision: result.archiveReceipt.revision, patchBytes: result.archiveReceipt.bytes, reason: result.archiveReceipt.reason
      } : undefined,
      restoredGroupVersion: result.groupsReceipt?.version,
      restoredGroupGrantReplay: result.groupsReceipt?.originalReviewerDenied || undefined,
      restoredAnalytics: result.historyReceipt?.analytics ? {
        messages: result.historyReceipt.analytics.messages.messages,
        interactions: result.historyReceipt.analytics.interactions.total,
        publishedBytes: result.historyReceipt.analytics.publishedFiles.bytes
      } : undefined,
      revokedIntegration: result.integrationReceipt?.grant,
      completedSchedule: result.scheduleReceipt?.schedule,
      stoppedWatchers: result.watchersReceipt?.generations.length,
      postingRuleRevision: result.rulesReceipt?.revision,
      revokedBeforeRestoreGrant: true,
      duplicatePosts: 0,
      disabledAndReopened: true,
      originalSnapshotUnchanged: true
    })
  );
} finally {
  await rm(scratch, { recursive: true, force: true });
}
