import { boardCommands, credentialCommands } from '../scripts/board-cli-fixture.js';
import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync, existsSync, copyFileSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MessageFlags, type Interaction } from 'discord.js';
import { BoardService } from '../src/board-service.js';
import { Database } from 'bun:sqlite';
import { verifyNotesBackup } from '../src/board-notes-backup.js';
import { BoardNotes } from '../src/board-notes.js';
import { DiscordAdapter } from '../src/discord.js';
import type { Config } from '../src/config.js';
import { Store } from '../src/store.js';

type NotesReply = {
  content: string;
  files: Array<{ name: string; attachment: { toString(): string } }>;
  components: Array<{ toJSON(): { components: Array<{ options: Array<{ value: string }> }> } }>;
};
type NotesModal = { custom_id: string; components: Array<{ component: { type: number } }> };
type NotesAck = { flags?: number };
const guild = '1020';
  const forum = '1021';
  const channel = '1022';
  const alice = '111111111111111111';
  const bob = '222222222222222222';
  const boundary = '1030';
function fixture(enabled = true) {
  const dir = mkdtempSync(join(tmpdir(), 'discordex-notes-'));
    const path = join(dir, 'db.sqlite');
  const partialConfig: Partial<Config> = { guildId: guild, allowedUserIds: [alice, bob], boardForumId: forum, boardNotes: enabled };
  const config = partialConfig as Config;
  let store = new Store(path);
    let allow = true;
  const start = () => {
    const b = new BoardService({
      store,
      forum,
      flush: () => {},
      config,
      discordAccess: async () => allow
    });
    b.listen(dir);
    return b;
  };
  let board = start();
  const task = board.act('discord:' + alice, 'adopt', {
    action: 'create',
    text: 'Record the team plan',
    needs: [],
    channel,
    recordAfter: boundary
  });
  const run = boardCommands(dir);
  async function interaction(
    kind: 'command' | 'button' | 'modal' | 'select',
    customId = '',
    data = '',
    { member = alice, post = channel }: { member?: string; post?: string } = {}
  ) {
    const adapter = new DiscordAdapter(config, store, board);
    let reply: NotesReply | undefined; let modal: NotesModal | undefined; let ack: NotesAck | undefined;
    const input = {
      guildId: guild,
      user: { id: member },
      channelId: post,
      channel: { isThread: () => true, id: post, parentId: forum },
      id: crypto.randomUUID(),
      commandName: 'diswarm',
      customId,
      isChatInputCommand: () => kind === 'command',
      isButton: () => kind === 'button',
      isModalSubmit: () => kind === 'modal',
      isStringSelectMenu: () => kind === 'select',
      options: { getSubcommandGroup: () => 'task', getSubcommand: () => 'notes', getInteger: () => null },
      fields: { getTextInputValue: () => data },
      values: [data],
      deferred: false,
      replied: false,
      deferReply: async (options: NotesAck) => {
        ack = options;
        input.deferred = true;
      },
      deferUpdate: async () => {
        input.deferred = true;
      },
      reply: async (payload: NotesReply) => {
        reply = payload;
      },
      editReply: async (payload: NotesReply) => {
        reply = payload;
      },
      showModal: async (value: { toJSON(): NotesModal }) => {
        modal = value.toJSON();
      }
    };
    try {
      await adapter['interact'](input as unknown as Interaction);
      return { reply: reply!, modal, ack: ack! };
    } finally {
      await adapter.client.destroy();
    }
  }
  return {
    dir,
    task,
    run,
    interaction,
    get board() {
      return board;
    },
    get store() {
      return store;
    },
    access(v: boolean) {
      allow = v;
    },
    async snapshot(dest: string) {
      await board.close();
      store.close();
      try {
        copyFileSync(path, join(dest, 'discordex.sqlite'));
        cpSync(join(dir, 'board', 'upstream'), join(dest, 'board', 'upstream'), { recursive: true });
      } finally {
        store = new Store(path);
        board = start();
      }
    },
    async restart(active = enabled) {
      await board.close();
      store.close();
      store = new Store(path);
      config.boardNotes = active;
      board = start();
    },
    async close() {
      await board.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

test('Discord notes go to the upstream authority with separate authors, stale draft recovery and protected downloads', async () => {
  const f = fixture();
  try {
    expect(existsSync(join(f.dir, 'board', 'upstream'))).toBe(false);
    const opened = await f.interaction('command');
    expect(opened.ack.flags).toBe(MessageFlags.Ephemeral);
    expect(opened.reply.content).toContain('v0');
    const edit = 'dx:notes:edit:' + boundary + ':0';
    const first = (await f.interaction('button', edit)).modal;
      const other = (await f.interaction('button', edit, '', { member: bob })).modal;
    expect(first!.custom_id).toBe(other!.custom_id);
    const [a, b] = await Promise.all([
      f.interaction('modal', first!.custom_id, 'First draft'),
      f.interaction('modal', other!.custom_id, 'Second draft', { member: bob })
    ]);
    const winner = a.reply.content.includes('saved') ? alice : bob;
    const loser = winner === alice ? b : a;
    expect(loser.reply.content).toContain('now at version 1');
    expect(loser.reply.files[0]!.attachment.toString()).toBe(winner === alice ? 'Second draft' : 'First draft');
    expect((await f.run('notes', f.task.id)).author).toBe('discord:' + winner);
    const upload = (await f.interaction('button', 'dx:notes:upload:' + boundary + ':1')).modal;
    expect(upload!.components[0]!.component.type).toBe(19);
    await f.restart();
    const reopened = await f.interaction('command');
    expect(reopened.reply.content).toContain(winner === alice ? 'First draft' : 'Second draft');
    const versions = await f.interaction('button', 'dx:notes:history:' + boundary + ':');
    expect(versions.reply.components[0]!.toJSON().components[0]!.options[0]!.value).toBe('1');
    const download = 'dx:notes:download:' + boundary + ':1';
    expect((await f.interaction('button', download)).reply.files[0]!.name).toBe('notes-v1.md');
    f.access(false);
    expect((await f.interaction('button', download)).reply.files).toEqual([]);
    expect((await f.interaction('button', edit)).modal).toBeUndefined();
    f.access(true);
    expect((await f.interaction('command', '', '', { member: alice, post: 'unrelated' })).reply.content).toContain('current task post');
    f.board.unlink(channel);
    f.board.act('discord:' + bob, 'again', {
      action: 'create',
      text: 'Different conversation',
      needs: [],
      channel,
      recordAfter: '2030'
    });
    expect((await f.interaction('command')).reply.content).toContain('v0');
    expect((await f.interaction('button', download)).reply.files).toEqual([]);
  } finally {
    await f.close();
  }
});

test('credentialed worker and host CLI preserve UTF-8, optimistic revisions, receipt replay, files and history pagination', async () => {
  const f = fixture();
  try {
    const file = join(f.dir, 'notes.md');
      const key = join(f.dir, 'agent.key');
    const { agent } = await f.run('pair', alice, 'reviewer', '--credential-file', key);
    const worker = credentialCommands(f.run, key);
    const save = (v: number, request: string, ...auth: string[]) =>
      f.run('save-notes', f.task.id, boundary, String(v), '--file', file, '--request-id', request, ...auth);
    await expect(worker('notes', f.task.id)).rejects.toThrow('unavailable');
    f.board.act('discord:' + alice, 'assign', { action: 'assign', id: f.task.id, assignee: agent });
    const body = '\uFEFF# Plans\r\n' + '🌊'.repeat(49000);
    writeFileSync(file, body);
    const first = await save(0, 'first', '--credential-file', key);
    expect(first.version).toBe(1);
    expect(first.author).toBe('agent:' + agent);
    expect((await f.run('notes', f.task.id)).body).toBe(body);
    // Simulate losing the local checkpoint after the upstream commit.
    f.store.db.query('DELETE FROM board_note_receipts').run();
    await f.restart();
    expect(await save(0, 'first', '--credential-file', key)).toEqual(first);
    expect(await save(1, 'same')).toMatchObject({ version: 1 });
    writeFileSync(file, 'different');
    await expect(save(0, 'first', '--credential-file', key)).rejects.toThrow('different content');
    await expect(save(0, 'stale')).rejects.toThrow('version 1');
    for (let v = 1; v <= 12; v++) {
      writeFileSync(file, '# Plan ' + v);
      expect((await save(v, 'next-' + v)).version).toBe(v + 1);
    }
    const page = await worker('note-history', f.task.id);
    expect(page.versions.map((v: { version: number }) => v.version)).toEqual([13, 12, 11, 10, 9, 8, 7, 6, 5, 4]);
    expect((await worker('note-history', f.task.id, page.older)).versions.map((v: { version: number }) => v.version)).toEqual([
      3, 2, 1
    ]);
    expect((await worker('notes', f.task.id, '1')).body).toBe(body);
    writeFileSync(file, body);
    expect((await save(1, 'same')).version).toBe(1);
    f.board.act('discord:' + alice, 'revoke', { action: 'assign', id: f.task.id, assignee: null });
    await expect(worker('notes', f.task.id, '1')).rejects.toThrow('unavailable');
    writeFileSync(file, Buffer.from([0xff]));
    await expect(save(13, 'invalid')).rejects.toThrow('UTF-8');
    writeFileSync(file, 'x'.repeat(200001));
    await expect(save(13, 'too-big')).rejects.toThrow('200,000');
    await f.restart(false);
    await expect(f.run('notes', f.task.id)).rejects.toThrow('unavailable');
    await f.restart(true);
    expect((await f.run('notes', f.task.id)).version).toBe(13);
  } finally {
    await f.close();
  }
});

test('notes recheck the original audience during a download and decline an obsolete queued save', async () => {
  const f = fixture();
  try {
    const notes = f.board.notes!;
      const access = notes.member(alice, channel);
    const large = '📘'.repeat(4000);
    await notes.save(access, 'original', 0, large);
    let checks = 0;
    const revoked = {
      ...access,
      check: async (write: boolean) => {
        if (++checks === 3) f.access(false);
        await access.check(write);
      }
    };
    await expect(notes.read(revoked, 1)).rejects.toThrow('unavailable');
    f.access(true);
    const gate = Promise.withResolvers<void>();
      const queued = Promise.withResolvers<void>();
    let calls = 0;
    const pending = notes.save(
      {
        ...access,
        check: async (write) => {
          if (++calls === 2) {
            queued.resolve();
            await gate.promise;
          }
          await access.check(write);
        }
      },
      'held',
      1,
      'old task'
    );
    await queued.promise;
    f.board.unlink(channel);
    f.board.act('discord:' + bob, 'adopt-other', {
      action: 'create',
      text: 'Another task',
      needs: [],
      channel,
      recordAfter: '2040'
    });
    gate.resolve();
    await expect(pending).rejects.toThrow('unavailable');
    expect(await notes.read(notes.member(alice, channel))).toMatchObject({ version: 0, body: '' });
  } finally {
    await f.close();
  }
});

test('independent Board mounts contend for one revision and recover an identical retried write', async () => {
  const f = fixture();
    const first = f.board.notes!;
    const second = new BoardNotes(f.store, f.board, f.dir);
  try {
    const a = first.member(alice, channel);
      const b = second.member(bob, channel);
    const results = await Promise.allSettled([first.save(a, 'race-a', 0, 'A'), second.save(b, 'race-b', 0, 'B')]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((r) => r.status === 'rejected')?.reason.message).toContain('version 1');
    const same = await Promise.all([
      first.save(a, 'retry', 1, '🌱'.repeat(3000)),
      second.save(a, 'retry', 1, '🌱'.repeat(3000))
    ]);
    expect(same[0]).toEqual(same[1]);
    expect((await second.history(b)).versions.map((v) => v.version)).toEqual([2, 1]);
  } finally {
    await second.close();
    await f.close();
  }
});

test('offline verification scans earlier pages and checks each acknowledgement without changing the backup', async () => {
  const f = fixture();
    const backup = mkdtempSync(join(tmpdir(), 'dx-notes-copy-'));
  try {
    const notes = f.board.notes!;
      const writer = notes.member(alice, channel);
    let bytes = 0;
    for (let n = 0; n < 102; n++) {
      const body = 'revision ' + n;
      bytes += Buffer.byteLength(body);
      await notes.save(writer, 'v' + n, n, body);
    }
    f.board.unlink(channel); // Detached histories are also part of a backup.
    await f.snapshot(backup);
    expect(await verifyNotesBackup(backup)).toEqual({ scopes: 1, versions: 102, bytes });
    const editBackup = (sql: string) => {
      using db = new Database(join(backup, 'discordex.sqlite'));
      db.exec(sql);
    };
    editBackup('UPDATE board_note_receipts SET version=103 WHERE version=102');
    await expect(verifyNotesBackup(backup)).rejects.toThrow('missing an acknowledged note revision');
    editBackup("UPDATE board_note_receipts SET scope='notes/other/task/actor' WHERE version=103");
    await expect(verifyNotesBackup(backup)).rejects.toThrow('missing acknowledged notes');
    editBackup("UPDATE board_note_receipts SET input='broken' WHERE version=1");
    await expect(verifyNotesBackup(backup)).rejects.toThrow('differs from its receipt');
    editBackup('DROP TABLE board_note_receipts');
    expect(await verifyNotesBackup(backup)).toEqual({ scopes: 1, versions: 102, bytes });
    expect(existsSync(join(backup, 'board', 'agents.sock'))).toBe(false);
  } finally {
    await f.close();
    rmSync(backup, { recursive: true, force: true });
  }
}, 30000);
