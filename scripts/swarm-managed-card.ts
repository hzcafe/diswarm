import { discordToken, registryPath } from '../src/install.js';
import assert from 'node:assert/strict';
import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChannelType, ClientUser, REST, Routes, type APIMessage, type APIThreadChannel } from 'discord.js';
import { copyBoardDatabase, copyRegular, present } from '../src/board-backup.js';
import { BoardService, boardCli } from '../src/board-service.js';
import { Bridge } from '../src/bridge.js';
import { CodexClient } from '../src/codex.js';
import type { Config } from '../src/config.js';
import { DiscordAdapter } from '../src/discord.js';
import { discordDecisionAccess } from '../src/discord-decisions.js';
import { Store } from '../src/store.js';
import type { PilotForum } from './swarm-forum.js';

// A run reuses its post and card across retries, including an ambiguous forum-create response.
async function rehearsalPost(rest: REST, forum: PilotForum, dir: string, workers: boolean,creation?:'create'|'assign'|'evidence') {
  const file = join(dir, 'post.json'),
    marker = join(dir, 'marker');
  if (!(await present(marker))) await writeFile(marker, randomUUID(), { mode: 0o600, flag: 'wx' });
  const name =
    (creation==='evidence'?'Native evidence rehearsal · ':creation==='assign' ? 'Native assignment rehearsal · ' : creation ? 'Native creation rehearsal · ' : workers ? 'Worker lease rehearsal · ' : 'Task writer rehearsal · ') +
    (await readFile(marker, 'utf8')).slice(0, 12);
  const content = creation==='evidence'?'Automated evidence delivery rehearsal. A paired worker will post the independently reviewed patch to this task. The verifier will recover the Discord receipt, download the attachment and compare the bytes after restart and rollback.':creation==='assign' ? 'Automated task reassignment rehearsal. A scripted member selection will reserve this task for a second paired worker while the first holds its lease. The replacement will verify the previously reviewed patch.' : creation ? 'Automated native task creation rehearsal. A scripted Discord interaction will create a task here. A paired worker will verify the previously reviewed patch. The member interaction is a fixture.' : workers
    ? 'Automated Diswarm worker rehearsal. Completing the prerequisite releases this task. A separate foreground worker will verify the reviewed patch and update this card.'
    : 'Automated Diswarm writer handoff. The host will cancel the rehearsal task, restart, and verify the edit on this same card.';
  let post: string;
  if (await present(file)) post = JSON.parse(await readFile(file, 'utf8')).post;
  else {
    const matches = (t: APIThreadChannel) => t.name === name && t.parent_id === forum.forum && t.owner_id === forum.bot;
    const { threads } = (await rest.get(Routes.guildActiveThreads(forum.guild))) as { threads: APIThreadChannel[] };
    let found = threads.find(matches);
    const sent = join(dir, 'post-attempt');
    if (!found && (await present(sent))) {
      const query = new URLSearchParams({ limit: '100' });
      for (;;) {
        const page = (await rest.get(Routes.channelThreads(forum.forum, 'public'), { query })) as {
          threads: APIThreadChannel[];
          has_more: boolean;
        };
        found = page.threads.find(matches);
        if (found || !page.has_more) break;
        const before = page.threads.at(-1)?.thread_metadata?.archive_timestamp;
        assert(before && before !== query.get('before'));
        query.set('before', before);
      }
    }
    if (!found) {
      await writeFile(sent, 'attempted', { mode: 0o600 });
      found = (await rest.post(Routes.threads(forum.forum), {
        body: { name, message: { content, allowed_mentions: { parse: [] } } }
      })) as APIThreadChannel;
    }
    assert(matches(found));
    post = found.id;
    await writeFile(file, JSON.stringify({ post }), { mode: 0o600, flag: 'wx' });
  }
  const channel = (await rest.get(Routes.channel(post))) as APIThreadChannel;
  assert(
    channel.guild_id === forum.guild &&
      channel.parent_id === forum.forum &&
      channel.owner_id === forum.bot &&
      channel.name === name
  );
  assert.equal((await forum.read(post, post)).content, content);
  return post;
}

export async function verifyHistoryRollback(
  stopped: string,
  forum: string,
  ticket: string,
  task: string,
  prerequisite: string,
  after: number,
  cli: (...args: string[]) => Promise<any>, expectedCard?:{post:string;message:string;evidence?:{entry:number;message:string;sha256:string}}
) {
  const scratch = await mkdtemp(join(tmpdir(), 'dx-history-'));
  const copy = join(scratch, 'copy');
  async function mounted<T>(state: string, check: (run: (...args: string[]) => Promise<any>) => Promise<T>) {
    const store = new Store(registryPath(state)),
      board = new BoardService(store, forum, () => {});
    try {
      board.listen(state);
      return await check((...args) => boardCli(state, args).then(JSON.parse));
    } finally {
      await board.close();
      store.close();
    }
  }
  const read = async (run: (...args: string[]) => Promise<any>) => ({
    worker: await run('history', task),
    prerequisite: await run('history', prerequisite),
    tail: await run('history', task, String(after))
  });
  try {
    await mkdir(join(copy, 'board'), { recursive: true, mode: 0o700 });
    await copyBoardDatabase(stopped, copy);
    await copyRegular(join(stopped, 'board', 'task-writers'), join(copy, 'board', 'task-writers'));
    const before = await mounted(copy, async (run) => ({
      history: await read(run),
      sealed: await run('seal-native', ticket)
    }));
    const restored = await cli(
      'recover-task-delta',
      copy,
      before.sealed.stage,
      before.sealed.writer,
      join(scratch, 'restored')
    );
    const recovered = await mounted(restored.directory, read);
    assert.deepEqual(recovered, before.history);
    if(expectedCard) {
      const store=new Store(registryPath(restored.directory));
      try {assert.equal(store.messageId('board:'+forum+':'+task+':'+expectedCard.post),expectedCard.message);}
      finally {store.close();}
    }
    if(expectedCard?.evidence) {
      const e=expectedCard.evidence;
      const file=join(scratch,'restored-evidence');
      await mounted(restored.directory,run=>run('file',task,String(e.entry),e.sha256,'--output',file));
      assert.equal(new Bun.CryptoHasher('sha256').update(await readFile(file)).digest('hex'),e.sha256);
      const store=new Store(registryPath(restored.directory));
      try {assert.equal(store.messageId('board-entry:'+forum+':'+e.entry),e.message);} finally {store.close();}
    }
    assert.equal(recovered.tail.length, 2);
    return {
      ...(expectedCard?{restoredCard:expectedCard.message}:{}),
      workerEntries: recovered.worker.length,
      prerequisiteEntries: recovered.prerequisite.length,
      historySha256: new Bun.CryptoHasher('sha256').update(JSON.stringify(recovered)).digest('hex'),
      continuedFrom: after,
      returned: recovered.tail.map((entry: { seq: number }) => entry.seq),
      registrySha256: restored.registrySha256
    };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export async function verifyManagedCard(
  config: Config,
  forum: PilotForum,
  dir: string,
  cli: (...args: string[]) => Promise<any>,
  patch?: { bytes: Uint8Array; sha256: string },creation?:'create'|'assign'|'evidence'
) {
  const rest = new REST().setToken(discordToken()!);
  const parent = (await rest.get(Routes.channel(forum.forum))) as { type: ChannelType; name: string; guild_id: string };
  assert(parent.type === ChannelType.GuildForum && parent.name === 'swarm-pilot' && parent.guild_id === forum.guild);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const lock = new Database(join(dir, 'run.sqlite'), { create: true });
  try {
    lock.exec('BEGIN IMMEDIATE');
    const post = await rehearsalPost(rest, forum, dir, !!patch,creation),
      state = join(dir, 'state');
    const conf = {
      guildId: forum.guild,
      channelId: config.channelId,
      boardForumId: forum.forum,
      allowedUserIds: config.allowedUserIds,
      approverUserIds: config.approverUserIds,
      stateDir: state,projectRoots:[dir]
    } as Config;
    await writeFile(join(dir, 'config.json'), JSON.stringify(conf), { mode: 0o600 });
    async function open() {
      const store = new Store(registryPath(state), 'managed-card-rehearsal');
      let adapter: DiscordAdapter;
      const board = new BoardService(store,forum.forum,()=>{},conf,
        (member,channel,mode,message)=>discordDecisionAccess(adapter.client,conf,member,channel,mode,message));
      adapter = new DiscordAdapter(conf, store, board);
      try {
        adapter.client.rest.setToken(discordToken()!);
        adapter.client.user = Reflect.construct(ClientUser as Function, [
          adapter.client,
          await adapter.client.rest.get(Routes.user('@me'))
        ]);
        await adapter.client.guilds.fetch(forum.guild);
        board.listen(state);
        let closed = false;
        return {
          store,
          board,
          adapter,
          close: async () => {
            if (closed) return;
            closed = true;
            await adapter.close();
            store.close();
          }
        };
      } catch (error) {
        await adapter.close();
        store.close();
        throw error;
      }
    }
    if(creation && patch) {
      const {verifyNativeCreation}=await import('./swarm-managed-create.js');
      return await verifyNativeCreation(dir,conf,post,forum,open,cli,patch,rest,creation==='assign',creation==='evidence');
    }
    let host = await open();
    try {
      const taskKey = 'writer-source',
        owner = 'local:' + process.getuid!() + '+pilot';
      const prerequisite = patch
        ? host.board.act(owner, 'source-prerequisite', {
            action: 'create',
            text: 'Make the reviewed candidate available for verification.',
            needs: []
          })
        : undefined;
      const task = host.board.act(owner, taskKey, {
        action: 'create',
        text: prerequisite
          ? 'Verify the reviewed patch with the foreground worker.'
          : 'Verify managed task-card delivery after a cold restart.',
        needs: prerequisite ? [prerequisite.id] : [],
        ...(prerequisite ? { labels: { lane: 'verify' } } : {}),
        channel: post,
        recordAfter: post
      });
      const key = 'board:' + forum.forum + ':' + task.id + ':' + post;
      const before = host.board.writerHandoff();
      const noSession = async (): Promise<never> => {
        throw Error('Unexpected session route');
      };
      if (!host.store.messageId(key)) {
        const bridge = new Bridge(conf, new CodexClient('unused-pilot-socket'), host.store, {
          createThread: noSession,
          checkThread: noSession,
          edit: noSession,
          send: (channel, delivery, nonce, revised, retry) => {
            assert(channel === post && delivery.boardTask?.id === task.id);
            return host.adapter.send(channel, delivery, nonce, revised, retry);
          }
        });
        await bridge.flush();
      }
      const card = host.store.messageId(key);
      assert(card, 'Missing source card receipt');
      const first = await forum.read(post, card);
      assert(JSON.stringify(first.components).includes(task.id));
      let parked = before;
      if (!parked) {
        assert(JSON.stringify(first.components).includes('dx:board:cancel:' + task.id));
        await cli('drain');
        const stage = await cli('stage-current', join(dir, 'stages'));
        await writeFile(join(dir, 'stage'), stage.directory, { mode: 0o600 });
        parked = (await cli('park-source', stage.directory, '0')).handoff;
      }
      assert(parked);
      if (parked.state === 'parked')
        await cli('activate-native', await readFile(join(dir, 'stage'), 'utf8'), parked.ticket);
      assert.equal((await cli('operations')).writer, 'native');

      if (patch && prerequisite) {
        const readyFile = join(dir, 'ready.json'),
          checkFile = join(dir, 'reviewed.patch'),
          proofFile = join(dir, 'worker.json');
        const result = 'Verified SHA-256 ' + patch.sha256;
        await cli('resume', '--request-id', 'admit-workers');
        const take = await cli('claim', prerequisite.id, '--profile', 'implementer', '--request-id', 'take');
        const renewed = await cli(
          'renew',
          prerequisite.id,
          String(take.epoch),
          '--profile',
          'implementer',
          '--request-id',
          'renew'
        );
        assert(renewed.until >= take.until && renewed.holder === take.holder);
        await host.close();
        host = await open();
        const prior = await cli('show', prerequisite.id);
        if (prior.state === 'claimed') {
          assert.equal(prior.holder, take.holder);
          await assert.rejects(
            cli('complete', prerequisite.id, String(take.epoch), 'wrong', '--profile', 'outsider'),
            /no longer yours/
          );
        }
        await cli(
          'complete',
          prerequisite.id,
          String(take.epoch),
          'Ready for verification',
          '--profile',
          'implementer',
          '--request-id',
          'finish'
        );
        if (!(await present(readyFile))) {
          await host.adapter.deliverNativeCards();
          const ready = await forum.read(post, card);
          assert(JSON.stringify(ready.components).includes('dx:board:claim:' + task.id));
          assert.equal((await cli('show', task.id)).state, 'ready');
          await writeFile(readyFile, JSON.stringify({ card: ready.id, edited: ready.edited_timestamp }), {
            flag: 'wx',
            mode: 0o600
          });
        }
        const currentTask = await cli('show', task.id);
        if (currentTask.state !== 'completed') {
          await writeFile(checkFile, patch.bytes, { mode: 0o600 });
          // Check the actual Discord download in the child invoked by the packaged supervisor.
          const program =
            "const [file,hash,id,proof]=process.argv.slice(1);const bytes=await Bun.file(file).arrayBuffer();const actual=new Bun.CryptoHasher('sha256').update(bytes).digest('hex');if(actual!==hash||process.env.BOARD_TASK!==id)process.exit(2);const data=JSON.stringify({task:id,hash:actual,bytes:bytes.byteLength,profile:process.env.BOARD_PROFILE});await Bun.write(proof,data);console.log(data)";
          await cli(
            'run',
            '--ready',
            '--from',
            owner,
            '--label',
            'lane=verify',
            '--profile',
            'verifier',
            '--result',
            result,
            '--',
            process.execPath,
            '-e',
            program,
            checkFile,
            patch.sha256,
            task.id,
            proofFile
          );
        }
        const worker = JSON.parse(await readFile(proofFile, 'utf8'));
        assert(
          worker.hash === patch.sha256 &&
            worker.bytes === patch.bytes.length &&
            worker.task === task.id &&
            worker.profile === 'verifier'
        );
        await cli('drain', '--request-id', 'finished-workers');
        await host.adapter.deliverNativeCards();
        const final = await forum.read(post, card),
          rendered = JSON.stringify(final.components);
        assert(rendered.includes('completed') && rendered.includes(result) && !rendered.includes('dx:board:'));
        assert.equal(host.board.tasks.get(task.id).state, 'waiting');
        const messages = (await rest.get(Routes.channelMessages(post), {
          query: new URLSearchParams({ limit: '100' })
        })) as APIMessage[];
        assert(
          messages.length < 100 &&
            messages.filter((m) => JSON.stringify(m.components ?? []).includes(task.id)).length === 1
        );
        const operations = await cli('operations');
        assert(operations.drained && operations.managed.requests === 0 && operations.managed.pendingCards === 0);
        const entries = await cli('history', task.id),
          ready = entries.find((entry: any) => entry.type === 'task.ready');
        assert(ready?.actor === 'board');
        const tail = await cli('history', task.id, String(ready.seq));
        assert.deepEqual(
          tail.map((entry: any) => entry.type),
          ['task.claimed', 'task.completed']
        );
        assert.equal(tail[1].result, result);
        assert.equal(tail[1].actor, 'local:' + process.getuid!() + '+verifier');
        assert.deepEqual(await cli('wait', String(ready.seq), task.id), tail);
        // Read the actual post permissions, then compare its member-visible page to the host socket.
        const page = await host.board.postHistory(conf.allowedUserIds[0]!, post, task.id, post);
        assert.deepEqual(page.entries.slice(0, 3), [tail[1], tail[0], ready]);
        await host.close();
        const rollback = await verifyHistoryRollback(state, forum.forum, parked.ticket, task.id, prerequisite.id, ready.seq, cli);
        host = await open();
        assert.equal(host.board.writerHandoff()?.state, 'native');
        assert.deepEqual(await cli('history', task.id), entries);
        return {
          post,
          card,
          task: task.id,
          prerequisite: prerequisite.id,
          holderAfterRestart: renewed.holder,
          epoch: take.epoch,
          readyReceipt: JSON.parse(await readFile(readyFile, 'utf8')),
          worker,
          readBackEdit: final.edited_timestamp,
          history: {
            ready: ready.seq,
            claimed: tail[0].seq,
            completed: tail[1].seq,
            actor: tail[1].actor,
            result: tail[1].result,
            memberPageMatched: true
          },
          rollback,
          visibleCopies: 1,
          nativeState: 'completed',
          archivedState: 'waiting',
          operations
        };
      }
      const reason = 'Verified native writer handoff.',
        ack = join(dir, 'accepted-edit.json');
      const retry = () => cli('cancel', task.id, reason, '--profile', 'pilot', '--request-id', 'writer-cancel');
      const canceled = await retry();
      assert(
        canceled.id === task.id && canceled.state === 'canceled' && host.board.tasks.get(task.id).state === 'ready'
      );
      if (!(await present(ack))) {
        const patch = host.adapter.client.rest.patch.bind(host.adapter.client.rest);
        host.adapter.client.rest.patch = async (route, options) => {
          if (route !== Routes.channelMessage(post, card)) return patch(route, options);
          const result = (await patch(route, options)) as APIMessage;
          assert(
            result.id === card && result.channel_id === post && JSON.stringify(result.components).includes(reason)
          );
          await writeFile(ack, JSON.stringify({ card: result.id, edited: result.edited_timestamp }), {
            mode: 0o600,
            flag: 'wx'
          });
          throw Error('Scripted loss of accepted managed card edit');
        };
        await assert.rejects(host.adapter.deliverNativeCards(), /Scripted loss/);
        assert.equal((await cli('operations')).managed.retryingCards, 1);
      }
      await host.close();
      host = await open();
      assert.deepEqual(await retry(), canceled);
      // Re-enter through the normal Discord projection tick at its persisted retry deadline.
      const deadline = Date.now() + 15000;
      while ((await cli('operations')).managed.pendingCards) {
        assert(Date.now() < deadline, 'Timed out waiting for the confirmed card edit');
        await host.adapter.deliverNativeCards();
        await Bun.sleep(200);
      }
      const final = await forum.read(post, card);
      const messages = (await rest.get(Routes.channelMessages(post), {
        query: new URLSearchParams({ limit: '100' })
      })) as APIMessage[];
      assert(messages.length < 100);
      const copies = messages.filter(
        (m) => m.author.id === forum.bot && JSON.stringify(m.components ?? []).includes(task.id)
      );
      assert.deepEqual(
        copies.map((m) => m.id),
        [card]
      );
      const rendered = JSON.stringify(final.components);
      assert(rendered.includes(reason) && rendered.includes('canceled') && !rendered.includes('dx:board:'));
      const proof = JSON.parse(await readFile(ack, 'utf8'));
      assert(final.edited_timestamp && Date.parse(final.edited_timestamp) >= Date.parse(proof.edited));
      assert.equal(proof.card, card);
      return {
        post,
        card,
        task: task.id,
        firstAcceptedEdit: proof.edited,
        readBackEdit: final.edited_timestamp,
        visibleCopies: copies.length,
        nativeState: canceled.state,
        archivedState: host.board.tasks.get(task.id).state,
        operations: await cli('operations')
      };
    } finally {
      await host.close();
    }
  } finally {
    lock.close();
  }
}
