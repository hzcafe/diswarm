import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { Database } from 'bun:sqlite';
import { openBoardAuthority, boardPrincipal } from '../src/board-authority.js';
import { snapshotLiveRegistry } from '../src/board-backup.js';
import { recoverBoardTasks } from '../src/board-task-recovery.js';
import { fixture, alice, bob, config, forum } from './board-navigation-fixture.js';
import type { Interaction } from 'discord.js';
import { DiscordAdapter } from '../src/discord.js';
import { prepareDiscordPayload } from '../src/components.js';
import type { Delivery, UploadedFile, UploadFile } from '../src/types.js';
import { stageBoardTasks, taskLog, type StageReport } from '../src/board-task-stage.js';
import { activateTaskWriter, checkTaskCutover } from '../src/board-task-cutover.js';
import { BoardService, boardCli } from '../src/board-service.js';
import { Store } from '../src/store.js';
import { storedManagedFiles } from '../src/board-recovered-files.js';
import { revisionObservation, type AuthorCorrection } from '../src/board-reply-revision.js';

test('replaying attachment metadata preserves the signed author correction', () => {
  const artifact = { size: 3, hash: 'abc', kind: 'file' as const, name: 'draft.txt' };
  const file = { type: 'text/plain', native: '15', artifact, archivedField: true };
  const actor = 'discord:' + alice;
  const command: AuthorCorrection = {
    action: 'correct-reply', id: 'task-1', root: '12', target: '14', revision: 14, previous: 3,
    selection: { task: 'task-1', channel: '90', boundary: '1', entry: 3 },
    text: 'updated', message: '501', files: [file]
  };
  const files = storedManagedFiles.parse(JSON.parse(JSON.stringify(command.files)));
  expect(revisionObservation(actor, { ...command, files })).toBe(revisionObservation(actor, command));
  expect(storedManagedFiles.safeParse([{ ...file, artifact: { ...artifact, size: '3' } }]).success).toBe(false);
});

type Fixture = ReturnType<typeof fixture>;
type PressReply = {
  content: string;
  custom_id?: string;
  components: Array<{ components: Array<{ value?: string; data: { custom_id: string; label?: string } }> }>;
};
type Components = ReturnType<typeof prepareDiscordPayload>['payload']['components'];
type EditPayload = { files: unknown[]; components: Components; attachments: Array<{ id: string; filename: string }> };
type FakeChannel = { parent?: unknown; messages: unknown };
const control = (v: PressReply, i = 0) => v.components[0]!.components[i]!.data.custom_id;
type InteractionHost = Pick<Fixture, 'store' | 'board'>;
const inspect = (f: InteractionHost, entry: number, member = alice) => press(f, undefined, { entry, member });
async function press(
  f: InteractionHost,
  customId?: string,
  options: { member?: string; channel?: string; text?: string; entry?: number } = {}
) {
  let response: PressReply | undefined;
  const modal = options.text !== undefined;
  const input = {
    deferred: false,
    id: crypto.randomUUID(),
    guildId: '6',
    commandName: 'diswarm',
    user: { id: options.member ?? alice },
    channelId: options.channel ?? '90',
    channel: { isThread: () => true, parentId: forum },
    customId,
    isButton: () => !!customId && !modal,
    isModalSubmit: () => modal,
    isChatInputCommand: () => !customId,
    options: { getSubcommandGroup: () => 'task', getSubcommand: () => 'history', getInteger: () => options.entry },
    deferReply: async () => {
      input.deferred = true;
    },
    isStringSelectMenu: () => false,
    isFromMessage: () => true,
    fields: { getTextInputValue: () => options.text },
    deferUpdate: async () => {
      input.deferred = true;
    },
    reply: async (v: PressReply) => {
      response = v;
    },
    editReply: async (v: PressReply) => {
      response = v;
    },
    showModal: async (v: { toJSON(): PressReply }) => {
      response = v.toJSON();
    }
  };
  await new DiscordAdapter(config, f.store, f.board)['interact'](input as unknown as Interaction);
  return response!;
}

test('author corrects and withdraws the same bot reply, with stale draft, lost acknowledgement and scoped file access', async () => {
  const f = fixture();
    const scratch = await mkdtemp(join(tmpdir(), 'dx-correction-'));
  try {
    const task = f.root('Media work', '90');
      const neighbor = f.root('Elsewhere', '91');
    const before = await f.run('reply-tip', task.id);
    const data = Buffer.from('unique attachment');
      const hash = Bun.SHA256.hash(data, 'hex');
    const file: UploadFile = { name: 'poster.txt', hash, kind: 'file', size: data.length, data };
    const { data: _, ...artifact } = file;
    const entry = f.board.post({
      actor: 'discord:' + alice,
      request: 'original',
      input: { text: 'initial' },
      id: task.id,
      entry: { text: 'initial caption', after: before.entry, files: [artifact] },
      files: [file]
    }).seq;
    const key = 'board-entry:' + forum + ':' + entry;
      const message = '400';
    const first = f.store.outgoing().find((r) => r.key === key)!;
    const initial: Delivery = JSON.parse(first.payload);
    f.board.tasks.label({ actor: 'discord:' + alice, request: 'mark' }, task.id, { entry, changes: { annotation: 'withdrawn label value' }, expected: {} });
    f.board.tasks.react({ actor: 'discord:' + bob, request: 'react' }, task.id, { entry, emoji: 'heart', on: true });
    const child = f.post(
      task.id,
      { text: 'child keeps its parent', source: { channel: '90', message: '402', replyTo: message } },
      'discord:' + bob
    );
    for (const row of f.store.outgoing())
      {f.store.delivered(row, row.key === key ? message : String(500 + row.revision));}
    const originalReceipt = [{ name: file.name, hash, id: '401' }];
    f.store.setMeta('attachments:90:' + message, JSON.stringify(originalReceipt));
    const show = async () => press(f, control(await inspect(f, entry)));
    expect((await inspect(f, entry, bob)).components).toEqual([]);
    const native = f.post(task.id, { text: 'from Discord', source: { channel: '90', message: '650' } });
    expect((await inspect(f, native)).components).toEqual([]);
    const panel = await show();
      const second = await show();
    expect(panel.content).toContain('initial caption');
    expect((await press(f, control(panel), { member: bob })).custom_id).toBeUndefined();
    expect((await press(f, control(panel), { channel: '91' })).custom_id).toBeUndefined();
    const edit = await press(f, control(panel));
      const stale = await press(f, control(second));
    expect(edit.components[0]!.components[0]!.value).toBe('initial caption');
    const changed = await press(f, edit.custom_id, { text: 'updated caption' });
    expect(changed.content).toMatch(/Correction recorded at entry/);
    expect((await press(f, edit.custom_id, { text: 'updated caption' })).content).toBe(changed.content);
    const correction = Number(changed.content.match(/(\d+)\./)![1]);
    const conflict = await press(f, stale.custom_id, { text: 'my\nother draft' });
    expect(conflict.content).toContain('updated caption');
    expect(conflict.content).toContain('reply changed');
    await f.restart();
    const reopened = await press(f, control(conflict));
    expect(reopened.components[0]!.components[0]!.value).toBe('my\nother draft');
    expect((await f.board.readEvidence(task.id, correction, hash, true)).toString()).toBe(data.toString());

    let components = prepareDiscordPayload(initial, [file]).payload.components;
    let attachments = [{ id: '401', name: file.name }];
    let writes = 0;
    const current = () => ({
      id: message,
      channelId: '90',
      author: { id: '900' },
      components,
      attachments: new Map(attachments.map((a) => [a.id, a]))
    });
    const adapter = new DiscordAdapter(config, f.store, f.board);
    Object.defineProperty(adapter.client, 'user', { value: { id: '900' } });
    const deliveryChannel = async (): Promise<FakeChannel> => ({
      messages: {
        fetch: async () => current(),
        edit: async (id: string, payload: EditPayload) => {
          expect(id).toBe(message);
          expect(payload.files).toHaveLength(0);
          components = payload.components;
          attachments = payload.attachments.map((a) => ({ id: a.id, name: a.filename }));
          writes++;
          return current();
        }
      }
    });
    adapter['deliveryChannel'] = deliveryChannel as unknown as DiscordAdapter['deliveryChannel'];
    async function deliver() {
      const row = f.store.outgoing().find((r) => r.key === key)!;
      expect(row.message).toBe(message);
      const delivery = JSON.parse(row.payload);
      const previous = writes;
      const receipt = await adapter.edit('90', message, delivery);
      expect(receipt.retryAttachments).toBeFalsy();
      // Simulate Discord accepting the edit, followed by loss of the bridge acknowledgement.
      await adapter.edit('90', message, delivery);
      expect(writes).toBe(previous + 1);
      f.store.delivered(row, message);
    }
    const pending = await press(f, reopened.custom_id, { text: 'keep my unsent edit' });
    expect(pending.content).toContain('Wait for Discord');
    expect((await press(f, control(pending))).components[0]!.components[0]!.value).toBe('keep my unsent edit');
    let linked = task;
    const destination = { parent: { type: 15, guildId: config.guildId } };
    await expect(
      DiscordAdapter.prototype['deliveryChannel'].call(
        ({
          config,
          channel: async () => destination,
          board: {
            inThread: () => linked,
            postAccess: async () => {
              linked = neighbor;
              return true;
            }
          }
        }) as unknown as DiscordAdapter,
        '90',
        JSON.parse(f.store.outgoing().find((r) => r.key === key)!.payload)
      )
    ).rejects.toThrow('original task post');
    const genuine = components;
    components = prepareDiscordPayload({ ...initial, content: 'changed outside the board' }, [file]).payload.components;
    await expect(deliver()).rejects.toThrow('changed independently');
    components = genuine;
    await deliver();
    expect(attachments).toEqual([{ id: '401', name: file.name }]);
    expect(JSON.stringify(components)).toContain('updated caption');
    const oldRemove = await press(f, control(second, 1));
    expect(oldRemove.content).toContain('reply changed');
    expect(oldRemove.components[0]!.components[1]!.data.label).toBe('Withdraw');
    const ask = await press(f, control(await show(), 1));
    expect(ask.content).toContain('Child replies will stay');
    const confirm = control(ask);
    f.access(async () => false);
    expect((await press(f, confirm)).content).toContain('unavailable');
    f.access(async () => true);
    const withdrawn = await press(f, confirm);
    expect(withdrawn.content).toContain('Withdrawal recorded');
    expect((await press(f, confirm)).content).toBe(withdrawn.content);
    expect((await press(f, reopened.custom_id, { text: 'my\nother draft' })).content).toContain('withdrawn');
    expect((await inspect(f, entry, bob)).content).not.toContain('initial caption');
    expect((await inspect(f, correction, bob)).content).not.toContain('updated caption');
    expect((await inspect(f, entry, bob)).content).toContain('withdrawn');
    for (const seq of [entry, correction])
      {await expect(f.board.readEvidence(task.id, seq, hash, true)).rejects.toThrow(/removed|No such/);}
    expect((await f.board.readEvidence(task.id, entry, hash, false)).toString()).toBe(data.toString());
    const visible = f.board.tasks.events(child - 1, task.id, { currentDiscussion: true })[0];
    expect(visible).toMatchObject({ seq: child, source: { replyTo: message }, text: 'child keeps its parent' });
    expect((await f.run('reply-tip', neighbor.id)).text).toBe('Elsewhere');
    expect((await f.mobile('caption')).content).not.toContain('updated caption');
    await deliver();
    expect(attachments).toEqual([]);
    expect(JSON.stringify(components)).toContain('withdrawn');
    expect(JSON.parse(f.store.getMeta('attachments:90:' + message)!)).toEqual([]);
    await f.restart();
    expect((await inspect(f, entry)).components).toEqual([]);
    expect(
      (await f.run('history', task.id)).some((e: { revises?: number; type: string }) => e.revises === entry && e.type === 'message.deleted')
    ).toBe(true);
    await f.run('drain');
    for (const row of f.store.outgoing()) f.store.delivered(row, '801');
    const stage = await stageBoardTasks(f.dir, forum, join(scratch, 'stage'), 'live');
    const manifest: StageReport = await Bun.file(join(stage.directory, 'manifest.json')).json();
    const tombstone = manifest.discussion!.copies.find((c) => c.entry === entry)!;
    expect(tombstone).toMatchObject({
      withdrawn: true,
      actor: 'discord:' + alice,
      message,
      files: [],
      labels: {},
      reactions: {}
    });
    const childCopy = manifest.discussion!.copies.find((c) => c.entry === child)!;
    expect(childCopy.replyTo).toBe(message);
    const fork = join(scratch, 'read-stage');
    await cp(join(stage.directory, 'upstream'), fork, { recursive: true });
    const api = await openBoardAuthority(fork);
    const root = manifest.mappings.find((m) => m.source === task.id)!.upstream;
    try {
      const { replies } = await (await api.request('discord:' + bob, '/messages/' + root)).json();
      expect(replies.find((m: { id: string }) => m.id === tombstone.native)).toMatchObject({
        deleted: true,
        text: '',
        attachments: [],
        labels: {},
        by: { actor: boardPrincipal('discord:' + alice) }
      });
      expect(replies.find((m: { id: string }) => m.id === childCopy.native)).toMatchObject({
        replyTo: tombstone.native,
        text: 'child keeps its parent'
      });
    } finally {
      await api.close();
    }
    const journal = new Database(join(fork, 'local.db'), { readonly: true });
    try {
      const rows = journal
        .query<{ payload: string }, [string]>('SELECT payload FROM a2_events WHERE session_id=? ORDER BY idx')
        .all(taskLog);
      const nativeLog = rows.map((r) => r.payload).join('\n');
      for (const secret of [
        'initial caption',
        'updated caption',
        file.name,
        file.hash,
        'unique attachment',
        'withdrawn label value'
      ])
        {expect(nativeLog).not.toContain(secret);}
    } finally {
      journal.close();
    }
    expect((await stageBoardTasks(f.dir, forum, join(scratch, 'stage'), 'live')).reused).toBe(true);
    await checkPublicationAndTampering(f, { scratch, stage: stage.directory, task: task.id, copy: tombstone, fork });
    const ticket = (await checkTaskCutover(f.dir, forum, stage.directory, 0)).handoff!.ticket;
    await activateTaskWriter(f.dir, forum, stage.directory, ticket);
    const replay = async (host: InteractionHost) => {
      expect((await press(host, confirm)).content).toBe(withdrawn.content);
      expect((await press(host, edit.custom_id, { text: 'updated caption' })).content).toBe(changed.content);
      expect(host.store.messageId(key)).toBe(message);
      expect(host.store.outgoing().some((r) => r.key === key)).toBe(false);
      expect(JSON.parse(host.store.getMeta('attachments:90:' + message)!)).toEqual([]);
    };
    await replay(f);
    expect((await press(f, edit.custom_id, { text: 'different intent' })).content).toContain('another action');
    expect((await press(f, stale.custom_id, { text: 'my\nother draft' })).content).toContain('withdrawn');
    expect((await press(f, confirm, { member: bob })).content).not.toBe(withdrawn.content);
    expect((await press(f, confirm, { channel: '91' })).content).not.toBe(withdrawn.content);
    f.access(async () => false);
    expect((await press(f, confirm)).content).toContain('unavailable');
    f.access(async () => true);
    const laterSource = { channel: '90', message: '903', replyTo: message };
    const later = await f.board.recordDiscordReply({
      actor: 'discord:' + bob,
      request: 'discord-message:903:0',
      input: { action: 'discord-post', task: task.id, source: laterSource },
      task,
      entry: { text: 'late reply to withdrawn parent', source: laterSource },
      files: []
    });
    if (later === 'deferred') throw new Error('Expected the managed writer to record the child.');
    const nativeBody = 'Long reply from the managed writer. '.repeat(107);
    const nativeReply = await f.board.postLocal({ actor: 'discord:' + bob, request: 'managed-composer', id: task.id, text: nativeBody, options: {
      after: later.seq
    } });
    const generated = { id: '905', name: 'reply.txt', hash: Bun.SHA256.hash(nativeBody, 'hex') };
    const deliverNative = () =>
      f.board.deliverNativeCards(
        async () => {},
        undefined,
        async (channel, payload) => {
          expect(payload.file).toMatchObject({ name: 'reply.txt', content: nativeBody });
          f.store.setMeta('attachments:' + channel + ':904', JSON.stringify([generated]));
          return { id: '904', complete: true };
        }
      );
    while (await deliverNative()) {}
    await f.restart();
    await replay(f);
    const head = await f.run('seal-native', ticket);
    const stopped = join(scratch, 'stopped-check');
    await cp(head.writer, stopped, { recursive: true });
    const checked = await openBoardAuthority(stopped);
    try {
      const { replies } = await (await checked.request('discord:' + bob, '/messages/' + root)).json();
      expect(replies.find((m: { text: string }) => m.text === 'late reply to withdrawn parent')).toMatchObject({
        replyTo: tombstone.native,
        re: root
      });
    } finally {
      await checked.close();
    }
    const cli = (process.env.DISWARM_ACCEPTANCE_BINARY ?? process.env.DISCORDEX_ACCEPTANCE_BINARY)
      ? [(process.env.DISWARM_ACCEPTANCE_BINARY ?? process.env.DISCORDEX_ACCEPTANCE_BINARY)]
      : [process.execPath, join(import.meta.dir, '../src/cli.ts')];
    const restored =
      await Bun.$`${cli} board recover-task-delta ${f.dir} ${head.stage} ${head.writer} ${join(scratch, 'restored')}`
        .quiet()
        .json();
    const db = new Store(join(restored.directory, 'discordex.sqlite'));
    const archive = new BoardService({
      store: db,
      forum,
      flush: () => {},
      config: undefined,
      discordAccess: async () => true
    });
    try {
      await replay({ store: db, board: archive });
      await expect(archive.readEvidence(task.id, entry, hash, true)).rejects.toThrow(/removed|No such/);
      expect(archive.tasks.events(child - 1, task.id, { currentDiscussion: true })[0]).toMatchObject({
        seq: child,
        source: { replyTo: message }
      });
      expect(archive.tasks.events(later.seq - 1, task.id, { currentDiscussion: true })[0]).toMatchObject({
        seq: later.seq,
        source: laterSource
      });
      expect(db.messageId(key)).toBe(message);
      expect(db.outgoing().some((r) => r.key === key)).toBe(false);
      await checkRecoveredAuthor(
        { store: db, board: archive },
        { registryDir: restored.directory, scratch, entry: nativeReply.seq, generated }
      );
    } finally {
      await archive.close();
      db.close();
    }
  } finally {
    await f.close();
    await rm(scratch, { recursive: true, force: true });
  }
}, 30000);

async function checkPublicationAndTampering(
  f: Fixture,
  { scratch, stage, task, copy, fork }: {
    scratch: string;
    stage: string;
    task: string;
    copy: NonNullable<StageReport['discussion']>['copies'][number];
    fork: string;
  }
) {
  const source = join(scratch, 'source-copy');
  await mkdir(source);
  snapshotLiveRegistry(f.dir, source);
  const native = await openBoardAuthority(fork);
  let child: string;
  try {
    const result = await native.request('local:' + process.getuid!() + '+publisher', '/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ re: copy.native, noSync: true, text: 'Reply from the native fork' })
    });
    expect(result.status).toBe(201);
    child = (await result.json()).message.id;
  } finally {
    await native.close();
  }
  const db = new Store(join(source, 'discordex.sqlite'));
  const registry = new BoardService({ store: db, forum, flush: () => {} });
  registry.listen(source);
  try {
    const args = ['publish-reply', task, stage, fork, child, '--profile', 'publisher'];
    const receipt = JSON.parse(await boardCli(source, args));
    const delivery = JSON.parse(
      db.outgoing().find((r) => r.key === 'board-entry:' + forum + ':' + receipt.entry)!.payload
    );
    expect(delivery.boardTask.replyTo).toBe(copy.message);
    expect(JSON.parse(await boardCli(source, args)).entry).toBe(receipt.entry);
  } finally {
    await registry.close();
    db.close();
  }

  // The by-key receipt and the thread both return empty text for a deleted message.
  // Mutating its raw post leaves both views looking clean.
  const altered = join(scratch, 'altered-stage');
  await cp(stage, altered, { recursive: true });
  const raw = new Database(join(altered, 'upstream', 'local.db'));
  try {
    raw
      .query(
        "UPDATE a2_events SET payload=json_set(payload,'$.text','hidden earlier content') WHERE session_id=? AND idx=?"
      )
      .run(taskLog, Number(copy.native));
  } finally {
    raw.close();
  }
  await expect(checkTaskCutover(f.dir, forum, altered)).rejects.toThrow('file-free placeholder');
  await expect(recoverBoardTasks({ backup: f.dir, stage: altered, changed: fork, output: join(scratch, 'invalid-recovery') })).rejects.toThrow(
    'file-free placeholder'
  );
}

async function checkRecoveredAuthor(
  host: InteractionHost,
  { registryDir, scratch, entry, generated }: { registryDir: string; scratch: string; entry: number; generated: UploadedFile }
) {
  const { store: db, board: archive } = host;
  const recoveredKey = 'board-entry:' + forum + ':' + entry;
  const mapped = db.db
    .query<
      { authority: string; native: string },
      [string, number]
    >('SELECT authority,native FROM board_native_discussion_copies WHERE forum=? AND entry=?')
    .get(forum, entry)!;
  db.db
    .query('UPDATE board_native_discussion_copies SET message=? WHERE authority=? AND native=?')
    .run('950', mapped.authority, mapped.native);
  expect((await inspect(host, entry, bob)).components).toEqual([]);
  db.db
    .query('UPDATE board_native_discussion_copies SET message=? WHERE authority=? AND native=?')
    .run('904', mapped.authority, mapped.native);
  expect((await inspect(host, entry, alice)).components).toEqual([]);
  const original = JSON.parse(
    db.db.query<{ payload: string }, [string]>('SELECT payload FROM outbox WHERE key=?').get(recoveredKey)!.payload
  );
  const manage = control(await inspect(host, entry, bob));
  const editPanel = await press(host, manage, { member: bob });
  const modal = await press(host, control(editPanel), { member: bob });
  const fixed = await press(host, modal.custom_id, { member: bob, text: 'After recovery' });
  expect(fixed.content).toMatch(/Correction recorded at entry/);
  const pending = db.outgoing().find((r) => r.key === recoveredKey)!;
  expect(pending.message).toBe('904');
  const revised: Delivery = JSON.parse(pending.payload);
  expect(revised.boardTask!.managedReply).toBeUndefined();
  expect(revised.boardTask!.contributor?.correction).toMatchObject({
    message: '904',
    previous: entry,
    previousFiles: [generated]
  });
  const gateway = new DiscordAdapter(config, db, archive);
  Object.defineProperty(gateway.client, 'user', { value: { id: '900' } });
  let components = prepareDiscordPayload(original).payload.components;
  let shown = new Map([[generated.id, { id: generated.id, name: generated.name }]]);
  const current = () => ({ id: '904', channelId: '90', author: { id: '900' }, components, attachments: shown });
  const writes: string[] = [];
  const gatewayChannel = async (): Promise<FakeChannel> => ({
    parent: { type: 15, guildId: config.guildId },
    messages: {
      fetch: async () => current(),
      edit: async (id: string, payload: EditPayload) => {
        expect(id).toBe('904');
        expect(payload.attachments).toEqual([]);
        expect(payload.files).toHaveLength(0);
        components = payload.components;
        shown = new Map();
        writes.push(id);
        return current();
      }
    }
  });
  gateway['channel'] = gatewayChannel as unknown as DiscordAdapter['channel'];
  expect((await gateway.edit('90', '904', revised)).retryAttachments).toBeFalsy();
  await gateway.edit('90', '904', revised);
  expect(writes).toEqual(['904']);
  expect(JSON.parse(db.getMeta('attachments:90:904')!)).toEqual([]);
  db.delivered(pending, '904');
  const removePanel = await press(host, manage, { member: bob });
  const ask = await press(host, control(removePanel, 1), { member: bob });
  expect((await press(host, control(ask), { member: bob })).content).toContain('Withdrawal recorded');
  const removed = db.outgoing().find((r) => r.key === recoveredKey)!;
  expect(removed.message).toBe('904');
  expect((await gateway.edit('90', '904', JSON.parse(removed.payload))).retryAttachments).toBeFalsy();
  expect(writes).toEqual(['904', '904']);
  expect(JSON.stringify(components)).toContain('withdrawn');
  db.delivered(removed, '904');
  expect((await inspect(host, entry, alice)).content).toContain('withdrawn');
  const nextStage = await stageBoardTasks(registryDir, forum, join(scratch, 'restage'), 'live');
  const repacked: StageReport = await Bun.file(join(nextStage.directory, 'manifest.json')).json();
  expect(repacked.discussion!.copies.find((c) => c.entry === entry)).toMatchObject({
    withdrawn: true,
    message: '904',
    files: []
  });
}

test('a native reaction preserves the content revision and the accepted author edit remains identifiable after restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dx-author-native-'));
  let native = await openBoardAuthority(dir);
  const author = 'discord:' + alice;
    const reader = 'discord:' + bob;
    const grants = { 'x-board-can': 'tasks/7=read,post,react' };
  const post = (actor: string, path: string, body: unknown) =>
    native.request(actor, path, {
      method: 'POST',
      headers: { ...grants, 'content-type': 'application/json' },
      body: JSON.stringify(body)
    });
  try {
    const root = await post(author, '/tasks', { channel: 'tasks/7', text: 'Review' });
    expect(root.status).toBe(201);
    const { task } = await root.json();
    const upload = await native.upload(author, {
      method: 'POST',
      headers: { ...grants, 'content-type': 'text/plain', 'x-board-filename': 'note.txt' },
      body: 'retained original'
    });
    const file = (await upload.json()).attachment.id;
    const original = await post(author, '/messages', {
      re: task.id,
      noSync: true,
      text: 'Caption',
      attachments: [file]
    });
    const { message } = await original.json();
    const path = '/messages/' + message.id;
    const read = async () => {
      const r = await native.request(reader, '/messages/' + task.id, { headers: grants });
      return (await r.json()).replies.find((m: { id: string }) => m.id === message.id);
    };
    const getFile = (actor: string) => native.request(actor, '/attachments/' + file, { headers: grants });
    expect(
      (await post(reader, path + '/edit', { revision: message.revision, text: 'From another member' })).status
    ).toBe(403);
    expect((await post(reader, path + '/reactions', { emoji: 'eyes' })).status).toBe(200);
    const reacted = await read();
    expect(reacted.version).toBeGreaterThan(message.revision);
    expect(reacted.revision).toBe(message.revision);
    const edit = { revision: message.revision, text: 'Caption' };
    expect((await post(author, path + '/edit', edit)).status).toBe(200);
    const accepted = await read();
    expect(accepted.revision).toBeGreaterThan(reacted.version);
    expect((await getFile(reader)).status).toBe(200);
    await native.close();
    native = await openBoardAuthority(dir);
    expect((await post(author, path + '/edit', edit)).status).toBe(409);
    expect((await post(author, path + '/delete', { revision: accepted.revision })).status).toBe(200);
    expect(await read()).toMatchObject({ deleted: true, text: '', attachments: [] });
    expect((await getFile(reader)).status).toBe(404);
    expect(await (await getFile(author)).text()).toBe('retained original');
    const page = await native.request(
      author,
      '/events?' +
        new URLSearchParams({
          channel: 'tasks/7',
          after: String(message.revision - 1),
          limit: '50',
          all: '1'
        }),
      { headers: grants }
    );
    const history = (await page.json()).events.filter(
      (e: { type: string; message?: { id: string } }) => e.message?.id === message.id && e.type === 'message.edited'
    );
    expect(history).toHaveLength(1);
    expect(history[0].message).toMatchObject({
      revision: accepted.revision,
      text: 'Caption',
      attachments: [{ id: file }]
    });
  } finally {
    await native.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('managed author controls preserve staged and new replies, scoped evidence, and the confirmed Discord edits across cold recovery', async () => {
  const f = fixture();
    const scratch = await mkdtemp(join(tmpdir(), 'dx-live-correction-'));
  try {
    const task = f.root('Release notes', '90');
    const bytes = Buffer.from('Retained by author through a writer transfer.');
    const file: UploadFile = {
      name: 'notes.txt',
      kind: 'file',
      hash: Bun.SHA256.hash(bytes, 'hex'),
      data: bytes,
      size: bytes.length
    };
    const { data: _, ...artifact } = file;
    const { entry: tip } = await f.run('reply-tip', task.id);
    const staged = f.board.post({
      actor: 'discord:' + alice,
      request: 'compose',
      input: { text: 'before transfer' },
      id: task.id,
      entry: { text: 'before transfer', after: tip, files: [artifact] },
      files: [file]
    }).seq;
    const key = 'board-entry:' + forum + ':' + staged;
    const original = JSON.parse(f.store.outgoing().find((r) => r.key === key)!.payload) as Delivery;
    await f.run('drain');
    for (const row of f.store.outgoing()) f.store.delivered(row, row.key === key ? '810' : '800');
    const receipt = [{ id: '811', name: file.name, hash: file.hash }];
    f.store.setMeta('attachments:90:810', JSON.stringify(receipt));
    const modalFor = async (entry: number, member: string) => {
      const info = await inspect(f, entry, member);
      expect(info.components).toHaveLength(1);
      const opened = await press(f, control(info), { member });
      return (await press(f, control(opened), { member })).custom_id as string;
    };
    const modal = await modalFor(staged, alice);
    const staleModal = await modalFor(staged, alice);
    const stage = await stageBoardTasks(f.dir, forum, join(scratch, 'stage'), 'live');
    const ticket = (await checkTaskCutover(f.dir, forum, stage.directory, 0)).handoff!.ticket;
    await activateTaskWriter(f.dir, forum, stage.directory, ticket);
    expect((await inspect(f, staged, bob)).components).toEqual([]);
    f.access(async () => false);
    expect((await press(f, modal, { text: 'no access' })).content).toContain('unavailable');
    f.access(async () => true);
    f.store.db.exec(
      "CREATE TRIGGER lose_correction BEFORE UPDATE OF response ON board_managed_requests WHEN json_extract(NEW.command,'$.action')='correct-reply' BEGIN SELECT RAISE(ABORT,'lost correction acknowledgement'); END"
    );
    expect((await press(f, modal, { text: '' })).content).toContain('lost correction acknowledgement');
    f.store.db.exec('DROP TRIGGER lose_correction');
    await f.restart();
    const accepted = await press(f, modal, { text: '' });
    expect(accepted.content).toMatch(/Correction recorded at entry/);
    expect((await press(f, modal, { text: '' })).content).toBe(accepted.content);
    const seq = Number(accepted.content.match(/(\d+)\./)![1]);
    expect((await f.board.readEvidence(task.id, seq, file.hash, true)).toString()).toBe(bytes.toString());
    const conflict = await press(f, staleModal, { text: 'saved competing draft' });
    expect(conflict.content).toContain('reply changed');
    expect((await press(f, control(conflict))).components[0]!.components[0]!.value).toBe('saved competing draft');
    const pending = await modalFor(seq, alice);
    expect((await press(f, pending, { text: 'too early' })).content).toContain('confirm the previous version');
    await expect(f.run('seal-native', ticket)).rejects.toThrow();
    type Display = {
      parts: ReturnType<typeof prepareDiscordPayload>['payload']['components'];
      files: Array<{ id: string; name: string }>;
    };
    const copies = new Map<string, Display>([
      ['810', { parts: prepareDiscordPayload(original, [file]).payload.components, files: receipt }]
    ]);
    const writes: string[] = [];
    const mirror = async (id: string, payload: Delivery) => {
      const adapter = new DiscordAdapter(config, f.store, f.board);
      Object.defineProperty(adapter.client, 'user', { value: { id: '900' } });
      const shown = copies.get(id)!;
      const current = () => ({
        id,
        channelId: '90',
        author: { id: '900' },
        components: shown.parts,
        attachments: new Map(shown.files.map((a) => [a.id, a]))
      });
      const mirrorChannel = async (): Promise<FakeChannel> => ({
        parent: { type: 15, guildId: '6' },
        messages: {
          fetch: async () => current(),
          edit: async (target: string, body: EditPayload) => {
            expect(target).toBe(id);
            expect(body.files).toHaveLength(0);
            shown.parts = body.components;
            shown.files = body.attachments.map((a: { id: string }) => shown.files.find((kept) => kept.id === a.id)!);
            writes.push(id);
            return current();
          }
        }
      });
      adapter['channel'] = mirrorChannel as unknown as DiscordAdapter['channel'];
      return adapter.edit('90', id, payload);
    };
    let lose = true;
    const nativeBody = 'Long native reply. '.repeat(200);
    const generated = { id: '921', name: 'reply.txt', hash: Bun.SHA256.hash(nativeBody, 'hex') };
    const drain = async () => {
      while (
        await f.board.deliverNativeCards(
          async () => {},
          undefined,
          async (channel, payload, _retry, existing) => {
            if (existing) {
              const sent = await mirror(existing, payload);
              if (lose) {
                lose = false;
                throw new Error('lost Discord acknowledgement');
              }
              return { id: existing, complete: !sent.retryAttachments };
            }
            expect(payload.file?.content).toBe(nativeBody);
            expect(copies.has('920')).toBe(false);
            copies.set('920', { parts: prepareDiscordPayload(payload).payload.components, files: [generated] });
            f.store.setMeta('attachments:' + channel + ':920', JSON.stringify([generated]));
            return { id: '920', complete: true };
          }
        )
      ) {}
    };
    f.store.db.query('UPDATE board_managed_replies SET message=? WHERE ticket=? AND entry=?').run('999', ticket, seq);
    await expect(drain()).rejects.toThrow('correction differs');
    expect(writes).toEqual([]);
    f.store.db
      .query('UPDATE board_managed_replies SET message=?,retry_at=0 WHERE ticket=? AND entry=?')
      .run('810', ticket, seq);
    f.access(async () => false);
    await expect(drain()).rejects.toThrow('author or original task post');
    expect(writes).toEqual([]);
    f.access(async () => true);
    f.store.db.query('UPDATE board_managed_replies SET retry_at=0 WHERE ticket=? AND entry=?').run(ticket, seq);
    await expect(drain()).rejects.toThrow('lost Discord acknowledgement');
    await f.restart();
    f.store.db.query('UPDATE board_managed_replies SET retry_at=0 WHERE delivered=0').run();
    await drain();
    expect(writes).toEqual(['810']);
    expect(copies.get('810')!.files).toEqual(receipt);
    const second = await f.board.postLocal({ actor: 'discord:' + bob, request: 'native-compose', id: task.id, text: nativeBody, options: { after: staged } });
    await drain();
    expect((await inspect(f, second.seq, alice)).components).toEqual([]);
    const other = await modalFor(second.seq, bob);
    const changed = await press(f, other, { member: bob, text: 'Short native reply' });
    expect(changed.content).toMatch(/Correction recorded at entry/);
    const changedEntry = Number(changed.content.match(/(\d+)\./)![1]);
    await drain();
    expect(copies.get('920')!.files).toEqual([]);
    expect(JSON.parse(f.store.getMeta('attachments:90:920')!)).toEqual([generated]);
    const manage = await press(f, control(await inspect(f, seq)));
    const confirm = control(await press(f, control(manage, 1)));
    const withdrawn = await press(f, confirm);
    expect(withdrawn.content).toMatch(/Withdrawal recorded at entry/);
    await expect(f.board.readEvidence(task.id, seq, file.hash, true)).rejects.toThrow(/removed|No such/);
    await drain();
    expect(writes).toEqual(['810', '920', '810']);
    expect(copies.get('810')!.files).toEqual([]);
    expect(JSON.parse(f.store.getMeta('attachments:90:810')!)).toEqual(receipt);
    const childSource = { channel: '90', message: '930', replyTo: '920' };
    await f.board.recordDiscordReply({
      actor: 'discord:' + alice,
      request: 'discord-message:930:0',
      input: { action: 'discord-post', task: task.id, source: childSource },
      task,
      entry: { text: 'still attached to the same parent', source: childSource },
      files: []
    });
    await drain();
    const head = await f.run('seal-native', ticket);
    const cli = (process.env.DISWARM_ACCEPTANCE_BINARY ?? process.env.DISCORDEX_ACCEPTANCE_BINARY)
      ? [(process.env.DISWARM_ACCEPTANCE_BINARY ?? process.env.DISCORDEX_ACCEPTANCE_BINARY)]
      : [process.execPath, join(import.meta.dir, '../src/cli.ts')];
    const missing = await mkdtemp(join(scratch, 'missing-delivery-'));
    snapshotLiveRegistry(f.dir, missing);
    {
      using db = new Database(join(missing, 'discordex.sqlite'));
      const removed = db.query(`DELETE FROM board_managed_replies WHERE forum=? AND ticket=? AND event IN (
        SELECT event FROM board_managed_requests WHERE forum=? AND ticket=? AND json_extract(command,'$.action')='correct-reply'
        AND json_type(command,'$.text')='null')`).run(forum, ticket, forum, ticket);
      expect(removed.changes).toBe(1);
    }
    await expect(recoverBoardTasks({ backup: missing, stage: head.stage, changed: head.writer, output: join(scratch, 'missing-output') }))
      .rejects.toThrow('correction differs');
    const altered = join(scratch, 'altered-registry');
    await mkdir(altered);
    snapshotLiveRegistry(f.dir, altered);
    const bad = new Store(join(altered, 'discordex.sqlite'));
    try {
      const attachmentsKey = 'managed-attachments:' + ticket + ':' + staged + ':90:810';
      expect(JSON.parse(bad.getMeta(attachmentsKey)!)).toEqual(receipt);
      bad.setMeta(attachmentsKey, JSON.stringify([{ ...receipt[0], id: '819' }]));
    } finally {
      bad.close();
    }
    await expect(recoverBoardTasks({ backup: altered, stage: head.stage, changed: head.writer, output: join(scratch, 'refused') })).rejects.toThrow(
      'correction differs'
    );
    const recovered =
      await Bun.$`${cli} board recover-task-delta ${f.dir} ${head.stage} ${head.writer} ${join(scratch, 'restored')}`
        .quiet()
        .json();
    const db = new Store(join(recovered.directory, 'discordex.sqlite'));
    const board = new BoardService({
      store: db,
      forum,
      flush: () => {},
      config: undefined,
      discordAccess: async () => true
    });
    try {
      expect((await press({ board, store: db }, other, { member: bob, text: 'Short native reply' })).content).toBe(
        changed.content
      );
      expect((await press({ board, store: db }, confirm)).content).toBe(withdrawn.content);
      for (const [entry, id] of [
        [staged, '810'],
        [second.seq, '920']
      ] as const) {
        expect(db.messageId('board-entry:' + forum + ':' + entry)).toBe(id);
        expect(JSON.parse(db.getMeta('attachments:90:' + id)!)).toEqual([]);
        expect(db.outgoing().some((r) => r.key === 'board-entry:' + forum + ':' + entry)).toBe(false);
      }
      await expect(board.readEvidence(task.id, staged, file.hash, true)).rejects.toThrow(/removed|No such/);
      expect((await inspect({ board, store: db }, changedEntry, bob)).content).toContain('Short native reply');
      const archived = await stageBoardTasks(
        recovered.directory,
        forum,
        join(scratch, 'restage-active-author'),
        'live'
      );
      const manifest: StageReport = await Bun.file(join(archived.directory, 'manifest.json')).json();
      expect(manifest.discussion!.copies.find((c) => c.entry === staged)).toMatchObject({
        message: '810',
        withdrawn: true,
        files: []
      });
      expect(manifest.discussion!.copies.find((c) => c.entry === second.seq)).toMatchObject({
        message: '920',
        revision: changedEntry,
        files: []
      });
      expect(manifest.discussion!.copies.find((c) => c.message === '930')).toMatchObject({ replyTo: '920' });
    } finally {
      await board.close();
      db.close();
    }
  } finally {
    await f.close();
    await rm(scratch, { recursive: true, force: true });
  }
}, 30000);
