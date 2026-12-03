import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { REST, Routes, type APIMessage } from 'discord.js';
import { present } from '../src/board-backup.js';
import type { Config } from '../src/config.js';
import type { BoardService } from '../src/board-service.js';
import type { DiscordAdapter } from '../src/discord.js';
import type { Store } from '../src/store.js';
import { verifyHistoryRollback } from './swarm-managed-card.js';
import type { PilotForum } from './swarm-forum.js';
type Host = { store: Store; board: BoardService; adapter: DiscordAdapter; close: () => Promise<void> };

export async function verifyNativeCreation(
  dir: string,
  conf: Config,
  post: string,
  forum: PilotForum,
  open: () => Promise<Host>,
  cli: (...args: string[]) => Promise<any>,
  patch: { bytes: Uint8Array; sha256: string },
  rest: REST,
  assign = false,
  evidenceRun = false
) {
  let host = await open();
  const member = conf.allowedUserIds[0]!,
    credential = join(dir, 'worker.key'),
    replacement = join(dir, 'replacement.key'),
    state = conf.stateDir;
  const claimArgs = [
    'create',
    'Check in the reviewed candidate',
    '--claim',
    '--for',
    'creator',
    '--label',
    'lane=prepare',
    '--profile',
    'creator',
    '--request-id',
    'atomic-root'
  ];
  const restart = async () => {
    await host.close();
    host = await open();
  };
  try {
    host.store.db.exec(
      'DROP TRIGGER IF EXISTS dx_fixture_create; DROP TRIGGER IF EXISTS dx_fixture_send; DROP TRIGGER IF EXISTS dx_fixture_assign; DROP TRIGGER IF EXISTS dx_fixture_reply; DROP TRIGGER IF EXISTS dx_fixture_receipt'
    );
    let park = host.board.writerHandoff();
    if (!park) {
      await cli('create', 'Seed the transfer', '--request-id', 'seed');
      if (!(await present(credential))) await cli('pair', member, 'creation-pilot', '--credential-file', credential);
      if (assign && !(await present(replacement)))
        await cli('pair', member, 'assignment-replacement', '--credential-file', replacement);
      await cli('drain');
      const stage = await cli('stage-current', join(dir, 'stages'));
      await writeFile(join(dir, 'stage'), stage.directory, { mode: 0o600 });
      park = (await cli('park-source', stage.directory, '0')).handoff;
    }
    assert(park);
    if (park.state === 'parked') await cli('activate-native', await readFile(join(dir, 'stage'), 'utf8'), park.ticket);
    const agent = host.board.decisions.agentIdentity((await readFile(credential, 'utf8')).trim());
    await cli('resume', '--request-id', 'admit');
    if (
      !host.store.db
        .query("SELECT 1 FROM board_managed_requests WHERE ticket=? AND request='atomic-root'")
        .get(park.ticket)
    ) {
      host.store.db.exec(
        "CREATE TRIGGER dx_fixture_create BEFORE UPDATE OF response ON board_managed_requests WHEN NEW.request='atomic-root' BEGIN SELECT RAISE(ABORT,'fixture lost create reply'); END"
      );
      try {
        await assert.rejects(cli(...claimArgs), /fixture lost create reply/);
      } finally {
        host.store.db.exec('DROP TRIGGER dx_fixture_create');
      }
      await restart();
    }
    const prerequisite = await cli(...claimArgs);
    assert.equal(prerequisite.epoch, 1);
    assert.equal(prerequisite.state, 'claimed');
    assert.deepEqual(await cli(...claimArgs), prerequisite);
    await assert.rejects(
      cli('create', 'Changed request', '--profile', 'creator', '--request-id', 'atomic-root'),
      /another action/
    );
    // A scripted slash interaction uses the real post, allowlist and current Discord permissions.
    const channel = await host.adapter.client.channels.fetch(post, { force: true });
    assert(channel?.isThread() && channel.parentId === forum.forum);
    let response = '';
    await (host.adapter as any).interact({
      id: post,
      commandName: 'diswarm',
      guildId: forum.guild,
      channelId: post,
      channel,
      user: { id: member },
      isChatInputCommand: () => true,
      isButton: () => false,
      isModalSubmit: () => false,
      options: {
        getSubcommandGroup: () => 'task',
        getSubcommand: () => 'create',
        getBoolean: () => false,
        getString: (key: string) =>
          ({
            needs: prerequisite.id,
            for: 'agent:' + agent,
            labels: 'lane=verify',
            text: 'Verify the reviewed patch from Discord.'
          })[key as 'text']
      },
      deferReply: async () => {},
      editReply: async (v: any) => {
        response = typeof v === 'string' ? v : v.content;
      }
    });
    assert.equal(response, 'Accepted');
    const task = host.board.inThread(post)!;
    assert(task && task.needs.includes(prerequisite.id));
    assert.equal(task.assignmentScope?.task, task.id);
    const binding = () =>
      host.store.db
        .query<
          { message: string | null; attempted: number },
          [string, string]
        >('SELECT message,attempted FROM board_managed_cards WHERE ticket=? AND id=?')
        .get(park.ticket, task.id)!;
    if (!binding().attempted) {
      host.store.db.exec(
        "CREATE TRIGGER dx_fixture_send BEFORE UPDATE OF message ON board_managed_cards WHEN NEW.message IS NOT NULL BEGIN SELECT RAISE(ABORT,'fixture lost Discord receipt'); END"
      );
      try {
        await assert.rejects(host.adapter.deliverNativeCards(), /fixture lost Discord receipt/);
      } finally {
        host.store.db.exec('DROP TRIGGER dx_fixture_send');
      }
      await restart();
    }
    const cardDeadline = Date.now() + 30000;
    while (!binding().message) {
      if (Date.now() > cardDeadline) throw new Error('Timed out reading the first task card back.');
      await host.adapter.deliverNativeCards();
      if (!binding().message) await Bun.sleep(250);
    }
    const card = binding().message!;
    const waiting = join(dir, 'waiting.json');
    if (!(await present(waiting))) {
      const msg = await forum.read(post, card);
      assert(JSON.stringify(msg.components).includes('waiting') && JSON.stringify(msg.components).includes(task.id));
      await writeFile(waiting, JSON.stringify({ id: card, edited: msg.edited_timestamp }), { flag: 'wx', mode: 0o600 });
    }
    let evidence:
      | {
          entry: number;
          message: string;
          attachment: string;
          sha256: string;
          bytes: number;
          visibleCopies: number;
          author: string;
        }
      | undefined;
    if (evidenceRun) {
      const input = join(dir, 'reviewed-candidate.txt');
      if (!(await present(input))) await writeFile(input, patch.bytes, { flag: 'wx', mode: 0o600 });
      const args = [
        'post',
        task.id,
        'Reviewed candidate · SHA-256 ' + patch.sha256,
        '--file',
        input,
        '--credential-file',
        credential,
        '--request-id',
        'candidate'
      ];
      if (
        !host.store.db
          .query("SELECT 1 FROM board_managed_requests WHERE ticket=? AND request='candidate'")
          .get(park.ticket)
      ) {
        host.store.db.exec(
          "CREATE TRIGGER dx_fixture_reply BEFORE UPDATE OF response ON board_managed_requests WHEN NEW.request='candidate' BEGIN SELECT RAISE(ABORT,'lost evidence acceptance'); END"
        );
        try {
          await assert.rejects(cli(...args), /lost evidence acceptance/);
        } finally {
          host.store.db.exec('DROP TRIGGER dx_fixture_reply');
        }
        await restart();
      }
      const { seq } = await cli(...args);
      assert.deepEqual(await cli(...args), { seq });
      const receipt = () =>
        host.store.db
          .query<
            { message: string; delivered: number; attempts: number },
            [string, number]
          >('SELECT message,delivered,attempts FROM board_managed_replies WHERE ticket=? AND entry=?')
          .get(park.ticket, seq)!;
      if (!receipt().attempts) {
        host.store.db.exec(
          "CREATE TRIGGER dx_fixture_receipt BEFORE UPDATE OF delivered ON board_managed_replies WHEN NEW.delivered=1 BEGIN SELECT RAISE(ABORT,'lost Discord evidence receipt'); END"
        );
        try {
          await assert.rejects(host.adapter.deliverNativeCards(), /lost Discord evidence receipt/);
        } finally {
          host.store.db.exec('DROP TRIGGER dx_fixture_receipt');
        }
        await restart();
      }
      const deadline = Date.now() + 40000;
      while (!receipt().delivered) {
        if (Date.now() > deadline) throw new Error('Timed out confirming the Discord evidence.');
        await host.adapter.deliverNativeCards();
        if (!receipt().delivered) await Bun.sleep(250);
      }
      const message = receipt().message;
      const saved = JSON.parse(host.store.getMeta('attachments:' + post + ':' + message)!);
      assert.equal(saved.length, 1);
      assert.equal(saved[0].hash, patch.sha256);
      const discord = await forum.candidate(post, message, saved[0], patch.bytes.length);
      assert.deepEqual(Buffer.from(discord.bytes), Buffer.from(patch.bytes));
      const output = join(dir, 'native-evidence-' + seq + '.txt');
      const scratch = await mkdtemp(join(dir, 'read-back-'));
      try {
        const fresh = join(scratch, 'candidate.txt');
        await cli('file', task.id, String(seq), patch.sha256, '--credential-file', credential, '--output', fresh);
        const bytes = await readFile(fresh);
        assert.deepEqual(bytes, Buffer.from(discord.bytes));
        if (!(await present(output))) await writeFile(output, bytes, { flag: 'wx', mode: 0o600 });
        assert.deepEqual(await readFile(output), bytes);
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
      const snapshot = host.board.snapshotDiscussion(task);
      const discussion = [...host.board.discussionLines(task.id, post, snapshot)].map((l) => JSON.parse(l));
      assert(
        discussion.some((e) => e.seq === seq && e.actor === 'agent:' + agent && e.files?.[0].hash === patch.sha256)
      );
      const messages = (await rest.get(Routes.channelMessages(post), {
        query: new URLSearchParams({ limit: '100' })
      })) as APIMessage[];
      const footer = host.store.db
        .query<
          { event: string },
          [string, number]
        >('SELECT event FROM board_managed_replies WHERE ticket=? AND entry=?')
        .get(park.ticket, seq)!.event;
      assert(
        messages.length < 100 &&
          messages.filter((m) => JSON.stringify(m.components ?? []).includes(footer)).length === 1
      );
      evidence = {
        entry: seq,
        message,
        attachment: saved[0].id,
        sha256: patch.sha256,
        bytes: discord.bytes.length,
        visibleCopies: 1,
        author: 'agent:' + agent
      };
    }
    await cli(
      'complete',
      prerequisite.id,
      '1',
      'Candidate ready',
      '--profile',
      'creator',
      '--request-id',
      'release-verifier'
    );
    await host.adapter.deliverNativeCards();
    const finalCredential = assign ? replacement : credential;
    const finalAgent = host.board.decisions.agentIdentity((await readFile(finalCredential, 'utf8')).trim());
    let assignment;
    if (assign) {
      const target = 'agent:' + finalAgent;
      const worker = (key: string, ...args: string[]) => cli(...args, '--credential-file', key);
      const original = (await cli('history', task.id)).find(
        (e: any) => e.type === 'task.assigned' && e.assignee === 'agent:' + agent
      );
      assert(original);
      const selection = 'dx:assign:pick:' + task.id + ':' + task.recordAfter + ':' + original.seq;
      const pick = async (id: string, value: string) => {
        let content = '';
        const report = async (payload: any) => {
          content = payload.content;
        };
        await (host.adapter as any).interact({
          id,
          customId: selection,
          channelId: post,
          channel,
          guildId: forum.guild,
          user: { id: member },
          isChatInputCommand: () => false,
          isStringSelectMenu: () => true,
          isButton: () => false,
          isModalSubmit: () => false,
          values: [value],
          deferUpdate: async () => {},
          editReply: report,
          followUp: report,
          reply: report
        });
        return content;
      };
      const id = String(BigInt(card) + 1n);
      if (
        !host.store.db
          .query('SELECT 1 FROM board_managed_requests WHERE ticket=? AND actor=? AND request=?')
          .get(park.ticket, 'discord:' + member, id)
      ) {
        const held = await worker(credential, 'claim', task.id, '--request-id', 'hold-initial');
        let menu: any;
        await (host.adapter as any).interact({
          id: String(BigInt(card) + 2n),
          guildId: forum.guild,
          commandName: 'diswarm',
          user: { id: member },
          channelId: post,
          channel,
          isChatInputCommand: () => true,
          isButton: () => false,
          isModalSubmit: () => false,
          options: { getSubcommandGroup: () => 'task', getSubcommand: () => 'assign' },
          deferReply: async () => {},
          editReply: async (v: any) => {
            menu = JSON.parse(JSON.stringify(v));
          }
        });
        assert.equal(menu.components[0].components[0].custom_id, selection);
        assert(menu.components[0].components[0].options.some((o: any) => o.value === target));
        assert.equal(held.holder, 'agent:' + agent);
        host.store.db.exec(
          "CREATE TRIGGER dx_fixture_assign BEFORE UPDATE OF response ON board_managed_requests WHEN json_extract(NEW.command,'$.action')='assign' BEGIN SELECT RAISE(ABORT,'fixture lost assignment receipt'); END"
        );
        try {
          assert.match(await pick(id, target), /fixture lost assignment receipt/);
        } finally {
          host.store.db.exec('DROP TRIGGER dx_fixture_assign');
        }
        await restart();
      }
      assert.equal(await pick(id, target), 'Assigned to ' + target + '.');
      const history = await cli('history', task.id);
      const changes = history.filter((e: any) => e.type === 'task.assigned' && e.assignee === target);
      assert.equal(changes.length, 1);
      const lease = history.find((e: any) => e.type === 'task.claimed' && e.actor === 'agent:' + agent);
      assert(lease);
      const current = await cli('show', task.id);
      if (current.state === 'claimed' && current.holder === 'agent:' + agent) {
        const mine = await worker(replacement, 'show', task.id);
        assert.equal(mine.epoch, lease.epoch);
        assert.equal(mine.until, lease.until);
        assert.equal(mine.holder, current.holder);
        await assert.rejects(worker(replacement, 'renew', task.id, String(lease.epoch)), /no longer yours/);
        assert.match(await pick(String(BigInt(card) + 3n), 'pool'), /assignment changed/);
        await worker(credential, 'release', task.id, String(lease.epoch), '--request-id', 'release-initial');
      }
      await assert.rejects(worker(credential, 'history', task.id), /unavailable/);
      await host.adapter.deliverNativeCards();
      assignment = { former: agent, replacement: finalAgent, revision: changes[0].seq, previousEpoch: lease.epoch };
    }
    const result = 'Verified SHA-256 ' + patch.sha256,
      proofFile = join(dir, 'worker.json');
    if ((await cli('show', task.id)).state !== 'completed') {
      const ready = await forum.read(post, card);
      assert(JSON.stringify(ready.components).includes('dx:board:claim:' + task.id));
      const path = join(dir, 'reviewed.patch');
      await writeFile(
        path,
        evidence ? await readFile(join(dir, 'native-evidence-' + evidence.entry + '.txt')) : patch.bytes,
        { mode: 0o600 }
      );
      const program =
        "const [file,hash,task,receipt]=process.argv.slice(1);const b=await Bun.file(file).arrayBuffer();const seen=new Bun.CryptoHasher('sha256').update(b).digest('hex');if(process.env.BOARD_TASK!==task||seen!==hash)process.exit(2);const r=JSON.stringify({task,sha256:seen,bytes:b.byteLength});await Bun.write(receipt,r);console.log(r)";
      await cli(
        'run',
        '--ready',
        '--credential-file',
        finalCredential,
        '--label',
        'lane=verify',
        '--result',
        result,
        '--',
        process.execPath,
        '-e',
        program,
        path,
        patch.sha256,
        task.id,
        proofFile
      );
    }
    const worker = JSON.parse(await readFile(proofFile, 'utf8'));
    assert.deepEqual(worker, { task: task.id, sha256: patch.sha256, bytes: patch.bytes.length });
    await cli('drain', '--request-id', 'finished');
    await host.adapter.deliverNativeCards();
    const final = await forum.read(post, card),
      visible = JSON.stringify(final.components);
    assert(visible.includes('completed') && visible.includes(result));
    const messages = (await rest.get(Routes.channelMessages(post), {
      query: new URLSearchParams({ limit: '100' })
    })) as APIMessage[];
    assert(
      messages.length < 100 && messages.filter((m) => JSON.stringify(m.components ?? []).includes(task.id)).length === 1
    );
    const history = await cli('history', task.id, '--credential-file', finalCredential);
    const ready = history.find((entry: any) => entry.type === (assign ? 'task.released' : 'task.ready'));
    assert(ready && history.at(-1).actor === 'agent:' + finalAgent && history.at(-1).result === result);
    if (assignment)
      assert.equal(history.filter((e: any) => e.type === 'task.claimed').at(-1).epoch, assignment.previousEpoch + 1);
    const rootHistory = await cli('history', prerequisite.id);
    assert.equal(rootHistory.filter((e: any) => e.type === 'task.claimed').length, 1);
    const operations = await cli('operations');
    assert(operations.drained && !operations.managed.pendingCards);
    assert.throws(() => host.board.tasks.get(task.id));
    assert.throws(() => host.board.tasks.get(prerequisite.id));
    await host.close();
    const rollback = await verifyHistoryRollback(
      state,
      forum.forum,
      park.ticket,
      task.id,
      prerequisite.id,
      ready.seq,
      cli,
      { message: card, post, evidence }
    );
    return {
      post,
      card,
      task: task.id,
      prerequisite: prerequisite.id,
      epoch: prerequisite.epoch,
      agent,
      assignment,
      evidence,
      worker,
      scriptedInteraction: 'task create',
      visibleCopies: 1,
      finalEdit: final.edited_timestamp,
      rollback,
      operations
    };
  } finally {
    await host.close();
  }
}
