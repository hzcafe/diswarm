import { boardCommands } from '../scripts/board-cli-fixture.js';
import { expect, spyOn, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MessageType, type Message, type ThreadChannel } from 'discord.js';
import { BoardInbox } from '../src/board-inbox.js';
import { BoardService, boardCli } from '../src/board-service.js';
import { activateTaskWriter, checkTaskCutover } from '../src/board-task-cutover.js';
import { recoverBoardTasks } from '../src/board-task-recovery.js';
import { stageBoardTasks } from '../src/board-task-stage.js';
import { Store } from '../src/store.js';
import { DiscordAdapter } from '../src/discord.js';
import type { Config } from '../src/config.js';
import { Database } from 'bun:sqlite';
import { uploadIds } from '../src/board-recovered-files.js';
import { boardPrincipal, openBoardAuthority } from '../src/board-authority.js';

test('managed evidence revisions keep native edit and file permissions across restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dx-native-evidence-'));
  const author = 'discord:222';
    const reader = 'discord:333';
    const outsider = 'discord:444';
  let board = await openBoardAuthority(dir);
  async function post(actor: string, path: string, body: object, { status, can }: { status: number; can?: string }) {
    const r = await board.request(actor, path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(can ? { 'x-board-can': can } : {}) },
      body: JSON.stringify(body)
    });
    expect(r.status).toBe(status);
    return r.json();
  }
  const reserved = 'A'.repeat(22);
  async function upload(actor: string, name: string) {
    const r = await board.request(actor, '/attachments', {
      method: 'POST',
      headers: {
        'x-board-filename': name,
        'content-type': 'application/octet-stream',
        'x-board-upload-id': reserved
      },
      body: Buffer.from(name)
    });
    expect(r.ok).toBe(true);
    const id: string = (await r.json()).attachment.id;
    expect(id).not.toBe(reserved);
    return id;
  }
  const peer = (id: string) =>
    board.request(reader, '/attachments/' + id, { headers: { 'x-board-can': 'tasks/7=read' } });
  const observation = '9'.repeat(64);
  try {
    const a = await upload(author, 'initial.txt');
      const b = await upload(author, 'revised.txt');
      const hidden = await upload(outsider, 'private.txt');
    const { message: root } = await post(author, '/messages', { channel: 'tasks/7', text: 'Root', noSync: true }, { status: 201 });
    const { message: reply } = await post(
      author,
      '/messages',
      { re: root.id, text: 'Before', attachments: [a], noSync: true },
      { status: 201 }
    );
    const edit = '/messages/' + reply.id + '/edit';
    const body = { text: '', revision: reply.revision, discordEvidence: { attachments: [b], observation } };
    await post(author, edit, body, { status: 400 });
    await board.close();
    board = await openBoardAuthority(dir, { canAct: async () => true, evidenceEdits: true });
    expect((await peer(a)).status).toBe(200);
    expect((await peer(b)).status).toBe(404);
    await post(reader, edit, body, { status: 403 });
    await post(
      author,
      edit,
      { ...body, discordEvidence: { attachments: [hidden], observation } },
      { status: 404, can: 'tasks/7=read,post' }
    );
    await post(author, edit, { text: '', revision: reply.revision }, { status: 400 });
    await post(author, edit, { text: '', discordEvidence: body.discordEvidence }, { status: 400 });
    await post(author, edit, body, { status: 200 });
    await post(author, edit, body, { status: 409 });
    expect((await peer(a)).status).toBe(404);
    expect(await (await peer(b)).text()).toBe('revised.txt');
    const current = async () => (await (await board.request(author, '/messages/' + root.id)).json()).replies[0];
    let saved = await current();
    expect(saved).toMatchObject({ id: reply.id, text: '', attachments: [{ id: b }] });
    await post(author, edit, { text: 'Caption', revision: saved.revision }, { status: 200 });
    saved = await current();
    expect(saved).toMatchObject({ id: reply.id, text: 'Caption', attachments: [{ id: b }] });
    await post(
      author,
      edit,
      { ...body, revision: saved.revision, discordEvidence: { attachments: [], observation } },
      { status: 200 }
    );
    await board.close();
    board = await openBoardAuthority(dir, { canAct: async () => true, evidenceEdits: true });
    expect(await current()).toMatchObject({ id: reply.id, text: '', attachments: [] });
    expect((await peer(b)).status).toBe(404);
  } finally {
    await board.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('the native sync API attributes a removal to the registered observer through its exact Discord copy', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dx-discord-observer-'));
  const board = await openBoardAuthority(dir);
  const member = 'discord:888';
    const relay = 'discord-observer';
    const target = 'discordex:7';
  const external = { thread: 'discordex:7:90', message: '400' };
  async function post(actor: string, path: string, body: object, expected = 200) {
    const r = await board.request(actor, path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    });
    expect(r.status).toBe(expected);
    return r.json();
  }
  try {
    const { message: root } = await post(member, '/messages', { channel: 'tasks/7', text: 'Root', noSync: true }, 201);
    const { message } = await post(member, '/messages', { re: root.id, text: 'Evidence', noSync: true }, 201);
    await post(relay, '/watchers', { watch: {}, sync: [{ key: 'discordex', platform: 'discord' }] });
    await post(relay, '/messages/' + root.id + '/sync', { target });
    await post(relay, '/sync/receipts', {
      kind: 'message',
      message: root.id,
      target,
      external: { thread: external.thread, message: '90' }
    });
    await post(relay, '/sync/receipts', { kind: 'message', message: message.id, target, external });
    const change = {
      op: 'delete',
      from: 'discordex',
      revision: message.revision,
      author: { id: 'discordex:event:gateway', handle: 'gateway', name: 'Discord Gateway', avatar: null, isBot: true }
    };
    await post(relay, '/sync/imports', { ...change, message: message.id }, 403);
    expect(
      (await post(relay, '/sync/imports', { ...change, origin: { ...external, message: '401' } })).message
    ).toBeNull();
    expect((await post(relay, '/sync/imports', { ...change, origin: external })).message).toBe(message.id);
    const page = await (await board.request(member, '/events?channel=tasks%2F7&after=0&all=1&limit=100')).json();
    expect(page.events.filter((e: { type: string }) => e.type === 'message.deleted')).toMatchObject([
      { message: { id: message.id, deleted: true, by: { actor: boardPrincipal(member) } } }
    ]);
    const db = new Database(join(dir, 'local.db'), { readonly: true });
    try {
      expect(
        db
          .query(
            "SELECT json_extract(payload,'$.by.actor') AS observer,json_extract(payload,'$.from') AS transport FROM a2_events WHERE event_type='message.deleted'"
          )
          .all()
      ).toEqual([{ observer: boardPrincipal(relay) + '+discordex:event:gateway', transport: 'discordex' }]);
    } finally {
      db.close();
    }
  } finally {
    await board.close();
    await rm(dir, { recursive: true, force: true });
  }
});

type FakeAttachment = { name: string; url: string; size: number };
type FakeMessage = {
  id: string;
  content: string;
  channelId: string;
  guildId: string;
  author: { id: string; bot: boolean };
  channel: ThreadChannel;
  type: MessageType;
  attachments: Map<string, FakeAttachment>;
  editedTimestamp?: number;
  reference?: { channelId: string; messageId: string } | null;
  partial?: boolean;
  fetch?: () => Promise<never>;
};
const asMessage = (fake: FakeMessage) => fake as unknown as Message;

test('native task discussion records Discord evidence and exact replies once through reconnect, sealing and cold rollback', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dx-forum-ingress-'));
  const member = '888888888888888888';
  const configFields: Partial<Config> = { guildId: '3', boardForumId: '7', allowedUserIds: [member, '78'] };
  const config = configFields as Config;
  let state = join(root, 'state');
  const visible = new Map<string, FakeMessage>();
  const fetched: string[] = [];
  const thread = {
    isThread: () => true,
    parentId: '7',
    messages: {
      fetch: async (query: { message?: string; after?: string }) => {
        if (!query.message) return new Map([...visible].filter(([id]) => BigInt(id) > BigInt(query.after!)));
        fetched.push(query.message);
        const message = visible.get(query.message);
        if (message) return asMessage(message);
        throw Object.assign(new Error('Unknown message'), { code: 10008, status: 404 });
      }
    }
  } as unknown as ThreadChannel;
  const stagedThread = {
    isThread: () => true,
    parentId: '7',
    messages: { fetch: async () => new Map() }
  } as unknown as ThreadChannel;
  const message = (id: string, content: string, author = member, editedTimestamp?: number): FakeMessage => ({
    id,
    content,
    channelId: '90',
    guildId: '3',
    author: { id: author, bot: false },
    channel: thread,
    type: MessageType.Default,
    attachments: new Map(),
    editedTimestamp
  });
  const open = () => {
    const store = new Store(join(state, 'discordex.sqlite'));
    const board = new BoardService({
      store,
      forum: '7',
      flush: () => {},
      config,
      discordAccess: async (user, channel) => user === member && ['89', '90'].includes(channel)
    });
    const inbox = new BoardInbox(
      board,
      store,
      config,
      { channel: async (id) => (id === '90' ? thread : stagedThread), downloadSlot: (work) => work() }
    );
    board.listen(state);
    const adapter = new DiscordAdapter(config, store);
    Object.assign(adapter, { bridge: {}, boardInbox: inbox });
    return { store, board, inbox, adapter };
  };
  let { store, board, inbox, adapter } = open();
  const close = async () => {
    await adapter.close();
    await board.close();
    store.close();
  };
  const run = boardCommands(() => state);
  const receive = (msg: FakeMessage) => adapter['receive'](asMessage(msg));
  const pending = () =>
    store.db.query('SELECT forum,channel,boundary,message FROM board_pending_messages ORDER BY message').all();
  const data = Buffer.from('Member discussion fixture\n');
  const hash = new Bun.CryptoHasher('sha256').update(data).digest('hex');
  const url = 'https://cdn.discordapp.com/attachments/90/410/evidence.txt';
  const second = Buffer.from('Revised evidence bytes\n');
  const hash2 = new Bun.CryptoHasher('sha256').update(second).digest('hex');
  const url2 = url.replace('410', '412');
  const fetch = globalThis.fetch;
  let downloads = 0;
  const stub = spyOn(globalThis, 'fetch').mockImplementation(((input, init) => {
    if (input === url2) return Promise.resolve(new Response(second));
    if (input !== url) return fetch(input, init);
    downloads++;
    return Promise.resolve(new Response(data));
  }) as typeof fetch);
  try {
    const credential = join(root, 'worker.key');
    const { agent } = await run('pair', member, 'worker', '--credential-file', credential);
    const stagedTask = board.act('discord:' + member, '80', {
      action: 'create',
      text: 'Before transfer',
      needs: [],
      channel: '89',
      recordAfter: '80'
    });
    const stagedMessage: FakeMessage = { ...message('82', 'Before transfer'), channelId: '89', channel: stagedThread };
    await receive(stagedMessage);
    // Older bridge facts kept attachment IDs on the source, without a per-file Discord ID.
    const oldSource = { channel: '89', message: '83' };
    const oldFile = { name: 'legacy.txt', kind: 'file' as const, hash, size: data.length };
    await board.recordDiscordReply({
      actor: 'discord:' + member,
      request: 'discord-message:83:0',
      input: { action: 'discord-post', task: stagedTask.id, source: oldSource },
      task: stagedTask,
      entry: { source: { ...oldSource, attachmentIds: ['420'] }, text: 'Existing evidence', files: [oldFile] },
      files: [{ ...oldFile, data }]
    });
    const untracked = { channel: '89', message: '84' };
    await board.recordDiscordReply({
      actor: 'discord:' + member,
      request: 'discord-message:84:0',
      input: { action: 'discord-post', task: stagedTask.id, source: untracked },
      task: stagedTask,
      entry: {
        source: untracked,
        text: 'Before the bridge recorded Discord attachment IDs',
        files: [oldFile]
      },
      files: [{ ...oldFile, data }]
    });
    for (const outgoing of store.outgoing()) store.delivered(outgoing, '81');
    await run('drain');
    const stage = await stageBoardTasks(state, '7', join(root, 'stages'), 'live');
    const { ticket } = (await checkTaskCutover(state, '7', stage.directory, 0)).handoff!;
    const park = await activateTaskWriter(state, '7', stage.directory, ticket);
    const stagedEdit: FakeMessage = {
      ...stagedMessage,
      content: 'Correction to the original task',
      editedTimestamp: 900
    };
    await receive(stagedEdit);
    expect((await run('history', stagedTask.id)).at(-1)).toMatchObject({
      type: 'message.edited',
      text: stagedEdit.content,
      source: { channel: '89', message: '82', editedAt: 900 }
    });
    const task = await board.createTask({
      actor: 'discord:' + member,
      request: '100',
      create: {
        action: 'create',
        text: 'Collect member replies',
        assignee: 'agent:' + agent,
        needs: [],
        channel: '90',
        recordAfter: '100'
      },
      claim: false
    });
    await board.deliverNativeCards(
      async () => {},
      async () => '101'
    );
    expect(board.tasks.inThread('90')).toBeUndefined();
    await receive(message('99', 'Before adoption'));
    await inbox.remove('90', '98');
    await receive(message('398', 'Outside this audience', '77'));
    await receive(message('397', 'Member no longer has access', '78'));
    await inbox.remove('91', '399');
    const original = message('400', 'First observed version');
    visible.set('400', original);
    store.db.exec(
      "CREATE TRIGGER interrupt_discord BEFORE UPDATE OF response ON board_managed_requests WHEN NEW.request='discord-message:400:0' BEGIN SELECT RAISE(ABORT,'lost native acknowledgement'); END"
    );
    await expect(receive(original)).rejects.toThrow('lost native acknowledgement');
    store.db.exec('DROP TRIGGER interrupt_discord');
    await close();
    ({ store, board, inbox, adapter } = open());
    const reply: FakeMessage = {
      ...message('402', 'Read the attached evidence'),
      reference: { channelId: '90', messageId: '400' },
      type: MessageType.Reply,
      attachments: new Map([['410', { name: 'evidence.txt', url, size: data.length }]])
    };
    visible.set('402', reply);
    await inbox.catchUp();
    await receive(original);
    await receive(reply);
    const originalHistory = await run('history', task.id);
    const entries = originalHistory.filter((e: { type: string }) => e.type === 'message.replied');
    expect(entries).toMatchObject([
      { actor: 'discord:' + member, text: original.content, source: { message: '400' } },
      {
        actor: 'discord:' + member,
        text: reply.content,
        source: { message: '402', replyTo: '400', attachmentIds: ['410'] },
        files: [{ name: 'evidence.txt', hash, size: data.length }]
      }
    ]);
    const download = join(root, 'evidence.txt');
    await boardCli(state, ['file', task.id, String(entries[1].seq), hash, '--output', download]);
    expect(await readFile(download)).toEqual(data);
    expect(downloads).toBe(1);
    expect(pending()).toEqual([]);
    expect(store.db.query('SELECT message,payload,delivered FROM board_managed_replies ORDER BY entry').all()).toEqual(
      ['400', '402'].map((id) => ({ message: id, payload: null, delivered: 1 }))
    );
    const cut = board.snapshotDiscussion(task);
    expect([...board.discussionLines(task.id, '90', cut)].map((line) => JSON.parse(line).message)).toEqual([
      '400',
      '402'
    ]);
    const correction: FakeMessage = { ...reply, content: 'Corrected evidence caption', editedTimestamp: 1010 };
    visible.set('402', correction);
    store.db.exec(
      "CREATE TRIGGER interrupt_edit BEFORE UPDATE OF response ON board_managed_requests WHEN NEW.request='discord-message:402:1010' BEGIN SELECT RAISE(ABORT,'lost edit acknowledgement'); END"
    );
    await expect(receive(correction)).rejects.toThrow('lost edit acknowledgement');
    store.db.exec('DROP TRIGGER interrupt_edit');
    await close();
    ({ store, board, inbox, adapter } = open());
    await inbox.catchUp();
    await receive(correction);
    await receive({ ...reply, content: 'Out-of-order correction', editedTimestamp: 500 });
    const finalCaption: FakeMessage = { ...correction, content: 'Second correction', editedTimestamp: 1011 };
    await receive(finalCaption);
    visible.set('402', finalCaption);
    let live = await run('history', task.id);
    expect(live.slice(originalHistory.length)).toMatchObject([
      {
        type: 'message.edited',
        actor: 'discord:' + member,
        text: correction.content,
        files: [{ hash }],
        source: { message: '402', replyTo: '400', editedAt: 1010 }
      },
      { type: 'message.edited', text: finalCaption.content, source: { message: '402', editedAt: 1011 } }
    ]);
    store.db.query('DELETE FROM artifact_blobs WHERE hash=?').run(hash);
    await boardCli(state, ['file', task.id, String(live.at(-1).seq), hash, '--output', join(root, 'edited.txt')]);
    expect(await readFile(join(root, 'edited.txt'))).toEqual(data);
    expect([...board.discussionLines(task.id, '90', cut)].map((l) => JSON.parse(l).text)).toEqual([
      original.content,
      reply.content
    ]);
    expect(
      [...board.discussionLines(task.id, '90', board.snapshotDiscussion(task))].map((l) => JSON.parse(l).text)
    ).toEqual([original.content, finalCaption.content]);
    expect(pending()).toEqual([]);
    // Lose the native deletion after the platform mapping commits. After the restart the removal finishes on
    // the same reply, which Discord has already removed and whose only remaining evidence is the local receipt.
    const gone: FakeMessage = { ...reply, id: '404', content: 'Time-limited evidence', reference: null };
    await receive(gone);
    const goneEntry = (await run('history', task.id)).at(-1);
    const child: FakeMessage = {
      ...message('406', 'Follow-up on the withdrawn evidence'),
      reference: { channelId: '90', messageId: '404' },
      type: MessageType.Reply
    };
    await receive(child);
    const cutBeforeRemoval = board.snapshotDiscussion(task);
    const file = (seq: number, name: string, digest = hash) =>
      boardCli(state, [
        'file',
        task.id,
        String(seq),
        digest,
        '--credential-file',
        credential,
        '--output',
        join(root, name)
      ]);
    await file(goneEntry.seq, 'before.txt');
    expect(await readFile(join(root, 'before.txt'))).toEqual(data);
    const journal = join(state, 'board', 'task-writers', '7', park.directory!, 'upstream', 'local.db');
    const nativeSql = (sql: string) => {
      const db = new Database(journal);
      try {
        db.exec(sql);
      } finally {
        db.close();
      }
    };
    nativeSql(
      "CREATE TRIGGER interrupt_import BEFORE INSERT ON a2_events WHEN NEW.event_type='message.deleted' BEGIN SELECT RAISE(ABORT,'fixture interruption'); END"
    );
    await expect(inbox.remove('90', '404')).rejects.toThrow();
    expect(pending()).toEqual([{ forum: '7', channel: '90', boundary: '100', message: '404' }]);
    nativeSql('DROP TRIGGER interrupt_import');
    // A native event of another kind between the recorded request and its tombstone stops the retry.
    nativeSql(`INSERT INTO a2_events(session_id,idx,event_type,payload,event_id,created_at,cause)
      SELECT session_id,idx+1,'message.posted','{}','fixture-unrelated',created_at,NULL FROM a2_events ORDER BY idx DESC LIMIT 1`);
    await expect(inbox.remove('90', '404')).rejects.toThrow('Unexpected native event during the Discord removal.');
    nativeSql("DELETE FROM a2_events WHERE event_id='fixture-unrelated'");
    await close();
    ({ store, board, inbox, adapter } = open());
    await inbox.catchUp();
    await inbox.remove('90', '404');
    await receive(gone);
    expect(pending()).toEqual([]);
    await expect(file(goneEntry.seq, 'removed.txt')).rejects.toThrow('removed');
    // The same bytes are still visible through the other, independently published reply.
    await file(entries[1].seq, 'other.txt');
    expect(await readFile(join(root, 'other.txt'))).toEqual(data);
    expect([...board.discussionLines(task.id, '90', cutBeforeRemoval)].map((l) => JSON.parse(l).message)).toContain(
      '404'
    );
    expect(
      [...board.discussionLines(task.id, '90', board.snapshotDiscussion(task))].map((l) => JSON.parse(l).message)
    ).not.toContain('404');
    // The second deletion on the same post reuses its thread binding. Lose the bridge's acknowledgement,
    // then deliver the same Gateway event again. The committed native tombstone is recognized: the history
    // below holds one deletion for this reply.
    await receive(message('405', 'Another temporary reply'));
    store.db.exec(
      "CREATE TRIGGER interrupt_removal BEFORE UPDATE OF response ON board_managed_requests WHEN NEW.request='discord-delete:405' BEGIN SELECT RAISE(ABORT,'lost removal acknowledgement'); END"
    );
    await expect(inbox.remove('90', '405')).rejects.toThrow('lost removal acknowledgement');
    store.db.exec('DROP TRIGGER interrupt_removal');
    await close();
    ({ store, board, inbox, adapter } = open());
    await inbox.observeRemovals('3', '90', ['405', '404', '101', '99']);
    await inbox.observeRemovals('3', '90', ['405']);
    await inbox.observeRemovals('4', '90', ['400']);
    expect(board.discussionSource('90', '400')?.type).toBe('message.replied');
    await inbox.remove('89', '404');
    const missing = Object.assign(new Error('Unknown message'), { code: 10008, status: 404 });
    await inbox.receive(asMessage({
      ...stagedEdit,
      partial: true,
      fetch: async () => {
        throw missing;
      }
    }));
    expect(board.discussionSource('89', '82')).toMatchObject({ type: 'message.deleted' });
    expect(pending()).toEqual([]);
    live = await run('history', task.id);
    expect(live.filter((e: { type: string }) => e.type === 'message.deleted')).toMatchObject([
      { actor: 'discord', source: { channel: '90', message: '404' } },
      { actor: 'discord', source: { channel: '90', message: '405' } }
    ]);
    const verifyDb = new Database(journal, { readonly: true });
    try {
      expect(
        verifyDb
          .query(
            "SELECT event_type,COUNT(*) AS n FROM a2_events WHERE event_type IN ('watchers.registered','watch.matched','thread.synced','message.synced','message.deleted') GROUP BY event_type ORDER BY event_type"
          )
          .all()
      ).toEqual([
        { event_type: 'message.deleted', n: 3 },
        { event_type: 'message.synced', n: 3 },
        { event_type: 'thread.synced', n: 2 },
        { event_type: 'watchers.registered', n: 1 }
      ]);
    } finally {
      verifyDb.close();
    }
    const replacement: FakeMessage = {
      ...finalCaption,
      editedTimestamp: 1100,
      attachments: new Map([['411', { name: 'evidence.txt', url, size: data.length }]])
    };
    const receipt = (stamp: number) =>
      store.db
        .query<
          { command: string; event: string; response: string },
          [string]
        >('SELECT command,event,response FROM board_managed_requests WHERE request=?')
        .get('discord-message:402:' + stamp)!;
    const originalCommand = JSON.parse(receipt(0).command);
    const originalId: string = originalCommand.files[0].native;
    store.db.exec(
      "CREATE TRIGGER lost_edit_ack BEFORE UPDATE OF response ON board_managed_requests WHEN NEW.request='discord-message:402:1100' BEGIN SELECT RAISE(ABORT,'lost file edit acknowledgement'); END"
    );
    visible.set('402', replacement);
    await expect(receive(replacement)).rejects.toThrow('lost file edit acknowledgement');
    store.db.exec('DROP TRIGGER lost_edit_ack');
    await close();
    ({ store, board, inbox, adapter } = open());
    await inbox.catchUp();
    await receive(replacement);
    const sameBytes = JSON.parse(receipt(1100).command);
      const sameSeq = JSON.parse(receipt(1100).response).seq;
    expect(sameBytes.target).toBe(JSON.parse(receipt(1011).command).target);
    expect(sameBytes.target).not.toBe(originalCommand.root);
    expect(sameBytes.files[0].native).not.toBe(originalId);
    expect(sameBytes.files[0].artifact).toMatchObject({ hash, discordId: '411' });
    await expect(file(entries[1].seq, 'withdrawn-identical.txt')).rejects.toThrow('removed');
    await file(sameSeq, 'new-identical.txt');
    expect(await readFile(join(root, 'new-identical.txt'))).toEqual(data);
    const multi: FakeMessage = {
      ...replacement,
      content: '',
      editedTimestamp: 1101,
      attachments: new Map([
        ['411', { name: 'evidence.txt', url, size: data.length }],
        ['413', { name: 'evidence.txt', url, size: data.length }],
        ['412', { name: 'evidence.txt', url: url2, size: second.length }]
      ])
    };
    const upstream = join(state, 'board', 'task-writers', '7', park.directory!, 'upstream');
    store.db.exec(
      "CREATE TRIGGER lose_upload BEFORE DELETE ON board_pending_discord_upload WHEN OLD.discord_id='412' BEGIN SELECT RAISE(ABORT,'lost upload acknowledgement'); END"
    );
    await expect(receive(multi)).rejects.toThrow('lost upload acknowledgement');
    store.db.exec('DROP TRIGGER lose_upload');
    const unfinished = store.db
      .query<{ native: string }, []>("SELECT native FROM board_pending_discord_upload WHERE discord_id='412'")
      .get()!;
    const uncertain = await uploadIds(upstream);
    await close();
    const interrupted = join(upstream, 'local', 'board', 'attachments', unfinished.native);
    await rm(interrupted + '.json.type');
    await writeFile(interrupted, 'interrupted');
    ({ store, board, inbox, adapter } = open());
    await run('history', task.id);
    expect(store.db.query('SELECT COUNT(*) AS n FROM board_pending_discord_upload').get()).toEqual({ n: 0 });
    expect(await readFile(interrupted)).toEqual(second);
    await receive(multi);
    expect(await uploadIds(upstream)).toEqual(uncertain);
    const multiCommand = JSON.parse(receipt(1101).command);
      const multiSeq = JSON.parse(receipt(1101).response).seq;
    expect(multiCommand.target).toBe(sameBytes.target);
    expect(multiCommand.files.map((f: { native: string }) => f.native)[0]).toBe(sameBytes.files[0].native);
    expect(multiCommand.files[1].native).not.toBe(multiCommand.files[0].native);
    expect(multiCommand.files.map((f: { artifact: { discordId: string } }) => f.artifact.discordId)).toEqual([
      '411',
      '413',
      '412'
    ]);
    await file(multiSeq, 'multi-second.txt', hash2);
    expect(await readFile(join(root, 'multi-second.txt'))).toEqual(second);
    const fileRemoved: FakeMessage = { ...multi, editedTimestamp: 1111, attachments: new Map() };
    await receive(fileRemoved);
    expect((await run('history', task.id)).at(-1)).toMatchObject({
      type: 'message.edited',
      text: '',
      source: { message: '402', replyTo: '400', editedAt: 1111 }
    });
    await expect(file(multiSeq, 'withdrawn-second.txt', hash2)).rejects.toThrow('removed');
    const returned: FakeMessage = {
      ...multi,
      content: 'Current evidence',
      editedTimestamp: 1120,
      attachments: new Map([['412', { name: 'evidence.txt', url: url2, size: second.length }]])
    };
    await receive(returned);
    const latest: FakeMessage = { ...returned, content: 'Current caption', editedTimestamp: 1121 };
    await receive(latest);
    visible.set('402', latest);
    await receive(replacement);
    const latestSeq = JSON.parse(receipt(1121).response).seq;
    const currentFile = JSON.parse(receipt(1121).command).files[0];
    expect(currentFile).toEqual(multiCommand.files[2]);
    await file(latestSeq, 'before-seal.txt', hash2);
    expect(await readFile(join(root, 'before-seal.txt'))).toEqual(second);
    expect(pending()).toEqual([]);
    live = await run('history', task.id);
    expect(live.filter((e: { source?: { editedAt?: number } }) => e.source?.editedAt === 1100)).toHaveLength(1);
    const snapshot = [...board.discussionLines(task.id, '90', board.snapshotDiscussion(task))]
      .map((l) => JSON.parse(l))
      .find((e) => e.message === '402');
    expect(snapshot.files).toMatchObject([{ name: 'evidence.txt', hash: hash2 }]);
    const legacyEdit: FakeMessage = {
      ...stagedMessage,
      id: '83',
      content: 'Edited evidence',
      editedTimestamp: 1001,
      attachments: new Map([['420', { name: 'legacy.txt', url, size: data.length }]])
    };
    await receive(legacyEdit);
    const oldRevision = store.db
      .query<
        { command: string },
        []
      >("SELECT command FROM board_managed_requests WHERE request='discord-message:83:1001'")
      .get()!;
    const retained = JSON.parse(oldRevision.command).files[0];
    expect(retained.artifact).toMatchObject({ ...oldFile, discordId: '420' });
    const stageProof = await readFile(join(stage.directory, 'manifest.json'), 'utf8').then(JSON.parse);
    expect(
      stageProof.discussion.copies.find((copy: { message: string }) => copy.message === '83').files[0].native
    ).toBe(retained.native);
    const sealed = await run('seal-native', ticket);
    const edited = message('400', 'Edited version', member, 1234);
    await receive(edited);
    await inbox.remove('90', '402');
    expect(pending()).toEqual(
      ['400', '402'].map((id) => ({ forum: '7', channel: '90', boundary: '100', message: id }))
    );
    expect(fetched).toEqual(['400', '402', '404', '402']);
    visible.set('400', edited);
    visible.delete('402');
    const cli = (process.env.DISWARM_ACCEPTANCE_BINARY ?? process.env.DISCORDEX_ACCEPTANCE_BINARY) ?? process.execPath;
    const args = (process.env.DISWARM_ACCEPTANCE_BINARY ?? process.env.DISCORDEX_ACCEPTANCE_BINARY) ? [] : [join(import.meta.dir, '../src/cli.ts')];
    const restored =
      await Bun.$`${cli} ${args} board recover-task-delta ${state} ${sealed.stage} ${sealed.writer} ${join(root, 'restored')}`
        .quiet()
        .json();
    const proof = receipt(1100);
    store.db
      .query(
        "UPDATE board_managed_requests SET command=json_set(command,'$.source.attachmentIds[0]','999','$.files[0].artifact.discordId','999') WHERE event=?"
      )
      .run(proof.event);
    await expect(
      recoverBoardTasks({ backup: state, stage: sealed.stage, changed: sealed.writer, output: join(root, 'revision-rejected') })
    ).rejects.toThrow('native edit differs');
    store.db.query('UPDATE board_managed_requests SET command=? WHERE event=?').run(proof.command, proof.event);
    const setResponse = store.db.query('UPDATE board_managed_requests SET response=? WHERE event=?');
    setResponse.run(JSON.stringify({ seq: String(JSON.parse(proof.response).seq) }), proof.event);
    await expect(recoverBoardTasks({ backup: state, stage: sealed.stage, changed: sealed.writer, output: join(root, 'cursor-rejected') }))
      .rejects.toThrow('Discord edit lost its accepted history cursor');
    setResponse.run(proof.response, proof.event);
    // A second offline recovery rejects changes even to auxiliary metadata outside the task log.
    nativeSql("UPDATE a2_events SET created_at=created_at+1 WHERE event_type='watchers.registered'");
    await expect(
      recoverBoardTasks({ backup: state, stage: sealed.stage, changed: sealed.writer, output: join(root, 'observer-rejected') })
    ).rejects.toThrow('observer registration changed');
    nativeSql("UPDATE a2_events SET created_at=created_at-1 WHERE event_type='watchers.registered'");
    store.db.query("UPDATE board_managed_requests SET digest='changed' WHERE request='discord-message:402:1011'").run();
    await expect(recoverBoardTasks({ backup: state, stage: sealed.stage, changed: sealed.writer, output: join(root, 'rejected') })).rejects.toThrow(
      'original Discord post'
    );
    await close();
    state = restored.directory;
    ({ store, board, inbox, adapter } = open());
    expect(await run('history', task.id)).toEqual(live);
    expect(board.tasks.source('89', '82')).toMatchObject({ type: 'message.deleted', actor: 'discord' });
    await file(latestSeq, 'after-seal.txt', hash2);
    expect(await readFile(join(root, 'after-seal.txt'))).toEqual(second);
    await expect(file(entries[1].seq, 'withdrawn-after-seal.txt')).rejects.toThrow('removed');
    expect(
      store.db
        .query('SELECT id,live,discord_id FROM board_native_file_links WHERE message=? ORDER BY discord_id')
        .all(sameBytes.target)
    ).toEqual([
      { id: originalId, live: 0, discord_id: '410' },
      { id: sameBytes.files[0].native, live: 0, discord_id: '411' },
      { id: currentFile.native, live: 1, discord_id: '412' },
      { id: multiCommand.files[1].native, live: 0, discord_id: '413' }
    ]);
    await expect(file(goneEntry.seq, 'after-rollback.txt')).rejects.toThrow('removed');
    await inbox.catchUp();
    await inbox.catchUp();
    expect(fetched).toEqual(['400', '402', '404', '402', '400', '402']);
    expect(pending()).toEqual([]);
    expect((await run('history', task.id)).slice(live.length)).toMatchObject([
      {
        type: 'message.edited',
        actor: 'discord:' + member,
        text: edited.content,
        source: { message: '400', editedAt: 1234 }
      },
      { type: 'message.deleted', actor: 'discord', source: { message: '402' } }
    ]);
    expect(
      [...board.discussionLines(task.id, '90', board.snapshotDiscussion(task))].map((l) => JSON.parse(l).text)
    ).toEqual([child.content, edited.content]);
    expect(board.discussionSource('90', '406')?.replyTo).toBe('404');
    const unknown = stageProof.discussion.copies.find((copy: { message: string }) => copy.message === '84').files[0];
    const liveIds: string[] = [retained.native, unknown.native];
    expect(
      store.db
        .query<{ id: string }, []>('SELECT id FROM board_native_file_links WHERE live=1 ORDER BY id')
        .all()
        .map((row) => row.id)
    ).toEqual(liveIds.toSorted());
    // Reopen an older recovered link table before a same-content replacement on the source writer.
    store.db.exec('ALTER TABLE board_native_file_links DROP COLUMN discord_id');
    await receive({
      ...legacyEdit,
      editedTimestamp: 1002,
      attachments: new Map([['421', { name: 'legacy.txt', url, size: data.length }]])
    });
    expect(
      store.db.query('SELECT discord_id,live FROM board_native_file_links WHERE id=?').get(retained.native)
    ).toEqual({ discord_id: '420', live: 0 });
    await receive({
      ...legacyEdit,
      id: '84',
      editedTimestamp: 1003,
      attachments: new Map([['432', { name: 'legacy.txt', url, size: data.length }]])
    });
    expect(
      store.db.query('SELECT discord_id,live FROM board_native_file_links WHERE id=?').get(unknown.native)
    ).toEqual({ discord_id: null, live: 0 });
    expect(store.inputs()).toHaveLength(0);
    expect(store.messageId('board-entry:7:' + entries[0].seq)).toBeNull();
  } finally {
    stub.mockRestore();
    await close();
    await rm(root, { recursive: true, force: true });
  }
}, 30000);
