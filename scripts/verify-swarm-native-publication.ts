import { discordToken, registryPath } from '../src/install.js';
import { Database } from 'bun:sqlite';
import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, rm, cp, copyFile, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { ClientUser, ComponentType, RESTEvents, Routes, type APIMessage } from 'discord.js';
import { openBoardAuthority } from '../src/board-authority.js';
import { present } from '../src/board-backup.js';
import { BoardService } from '../src/board-service.js';
import { Bridge } from '../src/bridge.js';
import { CodexClient } from '../src/codex.js';
import { readConfig } from '../src/config.js';
import { DiscordAdapter } from '../src/discord.js';
import { Store } from '../src/store.js';
import { PilotForum } from './swarm-forum.js';
import { observeProduction } from './swarm-isolation.js';

const [source, binary, working, mode] = process.argv.slice(2);
assert(
  source && binary && working,
  'Supply the stopped pilot, compiled executable, and private rehearsal directory. Reuse that directory to retry.'
);
const pilot = resolve(source),
  executable = resolve(binary),
  root = resolve(working),
  stopped = join(root, 'backup'),
  live = join(root, 'bridge'),
  writer = join(root, 'writer');
assert(![pilot, root].some((p, i) => [root, pilot][i]!.startsWith(p + '/')) && root !== pilot);
assert(mode === undefined || ['--edit','--handoff','--managed-card','--managed-workers','--managed-create','--managed-assign','--managed-evidence'].includes(mode));
let activeState = live,
  cliConfig = join(root, 'discordex.config.json');
const config = await readConfig(),
  result = JSON.parse(await readFile(join(pilot, 'result.json'), 'utf8')),
  receipt = result.forumReceipt;
const check = observeProduction(config.stateDir),
  forum = await PilotForum.connect(config.guildId, config.boardForumId);
assert.equal(receipt.guild, forum.guild);
assert.equal(receipt.forum, forum.forum);
const reviewed = result.fixtureReceipts.find(
  (r: any) =>
    r.task === result.task &&
    r.actor === 'fixture-approver' &&
    r.reviewerThread !== r.workerThread &&
    !r.reviewerThread.startsWith('fixture-') &&
    r.candidateHash === result.sha256 &&
    r.candidateMessage === receipt.candidate
);
assert(reviewed);
const verdict = await forum.read(receipt.post, receipt.verdict);
assert(verdict.content.includes(result.sha256) && verdict.message_reference?.message_id === receipt.candidate);
const sha = (data: Uint8Array) => new Bun.CryptoHasher('sha256').update(data).digest('hex');
const snapshot = new Database(join(pilot, 'board.sqlite'), { readonly: true });
let uploaded;
try {
  const meta = snapshot
    .query<{ value: string }, [string]>('SELECT value FROM meta WHERE key=?')
    .get('attachments:' + receipt.post + ':' + receipt.candidate);
  uploaded = JSON.parse(meta!.value).find((f: { id: string }) => f.id === receipt.attachment);
  assert(uploaded && uploaded.hash === result.sha256);
} finally {
  snapshot.close();
}
const original = await forum.candidate(receipt.post, receipt.candidate, uploaded, receipt.bytes);
assert.equal(sha(original.bytes), result.sha256);
await mkdir(root, { recursive: true, mode: 0o700 });
const runCli = async (status: number, ...args: string[]) => {
  const p = Bun.spawn([executable, 'board', ...args], {
    cwd: root,
    env: { PATH: '/usr/bin:/bin', DISWARM_CONFIG: cliConfig },
    stdout: 'pipe',
    stderr: 'pipe'
  });
  const [code, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
  assert.equal(code, status, err || out);
  return JSON.parse(out);
};
const cli = (...args: string[]) => runCli(0, ...args);
if (mode?.startsWith('--managed-')) {
  const { verifyManagedCard } = await import('./swarm-managed-card.js');
  const dir = join(root, mode.slice(2));
  cliConfig = join(dir, 'config.json');
  const managed = await verifyManagedCard(config,forum,dir,cli,mode==='--managed-card'?undefined:{bytes:original.bytes,sha256:result.sha256},
    mode==='--managed-create'?'create':mode==='--managed-assign'?'assign':mode==='--managed-evidence'?'evidence':undefined);
  const evidence = {managed, reviewedTask:result.task, candidate:receipt.candidate, verdict:receipt.verdict,
    reviewer:reviewed.reviewerThread, fixtureApproval:reviewed.actor, sha256:sha(original.bytes), bytes:original.bytes.length,
    isolation:check?.(result.workers,[managed.post,managed.card,receipt.post,receipt.candidate,receipt.verdict])};
  await writeFile(join(dir,'evidence.json'),JSON.stringify(evidence,null,2)+'\n',{mode:0o600});
  console.log(JSON.stringify(evidence));
  process.exit(0);
}
if (!(await present(stopped))) {
  await mkdir(stopped, { mode: 0o700 });
  for (const suffix of ['', '-wal'])
    if (await present(join(pilot, 'board.sqlite' + suffix)))
      await copyFile(join(pilot, 'board.sqlite' + suffix), registryPath(stopped) + suffix);
}
if (mode === '--handoff') {
  const run = await mkdtemp(join(root, 'handoff-'));
  const state = join(run, 'state');
  await cp(stopped, state, { recursive: true });
  cliConfig = join(run, 'config.json');
  const configure = (stateDir: string) =>
    writeFile(
      cliConfig,
      JSON.stringify({
        guildId: forum.guild,
        channelId: config.channelId,
        boardForumId: forum.forum,
        stateDir,
        allowedUserIds: config.allowedUserIds,
        approverUserIds: config.approverUserIds
      }),
      { mode: 0o600 }
    );
  const registry = (p: string) => new Store(registryPath(p), 'private-handoff-rehearsal');
  await configure(state);
  const sourceStore = registry(state),
    sourceBoard = new BoardService(sourceStore, forum.forum, () => {});
  let rejected;
  try {
    sourceBoard.listen(state);
    await cli('drain');
    const stage = await cli('stage-current', join(run, 'stages'));
    const report = await runCli(2, 'cutover-check', stage.directory);
    assert.deepEqual(report.blockers, ['unverified-discussion']);
    assert(report.nativeVerified && report.unresolved.length > 0);
    for (const missing of report.unresolved) {
      assert(missing.task === result.task && missing.reason === 'missing settled Discord delivery');
      const entry = sourceStore.db
        .query<{ message: string }, [string]>('SELECT message FROM outbox WHERE key=?')
        .get('board-entry:' + forum.forum + ':' + missing.entry);
      assert.match(entry!.message, /^[a-f0-9-]{36}$/);
    }
    rejected = await runCli(2, 'park-source', stage.directory, String(report.generation));
    assert(!rejected.parked && !sourceBoard.writerHandoff());
  } finally {
    await sourceBoard.close();
    sourceStore.close();
  }

  // A separate unpublished task exercises the affirmative transition without adding any messages to the pilot.
  const clean = join(run, 'clean');
  await configure(clean);
  let cleanStore = registry(clean),
    cleanBoard = new BoardService(cleanStore, forum.forum, () => {});
  let positive;
  try {
    cleanBoard.listen(clean);
    const task = await cli('create', 'Handoff rehearsal');
    await cli('drain');
    const stage = await cli('stage-current', join(run, 'stages'));
    const ready = await cli('cutover-check', stage.directory);
    assert(ready.ready && ready.nativeVerified);
    const parked = await cli('park-source', stage.directory, String(ready.generation));
    assert(parked.parked && parked.handoff.state === 'parked');
    await cleanBoard.close();
    cleanStore.close();
    cleanStore = registry(clean);
    cleanBoard = new BoardService(cleanStore, forum.forum, () => {});
    cleanBoard.listen(clean);
    assert.equal((await cli('operations')).writer, 'parked');
    await assert.rejects(cli('post', task.id, 'Must be fenced'), /parked/);
    const retry = await cli('park-source', stage.directory, String(ready.generation));
    assert.equal(retry.handoff.ticket, parked.handoff.ticket);
    const released = await cli('unpark-source', parked.handoff.ticket);
    await cli('post', task.id, 'Resumed');
    const stale = await runCli(2, 'cutover-check', stage.directory);
    assert(released.generation === 2 && stale.blockers.includes('source-changed'));
    const fresh = await cli('stage-current', join(run, 'stages'));
    const next = await cli('park-source', fresh.directory, String(released.generation));
    const active = await cli('activate-native', fresh.directory, next.handoff.ticket);
    assert.equal(active.state, 'native');
    await assert.rejects(cli('unpark-source', active.ticket), /transferred/);
    const canceled = await cli('cancel', task.id, 'Rehearsal complete', '--request-id', 'native-cancel');
    assert.equal(canceled.state, 'canceled');
    await cleanBoard.close(); cleanStore.close();
    cleanStore = registry(clean); cleanBoard = new BoardService(cleanStore, forum.forum, () => {});
    cleanBoard.listen(clean);
    assert.deepEqual(await cli('cancel', task.id, 'Rehearsal complete', '--request-id', 'native-cancel'), canceled);
    assert.deepEqual(await cli('show', task.id), canceled);
    assert.equal(cleanBoard.tasks.get(task.id).state, 'ready');
    const sealed = await cli('seal-native',active.ticket);
    assert.equal(sealed.state, 'sealed');
    await cleanBoard.close(); cleanStore.close();
    const detached = await cli('recover-task-delta',clean,sealed.stage,sealed.writer,join(run,'recover'));
    await configure(detached.directory);
    cleanStore = registry(detached.directory); cleanBoard = new BoardService(cleanStore, forum.forum, () => {});
    cleanBoard.listen(detached.directory);
    assert.deepEqual(await cli('cancel', task.id, 'Rehearsal complete', '--request-id', 'native-cancel'), canceled);
    const history = await cli('history', task.id);
    assert.equal(history.filter((event: {type:string}) => event.type === 'task.canceled').length, 1);
    positive = {
      task: task.id,
      sourceCursor: ready.sourceCursor,
      nativeHistory: ready.nativeHistory,
      parked: parked.generation,
      released: released.generation,
      stale: stale.blockers,
      managed: {generation: active.generation, stateAfterRestart: canceled.state, archivedState: 'ready',
        sealedHead: sealed.sealedHead, recoveredDirectory: detached.directory, cancellations: 1}
    };
  } finally {
    await cleanBoard.close();
    cleanStore.close();
  }
  const evidence = {
    task: result.task,
    post: receipt.post,
    candidate: receipt.candidate,
    verdict: receipt.verdict,
    reviewer: reviewed.reviewerThread,
    fixtureApproval: reviewed.actor,
    sha256: sha(original.bytes),
    bytes: original.bytes.length,
    reviewedSource: rejected,
    cleanSource: positive,
    isolation: check?.(result.workers, [receipt.post, receipt.candidate, receipt.verdict])
  };
  await writeFile(join(run, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n', { mode: 0o600 });
  console.log(JSON.stringify({ run, ...evidence }));
  process.exit(0);
}

const stage = await cli('stage-tasks', stopped, forum.forum, join(root, 'stages'));
const report = JSON.parse(await readFile(join(stage.directory, 'manifest.json'), 'utf8'));
const target = report.discussion.copies.find(
  (c: any) =>
    c.task === result.task &&
    c.message === receipt.candidate &&
    c.post === receipt.post &&
    c.files[0]?.hash === result.sha256
);
assert(target);
if (!(await present(writer))) await cp(join(stage.directory, 'upstream'), writer, { recursive: true });
const profile = 'publication-pilot',
  actor = 'local:' + process.getuid!() + '+' + profile;
const authority = await openBoardAuthority(writer);
let native: string;
try {
  const id = 'scripted-native-publication',
    old = await authority.request(actor, '/posts/' + id);
  if (old.ok) native = (await old.json()).message.id;
  else {
    assert.equal(old.status, 404);
    const r = await authority.request(actor, '/attachments', {
      method: 'POST',
      headers: { 'x-board-filename': 'reviewed.patch.txt', 'content-type': 'application/octet-stream' },
      body: new Uint8Array(original.bytes)
    });
    assert.equal(r.status, 201);
    const attachment = (await r.json()).attachment.id;
    const posted = await authority.request(actor, '/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id,
        re: target.native,
        noSync: true,
        text:
          'Scripted restart check. The attached patch matches the independently reviewed candidate at ' +
          result.revision +
          '.',
        attachments: [attachment]
      })
    });
    assert(posted.ok, await posted.clone().text());
    native = (await posted.json()).message.id;
  }
} finally {
  await authority.close();
}
if (!(await present(live))) await cp(stopped, live, { recursive: true });
await writeFile(
  join(root, 'discordex.config.json'),
  JSON.stringify({
    stateDir: live,
    guildId: forum.guild,
    channelId: config.channelId,
    boardForumId: forum.forum,
    allowedUserIds: config.allowedUserIds,
    approverUserIds: config.approverUserIds
  }),
  { mode: 0o600 }
);
let requests = 0,
  edits = 0,
  ack: string | undefined,
  final: any,
  matches: string[] = [];
const open = async (drop: boolean, correcting = false) => {
  const store = new Store(registryPath(activeState)),
    board = new BoardService(store, forum.forum, () => {}, config);
  const adapter = new DiscordAdapter(config, store, board);
  adapter.client.rest.setToken(discordToken()!);
  // Without Gateway READY discord.js has no client user to attach its existing reactions to.
  const me = await adapter.client.rest.get(Routes.user('@me'));
  adapter.client.user = Reflect.construct(ClientUser as Function, [adapter.client, me]);
  await adapter.client.guilds.fetch(forum.guild);
  adapter.client.rest.on(RESTEvents.Response, (req) => {
    if (req.method === 'POST') requests++;
    if (req.method === 'PATCH') edits++;
  });
  if (correcting && drop) {
    const patch = adapter.client.rest.patch.bind(adapter.client.rest);
    adapter.client.rest.patch = async (route, options) => {
      assert.equal(route, Routes.channelMessage(receipt.post, final.message));
      const res = (await patch(route, options)) as APIMessage;
      assert.equal(res.id, final.message);
      await writeFile(
        join(root, 'discarded-edit-ack.json'),
        JSON.stringify({ id: res.id, editedAt: res.edited_timestamp }),
        { mode: 0o600, flag: 'wx' }
      );
      throw Error('Scripted loss of accepted PATCH acknowledgement');
    };
  }
  const bridge = new Bridge(
    config,
    new CodexClient('unused-pilot-socket'),
    store,
    {
      createThread: async () => {
        throw Error('Unexpected session discovery');
      },
      checkThread: async () => {
        throw Error('Unexpected session discovery');
      },
      async send(id, d, nonce, revised, retry) {
        assert(!correcting, 'A published correction cannot send a new message');
        assert(
          id === receipt.post &&
            d.boardTask?.publication?.native === native &&
            d.boardTask.replyTo === receipt.candidate
        );
        const sent = await adapter.send(id, d, nonce, revised, retry).catch((e) => {
          console.error(e.stack);
          throw e;
        });
        if (drop) {
          assert.equal(typeof sent, 'string');
          ack = sent as string;
          await writeFile(join(root, 'discarded-ack.json'), JSON.stringify({ message: ack }), {
            mode: 0o600,
            flag: 'wx'
          });
          throw Error('Scripted loss of accepted POST acknowledgement');
        }
        assert(retry, 'Expected a durable ambiguous send');
        return sent;
      },
      async edit(id, message, d) {
        assert(id === receipt.post && d.boardTask?.publication?.native === native);
        if (correcting) assert(message === final.message && d.boardTask.publication?.revision);
        return adapter.edit(id, message, d);
      }
    },
    (msg) => {
      if (!msg.includes('Scripted loss')) console.error(msg);
    }
  );
  board.listen(activeState);
  return {
    store,
    board,
    adapter,
    bridge,
    close: async () => {
      await bridge.stop();
      await board.close();
      await adapter.client.destroy();
      store.close();
    }
  };
};
const publish = () => cli('publish-reply', result.task, stage.directory, writer, native, '--profile', profile);
const status = () => cli('publication-status', report.nativeHistory.sha256, native);
const first = await open(true);
try {
  const queued = await publish(),
    key = 'board-entry:' + forum.forum + ':' + queued.entry;
  assert(first.store.outgoing().every((row) => row.key === key));
  if (await present(join(root, 'discarded-ack.json')))
    ack = JSON.parse(await readFile(join(root, 'discarded-ack.json'), 'utf8')).message;
  if (!queued.message && queued.state === 'pending') {
    const before = first.store.db
      .query<{ firstSendRevision: number | null }, [string]>('SELECT firstSendRevision FROM outbox WHERE key=?')
      .get(key);
    if (before?.firstSendRevision === null) {
      await first.bridge.flush();
      assert(ack);
      assert.equal((await status()).message, null);
    }
  }
} finally {
  await first.close();
}
const cold = await open(false);
try {
  const before = await status(),
    key = 'board-entry:' + forum.forum + ':' + before.entry;
  const count = requests;
  // Simulate the retry timer expiring in this private registry.
  cold.store.db.query('UPDATE outbox SET nextAttempt=0 WHERE key=? AND pending=1').run(key);
  for (let i = 0; i < 16; i++) {
    if ((await status()).state === 'delivered') break;
    await Bun.sleep(500);
    assert(cold.store.outgoing().every((row) => row.key === key));
    await cold.bridge.flush();
  }
  final = await publish();
  assert(final.message && final.state === 'delivered');
  if (ack) assert.equal(ack, final.message);
  assert.equal(requests, count, 'Recovery sent a second Discord POST');
  const row = cold.store.db.query<{ payload: string }, [string]>('SELECT payload FROM outbox WHERE key=?').get(key)!;
  const marker = JSON.parse(row.payload).boardTask.publication.marker;
  let beforeId: string | undefined;
  for (;;) {
    const page = (await cold.adapter.client.rest.get(Routes.channelMessages(receipt.post), {
      query: new URLSearchParams({ limit: '100', ...(beforeId ? { before: beforeId } : {}) })
    })) as APIMessage[];
    for (const m of page)
      if (
        m.author.id === forum.bot &&
        m.message_reference?.message_id === receipt.candidate &&
        m.components?.some(
          (c) =>
            c.type === ComponentType.Container &&
            c.components.some((p) => p.type === ComponentType.TextDisplay && p.content.endsWith(' · ' + marker))
        )
      )
        matches.push(m.id);
    const oldest = page.at(-1)?.id;
    if (page.length < 100 || !oldest || BigInt(oldest) <= BigInt(receipt.candidate)) break;
    assert(!beforeId || BigInt(oldest) < BigInt(beforeId));
    beforeId = oldest;
  }
  assert.deepEqual(matches, [final.message]);
  const files = JSON.parse(cold.store.getMeta('attachments:' + receipt.post + ':' + final.message) ?? '[]');
  assert.equal(files.length, 1);
  assert.equal(files[0].hash, result.sha256);
  const checked = await forum.candidate(receipt.post, final.message, files[0], receipt.bytes);
  assert.equal(sha(checked.bytes), result.sha256);
  const proof = join(root, 'publication-receipts.json');
  if (!(await present(proof))) await cli('publication-receipts', final.origin, '--output', proof);
  const restored = await cli('recover-task-delta', stopped, stage.directory, writer, join(root, 'recovery'), proof);
  assert.equal(restored.confirmedPublications, 1);
  const again = await cli('recover-task-delta', stopped, stage.directory, writer, join(root, 'recovery'), proof);
  assert(again.reused && again.registrySha256 === restored.registrySha256);
  // SQLite may create WAL files even on a read-only connection. Only inspect a disposable copy.
  const scratch = await mkdtemp(join(root, 'readback-')),
    dbPath = registryPath(scratch);
  await copyFile(registryPath(restored.directory), dbPath);
  const registry = new Database(dbPath, { readonly: true });
  try {
    const row = registry
      .query(
        "SELECT message,pending,partial,blocked FROM outbox WHERE json_extract(payload,'$.boardTask.publication.origin')=? AND json_extract(payload,'$.boardTask.publication.native')=?"
      )
      .get(final.origin, native);
    assert.deepEqual(row, { message: final.message, pending: 0, partial: 0, blocked: 0 });
    const file = registry
      .query<
        { bytes: Uint8Array },
        [string, string]
      >('SELECT f.bytes FROM board_native_files f JOIN board_native_file_links l USING(forum,authority,id) WHERE l.authority=? AND l.message=? AND l.live=1')
      .get(final.origin, native);
    assert(file && sha(file.bytes) === result.sha256);
  } finally {
    registry.close();
    await rm(scratch, { recursive: true, force: true });
  }
  const evidence = {
    rolledBackPublications: restored.confirmedPublications,
    task: result.task,
    origin: final.origin,
    native,
    entry: final.entry,
    post: receipt.post,
    message: final.message,
    target: receipt.candidate,
    attachment: checked.attachment,
    sha256: result.sha256,
    bytes: checked.bytes.length,
    reviewer: reviewed.reviewerThread,
    verdict: receipt.verdict,
    fixtureApproval: reviewed.actor,
    postsThisRun: requests,
    editsThisRun: edits,
    matchingMessages: matches.length,
    lostAcknowledgement: ack ?? null,
    isolation: check?.(result.workers, [receipt.post, receipt.candidate, receipt.verdict, final.message])
  };
  await appendFile(
    join(root, 'observations.jsonl'),
    JSON.stringify({ observedAt: new Date().toISOString(), ...evidence }) + '\n',
    { mode: 0o600 }
  );
  await writeFile(join(root, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n', { mode: 0o600 });
  console.log(JSON.stringify(evidence));
} finally {
  await cold.close();
}

if (mode === '--edit') {
  const branch = join(root, 'edit-writer');
  activeState = join(root, 'edit-bridge');
  cliConfig = join(root, 'edit-config.json');
  if (!(await present(branch))) await cp(writer, branch, { recursive: true });
  if (!(await present(activeState))) {
    await mkdir(activeState, { mode: 0o700 });
    for (const suffix of ['', '-wal'])
      if (await present(registryPath(live) + suffix))
        await copyFile(registryPath(live) + suffix, registryPath(activeState) + suffix);
  }
  const configuration = JSON.parse(await readFile(join(root, 'discordex.config.json'), 'utf8'));
  await writeFile(cliConfig, JSON.stringify({ ...configuration, stateDir: activeState }), { mode: 0o600 });
  const corrected =
    'Rollback verified. The attached 170-byte patch matches the reviewed candidate at ' + result.revision + '.';
  const writerAuthority = await openBoardAuthority(branch);
  let revision: number;
  try {
    const get = async () => {
      const r = await writerAuthority.request(actor, '/messages/' + native);
      assert(r.ok);
      const m = (await r.json()).replies.find((m: { id: string }) => m.id === native);
      assert(m && m.attachments.length === 1 && m.replyTo === target.native);
      return m;
    };
    const old = await get();
    if (old.text !== corrected) {
      assert(old.revision === Number(native) && old.text.includes(result.revision));
      const edited = await writerAuthority.request(actor, '/messages/' + native + '/edit', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: corrected, revision: old.revision })
      });
      assert(edited.ok);
    }
    const now = await get();
    assert.equal(now.text, corrected);
    revision = now.revision;
  } finally {
    await writerAuthority.close();
  }
  const amend = () =>
    cli('publish-edit', result.task, stage.directory, branch, native, String(revision), '--profile', profile);
  const from = edits,
    creates = requests,
    lost = join(root, 'discarded-edit-ack.json');
  const firstEdit = await open(true, true);
  try {
    const queued = await amend(),
      key = 'board-entry:' + forum.forum + ':' + queued.entry;
    assert.equal(queued.message, final.message);
    if (queued.state === 'pending' && !(await present(lost))) {
      assert(firstEdit.store.outgoing().every((r) => r.key === key));
      await firstEdit.bridge.flush();
      assert(await present(lost), 'Expected Discord to acknowledge the one PATCH');
      assert.equal((await status()).state, 'pending');
    }
  } finally {
    await firstEdit.close();
  }
  const retries = edits,
    restarted = await open(false, true);
  try {
    const current = await status(),
      key = 'board-entry:' + forum.forum + ':' + current.entry;
    restarted.store.db.query('UPDATE outbox SET nextAttempt=0 WHERE key=? AND pending=1').run(key);
    assert(restarted.store.outgoing().every((r) => r.key === key));
    await restarted.bridge.flush();
    const settled = await amend();
    assert(settled.state === 'delivered' && settled.message === final.message && settled.nativeRevision === revision);
    assert.equal(requests, creates);
    assert.equal(edits, retries, 'Retry issued a second Discord PATCH');
    const observed = await forum.read(receipt.post, settled.message);
    assert.equal(observed.message_reference?.message_id, receipt.candidate);
    const texts =
      observed.components?.flatMap((c) =>
        c.type === ComponentType.Container
          ? c.components.filter((x) => x.type === ComponentType.TextDisplay).map((x) => x.content)
          : []
      ) ?? [];
    assert(texts.some((t) => t.endsWith(corrected)) && texts.some((t) => t.includes('Revision ' + revision + ' · ')));
    const files = JSON.parse(restarted.store.getMeta('attachments:' + receipt.post + ':' + settled.message)!);
    const prior = JSON.parse(await readFile(join(root, 'evidence.json'), 'utf8'));
    assert.equal(files[0].id, prior.attachment);
    const checked = await forum.candidate(receipt.post, settled.message, files[0], receipt.bytes);
    assert.equal(sha(checked.bytes), result.sha256);
    const proof = join(root, 'edited-publications.json');
    if (!(await present(proof))) await cli('publication-receipts', settled.origin, '--output', proof);
    const recover = () =>
      cli('recover-task-delta', stopped, stage.directory, branch, join(root, 'edited-recoveries'), proof);
    const restored = await recover(),
      again = await recover();
    assert(again.reused && again.registrySha256 === restored.registrySha256 && restored.confirmedEdits === 1);
    const temp = await mkdtemp(join(root, 'edit-readback-')),
      path = registryPath(temp);
    await copyFile(registryPath(restored.directory), path);
    const registry = new Database(path, { readonly: true });
    try {
      const row = registry
        .query<
          { payload: string; message: string; pending: number },
          [string, string]
        >("SELECT payload,message,pending FROM outbox WHERE json_extract(payload,'$.boardTask.publication.origin')=? AND json_extract(payload,'$.boardTask.publication.native')=?")
        .get(settled.origin, native);
      assert(
        row && row.message === settled.message && row.pending === 0 && JSON.parse(row.payload).content === corrected
      );
    } finally {
      registry.close();
      await rm(temp, { recursive: true, force: true });
    }
    const evidence = {
      task: result.task,
      origin: settled.origin,
      native,
      revision,
      post: receipt.post,
      message: settled.message,
      target: receipt.candidate,
      attachment: checked.attachment,
      sha256: sha(checked.bytes),
      bytes: checked.bytes.length,
      originalReviewer: reviewed.reviewerThread,
      verdict: receipt.verdict,
      fixtureApproval: reviewed.actor,
      postRequests: requests - creates,
      editRequests: edits - from,
      retryPatches: edits - retries,
      discardedAck: JSON.parse(await readFile(lost, 'utf8')),
      restoredRevisions: restored.confirmedEdits,
      registrySha256: restored.registrySha256,
      isolation: check?.(result.workers, [receipt.post, receipt.candidate, receipt.verdict, settled.message])
    };
    await appendFile(join(root, 'edit-observations.jsonl'), JSON.stringify(evidence) + '\n', { mode: 0o600 });
    console.log(JSON.stringify(evidence));
  } finally {
    await restarted.close();
  }
}
