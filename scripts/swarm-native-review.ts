import { discordToken, registryPath } from '../src/install.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { Database } from 'bun:sqlite';
import { Client, ClientUser, Routes } from 'discord.js';
import { readConfig } from '../src/config.js';
import { discordDecisionAccess } from '../src/discord-decisions.js';
import { writerHandoff } from '../src/board-writer-park.js';
import { reviewedCommandReceipts } from './swarm-approval-receipts.js';
import { observeProduction } from './swarm-isolation.js';
import { join, resolve } from 'node:path';
import type { Task } from '../src/board.js';
import { Store } from '../src/store.js';
import type { DiscordAdapter } from '../src/discord.js';
import { BoardService } from '../src/board-service.js';
import { publicationRepository } from './swarm-publication-feedback.js';
import { PilotForum } from './swarm-forum.js';
import { PilotForge } from './swarm-forge-fixture.js';

async function restoredFactory(directory: string, input: string, forum: PilotForum, forge: PilotForge) {
  const provider = publicationRepository(input, forge, true);
  const config = {
    allowedUserIds: [forum.bot],
    boardOperatorUserIds: [forum.bot],
    boardForumId: forum.forum,
    guildId: forum.guild,
    projectRoots: [],
    factory: { port: 0, repositories: [provider.config] },
    swarm: {
      repository: forge.bare,
      revision: forge.git('rev-parse', 'HEAD'),
      launcherUserIds: [],
      workspaceRoot: directory,
      maxWorkers: 1,
      timeoutMinutes: 8,
      pullRequests: forge.config
    }
  };
  const client = new Client({ intents: [] });
  client.rest.setToken(discordToken()!);
  try {
    client.user = Reflect.construct(ClientUser as Function, [
      client,
      await client.rest.get(Routes.user('@me'))
    ]);
    await client.guilds.fetch(forum.guild);
    const store = new Store(registryPath(directory));
    try {
      const board = new BoardService(
        store,
        forum.forum,
        () => {},
        config,
        (user, post, mode, message) => discordDecisionAccess(client, config, user, post, mode, message)
      );
      return {
        factory: board.factory!,
        async deployment(mappingPost:string,origin:string,number:number,sha:string) {
          // Add a signed callback to the recovered copy. The sealed pilot stays reproducible.
          board.listen(directory);
          const factory=board.factory!, repo=provider.config.repository;
          const preview=await factory.deploymentPolicy(forum.bot,mappingPost,{repository:repo,enabled:true,request:'verify-deployment'});
          const {change}=await factory.deploymentPolicy(forum.bot,mappingPost,{id:preview.change.id});
          const opened=(Math.floor(change.reviewed!/1000)+1)*1000;
          const callback=provider.deployment(number,opened,sha,301,302);
          assert.equal(await provider.send(board.factoryPort!,'deployment_status',callback),204);
          assert.equal(await provider.send(board.factoryPort!,'deployment_status',callback),204);
          const detail=await factory.item(forum.bot,origin,repo,number,1,'deployments');
          assert.equal(detail.publication?.channel,origin);
          assert.deepEqual(detail.deployments.map(d=>[d.deploymentId,d.statusId,d.state,d.sha]),[[301,302,'success',sha]]);
          await assert.rejects(factory.item(forum.bot,mappingPost,repo,number,1,'deployments'),/unavailable/);
          return {id:301,status:302,sha,post:origin};
        },
        close: async () => {
          try {
            await board.close();
          } finally {
            store.close();
            await client.destroy();
          }
        }
      };
    } catch (error) {
      store.close();
      throw error;
    }
  } catch (error) {
    await client.destroy();
    throw error;
  }
}

type Context = { store: Store; adapter: DiscordAdapter; forum: PilotForum; version: string };
export async function pressLaunch(ctx: Context, task: Task, mode: 'pair' | 'launch', interaction: string) {
  await ctx.adapter.deliverNativeCards();
  const card = ctx.store.db
    .query<{ message: string }, [string]>('SELECT message FROM board_managed_cards WHERE id=?')
    .get(task.id);
  assert(card?.message && task.channel);
  const displayed = await ctx.forum.read(task.channel, card.message);
  const button = 'dx:board:' + mode + ':' + task.id + ':' + task.epoch + ':' + ctx.version;
  assert(JSON.stringify(displayed.components).includes(button));
  const failure = async (v: { content: string }) => {
    throw new Error(v.content);
  };
  await (ctx.adapter as any).interact({
    id: interaction,
    channelId: task.channel,
    guildId: ctx.forum.guild,
    channel: { isThread: () => true, parentId: ctx.forum.forum },
    user: { id: ctx.forum.bot },
    customId: button,
    isButton: () => true,
    isChatInputCommand: () => false,
    isModalSubmit: () => false,
    deferUpdate: async () => {},
    reply: failure,
    followUp: failure
  });
  return card.message;
}

export async function runNativeDependent(
  ctx: Context,
  board: BoardService,
  root: Task,
  child: Task,
  expected: string,
  wait: (id: string) => Promise<Task>, joined=false
) {
  const ready = await board.readTask(child.id);
  assert.deepEqual(ready.needs, [root.id]);
  let card:string;
  if(joined){
    await ctx.adapter.deliverNativeCards();
    const saved=ctx.store.db.query<{message:string},string[]>('SELECT message FROM board_managed_cards WHERE id=?').get(ready.id);
    assert(saved?.message);
    card=saved.message;
  }else{
    assert.equal(ready.state,'ready');
    card=await pressLaunch(ctx, ready, 'launch', 'pilot-launch-' + ready.id);
  }
  const outcome = await wait(ready.id);
  assert.equal(outcome.state, 'completed', outcome.reason ?? outcome.question ?? outcome.state);
  assert(outcome.result?.includes(expected), 'The dependent must report the digest read from its inherited checkout.');
  const record = ctx.store.db
    .query<
      { id: string; thread: string; turn: string; spec: string },
      [string, string]
    >("SELECT id,thread,turn,spec FROM board_workers WHERE forum=? AND task=? AND stage='ended' AND thread IS NOT NULL")
    .get(ctx.forum.forum, ready.id)!;
  const spec = JSON.parse(record.spec);
  assert(root.reviewedPatch);
  assert.deepEqual(spec.prerequisites, [
    { task: root.id, ...root.reviewedPatch, post: { channel: root.channel, recordAfter: root.recordAfter } }
  ]);
  const bytes = await readFile(join(spec.cwd, 'receipt.txt'));
  assert.equal(new Bun.CryptoHasher('sha256').update(bytes).digest('hex'), expected);
  const head = execFileSync('git', ['-C', spec.cwd, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  assert.equal(head, spec.checkoutRevision);
  assert.notEqual(head, spec.revision);
  assert.deepEqual(execFileSync('git', ['-C', spec.cwd, 'show', 'HEAD:receipt.txt']), bytes);
  await ctx.adapter.deliverNativeCards();
  const displayed = await ctx.forum.read(ready.channel!, card);
  assert(JSON.stringify(displayed.components).includes(expected));
  return {
    task: ready.id,
    post: ready.channel!,
    card,
    worker: record.id,
    thread: record.thread,
    turn: record.turn,
    checkout: head,
    prerequisite: root.id,
    candidateEntry: root.reviewedPatch.entry,
    patchSha256: root.reviewedPatch.hash,
    receiptSha256: expected
  };
}

if (import.meta.main) {
  const [directory, binary] = process.argv.slice(2);
  assert(directory && binary, 'Supply a completed native review pilot and its release executable.');
  const input = resolve(directory),
    result = JSON.parse(await readFile(join(input, 'result.json'), 'utf8'));
  const live = await readConfig(),
    forum = await PilotForum.connect(live.guildId, live.boardForumId);
  const isolation = observeProduction(live.stateDir);
  assert.equal(forum.forum, result.forumReceipt.forum);
  const db = new Database(registryPath(input), { readonly: true });
  const scratch = await mkdtemp(join(tmpdir(), 'dx-verified-review-'));
  try {
    const park = writerHandoff(db, forum.forum);
    assert(!db.query('SELECT 1 FROM board_tasks WHERE forum=? AND id IN (?,?)').get(forum.forum,result.task,result.nativeDependent.task),
      'The native pilot tasks must have been created after the source writer was parked.');
    assert(park?.state === 'sealed' && park.directory && /^writer-[A-Za-z0-9]+$/.test(park.directory));
    const snapshot = join(input, 'board', 'task-writers', forum.forum, park.directory);
    const recovered =
      await Bun.$`${resolve(binary)} board recover-task-delta ${input} ${join(snapshot, 'stage')} ${join(snapshot, 'upstream')} ${scratch}`
        .quiet()
        .json();
    const copy = new Database(registryPath(recovered.directory), { readonly: true });
    try {
      const receipts = reviewedCommandReceipts(copy, forum.forum);
      assert.deepEqual(receipts, result.fixtureReceipts);
      assert.equal(receipts.length, 1);
      const r = receipts[0]!;
      assert(
        r.actor === 'fixture-approver' &&
          r.workerThread.startsWith('fixture-') &&
          !r.reviewerThread.startsWith('fixture-')
      );
      const file = JSON.parse(
        copy
          .query<{ value: string }, [string]>('SELECT value FROM meta WHERE key=?')
          .get('attachments:' + r.post + ':' + r.candidateMessage)!.value
      );
      assert.equal(file.length, 1);
      assert.equal(file[0].id, r.candidateAttachment);
      const { bytes } = await forum.candidate(r.post, r.candidateMessage!, file[0], result.forumReceipt.bytes);
      assert.equal(new Bun.CryptoHasher('sha256').update(bytes).digest('hex'), r.candidateHash);
      const verdict = await forum.read(r.post, result.forumReceipt.verdict);
      assert.equal(verdict.message_reference?.message_id, r.candidateMessage);
      assert(verdict.content.includes(result.sha256));
      const guidance = result.runGuidance;
      let recoveredDeployment;
      if (result.forgeReceipt) {
        assert.deepEqual(result.lostForgeAcknowledgements,['branch','pull','comment']);
        if (result.publicationRestarts) assert.deepEqual(result.publicationRestarts,result.lostForgeAcknowledgements);
        const receipt = copy.query<{head:string;number:number;comment:number;reviewer:string},(string|number)[]>(`SELECT head,number,comment,reviewer FROM board_pull_receipts
          WHERE run=? AND task=? AND entry=? AND hash=? AND status='completed'`).get(guidance.run,r.task,r.entry,r.candidateHash);
        const worker = copy.query<{id:string;turn:string},string[]>('SELECT id,turn FROM board_workers WHERE task=? AND thread=?').get(r.task,r.reviewerThread);
        assert(worker && receipt && receipt.reviewer===worker.id);
        await readFile(join(input,'forge.json'),'utf8');
        const forge = new PilotForge(input,join(input,'seed'));
        const columns = copy.query<{name: string}, []>('PRAGMA table_info(board_pull_targets)').all();
        const namespace = columns.some(c => c.name === 'namespace')
          ? copy.query<{namespace: string}, [string]>('SELECT namespace FROM board_pull_targets WHERE run=?').get(guidance.run)!.namespace
          : 'discordex';
        const published = forge.readBack(
          guidance.run,
          r.task,
          worker.id,
          worker.turn,
          bytes,
          result.verdict,
          namespace,
          result.prFollow ? receipt.head : undefined
        );
        assert.deepEqual(published, result.forgeReceipt);
        assert.equal(receipt.number, published.pull);
        assert.equal(receipt.comment, published.comment);
        assert.equal(receipt.head, published.head);
        assert.equal(forge.snapshot().pulls.length, 1);
        assert.equal(forge.snapshot().comments.length, 1);
        if (result.prFollow) {
          const follow = result.prFollow;
          const saved = copy.query<{state:string;due:number;last:string},[string]>('SELECT state,due,last FROM board_pr_follows WHERE task=?').get(r.task);
          assert(saved?.state==='merged' && saved.due===0 && JSON.parse(saved.last).head===follow.nextHead);
          assert.equal(forge.git('rev-parse',published.branch),follow.nextHead);
          assert.equal(follow.messages.length,3);
          for (const [i,id] of follow.messages.entries()) {
            const message=await forum.read(r.post,id);
            assert(message.author.id===forum.bot && JSON.stringify(message.components).includes([published.head.slice(0,12),follow.nextHead.slice(0,12),'merged'][i]!));
          }
        }
        const proof = result.publicationFeedback;
        if (proof) {
          const restored = await restoredFactory(recovered.directory, input, forum, forge);
          try {
            const repository = forge.config.repository;
            const item = (post: string) =>
              restored.factory.item(forum.bot, post, repository, published.pull, 1, 'feedback');
            const { publication, feedback } = await item(r.post);
            assert(publication);
            assert.deepEqual(publication, { pullId: null, ...proof.origin });
            assert.equal(publication.run, guidance.run);
            assert.equal(publication.task, r.task);
            assert.equal(publication.channel, r.post);
            assert.equal(publication.hash, r.candidateHash);
            assert.equal(publication.entry, r.entry);
            assert.equal(publication.head, published.head);
            assert.equal(publication.mapping, proof.mapping);
            assert.equal(feedback.length, 1);
            assert.equal(feedback[0]?.objectId, proof.callbacks.review);
            assert.equal(feedback[0]?.head, published.head);
            assert.equal(feedback[0]?.excerpt, 'Checked the published candidate.');
            assert.equal(proof.mappingPost, result.nativeDependent.post);
            assert.notEqual(proof.mappingPost, r.post);
            await assert.rejects(item(proof.mappingPost), /unavailable/);
            const overview = await restored.factory.overview(forum.bot, forum.forum, 'open-pulls', 1);
            assert.deepEqual(
              overview.rows.map((row) => [row.repository, row.number, row.channel]),
              [[repository, published.pull, r.post]]
            );
            recoveredDeployment=await restored.deployment(proof.mappingPost,r.post,published.pull,published.head);
          } finally {
            await restored.close();
          }
        }
      }
      if (guidance) {
        assert.equal(guidance.post,r.post);
        const run = copy.query<{phase:string;task:string;actor:string},string[]>('SELECT phase,task,actor FROM board_runs WHERE forum=? AND id=?').get(forum.forum,guidance.run);
        assert(run && run.phase==='completed' && run.task===r.task && run.actor===forum.bot);
        const memberThreads=copy.query<{thread:string},string[]>('SELECT w.thread FROM board_run_workers l JOIN board_workers w ON w.id=l.worker WHERE l.run=?').all(guidance.run);
        assert.deepEqual(memberThreads.map(row=>row.thread).sort(),[r.workerThread,r.reviewerThread].sort());
        const origin=copy.query<{text:string;seq:number},(string|number)[]>(`
          SELECT json_extract(e.fact,'$.text') AS text,e.seq FROM board_run_guidance g
          JOIN board_requests receipt ON receipt.forum=g.forum AND receipt.actor=g.actor AND receipt.request=g.request
          JOIN board_events e ON e.forum=g.forum AND e.seq=json_extract(receipt.response,'$.seq') AND e.root=g.task AND e.actor=g.actor
          WHERE g.run=? AND g.task=? AND e.seq=? AND g.actor=?`).get(guidance.run,r.task,guidance.entry,'discord:'+forum.bot);
        assert(origin?.text.includes(guidance.marker));
        assert.equal(copy.query<{message:string},string[]>('SELECT message FROM outbox WHERE key=?').get('board-run:'+forum.forum+':'+guidance.run)?.message,guidance.card);
        const card=await forum.read(r.post,guidance.card),note=await forum.read(r.post,guidance.guidanceMessage);
        assert(JSON.stringify(card.components).includes('dx:run:view:'+guidance.run) && JSON.stringify(card.components).includes('Completed'));
        assert(JSON.stringify(note.components).includes(guidance.marker));
        const workerVerdict=copy.query<{result:string},string[]>(`SELECT json_extract(view,'$.result') AS result FROM board_tasks WHERE forum=? AND id=?`).get(forum.forum,r.task);
        assert(workerVerdict?.result.includes(guidance.marker) && verdict.content.includes(guidance.marker));
      }
      const steer = result.runSteer;
      if (steer) {
        assert(guidance && steer.run === guidance.run && steer.thread === r.reviewerThread);
        const saved = copy.query<{thread:string;turn:string;worker:string;digest:string;outcome:string;published:string;post:string;actor:string},string[]>(
          'SELECT thread,turn,worker,digest,outcome,published,post,actor FROM board_run_steers WHERE forum=? AND run=? AND id=?'
        ).get(forum.forum,steer.run,steer.id);
        assert.deepEqual(saved,{thread:r.reviewerThread,turn:steer.turn,worker:steer.worker,digest:steer.digest,
          outcome:'Accepted',published:'Accepted',post:r.post,actor:forum.bot});
        const audit = 'Run '+steer.run+' · Reviewer '+steer.worker+' · Steer active turn · Accepted';
        const fact = copy.query<{text:string;actor:string},(string|number)[]>(
          "SELECT json_extract(fact,'$.text') AS text,actor FROM board_events WHERE forum=? AND root=? AND seq=?"
        ).get(forum.forum,r.task,steer.entry);
        assert.deepEqual(fact,{text:audit,actor:'discord:'+forum.bot});
        const receipt = await forum.read(r.post,steer.message);
        const rendered = JSON.stringify(receipt.components);
        assert.equal(receipt.author.id,forum.bot);
        assert(rendered.includes(audit) && !rendered.includes(steer.marker));
      }
      const d = result.nativeDependent;
      assert(d && d.patchSha256 === r.candidateHash && d.prerequisite === r.task && d.candidateEntry === r.entry);
      const task = JSON.parse(
        copy
          .query<{ view: string }, [string, string]>('SELECT view FROM board_tasks WHERE forum=? AND id=?')
          .get(forum.forum, d.task)!.view
      );
      assert.equal(task.state, 'completed');
      assert.deepEqual(task.needs, [r.task]);
      assert(task.result.includes(d.receiptSha256));
      assert(JSON.stringify((await forum.read(d.post, d.card)).components).includes(d.receiptSha256));
      const jobs = copy
        .query<
          { id: string; thread: string },
          [string]
        >("SELECT id,thread FROM board_workers WHERE forum=? AND stage='ended'")
        .all(forum.forum);
      const joined=result.runJoin;
      assert.equal(jobs.length,joined?4:3);
      if(joined){
        const guest=copy.query<{agent:string;owner:string;hash:string;stage:string;thread:string|null},string[]>(`SELECT i.agent,i.owner,g.hash,w.stage,w.thread FROM board_run_guests g JOIN board_run_invites i ON i.id=g.invitation JOIN board_workers w ON g.worker=w.id WHERE i.run=? AND i.task=? AND g.worker=?`).get(joined.run,d.task,joined.worker);
        assert.deepEqual(guest,{agent:joined.agent,owner:forum.bot,hash:joined.hash,stage:'ended',thread:null});
        assert.equal(task.reviewedPatch.hash,joined.hash);
        assert.equal(task.reviewedPatch.entry,joined.entry);
        assert.equal(d.thread,joined.reviewer);
        assert.deepEqual(copy.query('SELECT owner FROM board_agents WHERE forum=? AND agent=?').get(forum.forum,joined.agent),{owner:forum.bot});
        const saved = copy.query<{ value: string }, [string]>('SELECT value FROM meta WHERE key=?')
          .get('attachments:' + d.post + ':' + joined.message);
        assert(saved, 'The restored writer must retain the joined worker’s Discord upload receipt.');
        const [attachment, ...others] = JSON.parse(saved.value);
        assert.equal(others.length, 0);
        assert.equal(attachment.id, joined.attachment);
        assert.equal(attachment.hash, joined.hash);
        const { bytes } = await forum.candidate(d.post, joined.message, attachment, joined.bytes);
        assert.equal(Bun.SHA256.hash(bytes,'hex'),joined.hash);
      }
      console.log(
        JSON.stringify({
          task: r.task,
          reviewer: r.reviewerThread,
          attachment: file[0].id,
          sha256: r.candidateHash,
          dependent: d.task,
          guidance,
          steerReceipt:steer?.message,
          guestPatch:joined?.message,
          forgeHead:result.forgeReceipt?.head,
          prCheckIns: result.prFollow,
          publicationPost:result.publicationFeedback?.origin.channel,
          recoveredDeployment,
          isolation: isolation?.(jobs, [
            ...(result.prFollow?.messages ?? []),
            r.post,
            ...(guidance?[guidance.card,guidance.guidanceMessage]:[]),
            ...(steer?[steer.message]:[]),
            ...(joined?[joined.message]:[]),
            r.candidateMessage!,
            result.forumReceipt.reply,
            verdict.id,
            d.post,
            d.card
          ],joined)
        })
      );
    } finally {
      copy.close();
    }
  } finally {
    db.close();
    await rm(scratch, { recursive: true, force: true });
  }
}
