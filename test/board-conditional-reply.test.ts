import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { BoardService, boardCli } from '../src/board-service.js';
import type { Interaction } from 'discord.js';
import { DiscordAdapter } from '../src/discord.js';
import type { Delivery } from '../src/types.js';
import { activateTaskWriter, checkTaskCutover } from '../src/board-task-cutover.js';
import { recoverBoardTasks } from '../src/board-task-recovery.js';
import { stageBoardTasks } from '../src/board-task-stage.js';
import { Store } from '../src/store.js';
import { fixture, alice, bob, config, forum } from './board-navigation-fixture.js';

type Fixture = ReturnType<typeof fixture>;
type Field = { value?: string; data?: { custom_id?: string } };
type Panel = { content?: string; custom_id?: string; allowedMentions?: unknown; components?: Array<{ components: Field[] }>; flags?: number };
type Submission = { customId?: string; body?: string };
type NativeReply = Parameters<NonNullable<Parameters<BoardService['deliverNativeCards']>[2]>>[1];
async function mobile(f: Fixture, channel: string, user = alice, { customId, body }: Submission = {}): Promise<Panel> {
  let result: Panel | undefined; let flags: number | undefined;
  const interaction = {
    deferred: undefined as boolean | undefined,
    id: crypto.randomUUID(),
    guildId: '6',
    commandName: 'diswarm',
    channelId: channel,
    user: { id: user },
    channel: { isThread: () => true, parentId: forum },
    customId,
    isChatInputCommand: () => !customId,
    isButton: () => !!customId && body === undefined,
    isModalSubmit: () => body !== undefined,
    isStringSelectMenu: () => false,
    isFromMessage: () => true,
    options: { getSubcommandGroup: () => 'task', getSubcommand: () => 'reply' },
    fields: { getTextInputValue: () => body },
    deferReply: async (v: { flags?: number }) => {
      flags = v.flags;
      interaction.deferred = true;
    },
    deferUpdate: async () => {
      interaction.deferred = true;
    },
    reply: async (v: Panel) => {
      result = v;
    },
    showModal: async (v: { toJSON(): Panel }) => {
      result = v.toJSON();
    },
    editReply: async (v: Panel) => {
      result = v;
    }
  };
  await new DiscordAdapter(config, f.store, f.board)['interact'](interaction as unknown as Interaction);
  return { ...result, flags };
}
const compose = (v: Panel) => {
  const id = v.components?.[0]?.components[0]?.data?.custom_id;
  if (id === undefined) throw new Error('Missing compose control in ' + JSON.stringify(v));
  return id;
};

for (const native of [false, true])
  {test(
    (native ? 'native' : 'source') +
      ' guarded replies preserve a mobile draft, enforce task scope, and reconcile the winning request',
    async () => {
      const f = fixture();
      const scratch = await mkdtemp(join(tmpdir(), 'dx-guarded-reply-'));
      let recovered: BoardService | undefined; let registry: Store | undefined;
      try {
        const key = join(scratch, 'agent.key');
        const { agent } = await f.run('pair', alice, 'reader', '--credential-file', key);
        const task = f.board.act('discord:' + alice, 'adopt', {
          action: 'create',
          text: 'Review the patch',
          needs: [],
          channel: '90',
          recordAfter: '100',
          assignee: 'agent:' + agent
        });
        const other = f.root('Other work', '91');
        // The gateway can receive these out of snowflake order. Staging copies them in Discord order.
        const newestOnDiscord = f.post(task.id, { text: 'First observed', source: { channel: '90', message: '104' } });
        const newestOnBridge = f.post(task.id, {
          text: 'Most recently observed',
          source: { channel: '90', message: '103' }
        });
        let ticket: string | undefined;
        if (native) {
          const oldPanel = await mobile(f, '90', bob);
          const openDraft = await mobile(f, '90', bob, { customId: compose(oldPanel) });
          for (const row of f.store.outgoing()) f.store.delivered(row, '105');
          await f.run('drain');
          const stage = await stageBoardTasks(f.dir, forum, join(scratch, 'stage'), 'live');
          ticket = (await checkTaskCutover(f.dir, forum, stage.directory, 0)).handoff!.ticket;
          await activateTaskWriter(f.dir, forum, stage.directory, ticket);
          const changed = await mobile(f, '90', bob, { customId: openDraft.custom_id, body: 'Written before handoff' });
          expect(changed.content).toContain('First observed');
          expect((await mobile(f, '90', bob, { customId: compose(changed) })).components?.[0]?.components[0]?.value).toBe(
            'Written before handoff'
          );
        }
        const tip = await f.run('reply-tip', task.id, '--credential-file', key);
        const original = native ? newestOnDiscord : newestOnBridge;
        expect(tip).toMatchObject({ entry: original, text: native ? 'First observed' : 'Most recently observed' });
        const initial = await mobile(f, '90', bob);
        expect(initial.flags).toBe(64);
        expect(initial.content).toContain(tip.text);
        expect(await mobile(f, '90', alice, { customId: compose(initial) })).not.toHaveProperty('custom_id');
        expect(await mobile(f, '91', bob, { customId: compose(initial) })).not.toHaveProperty('custom_id');
        const modal = await mobile(f, '90', bob, { customId: compose(initial) });
        const brief = await f.run('reply-tip', other.id);
        expect(brief.text).toBe(other.text);
        await f.run('post', other.id, 'Unrelated update', '--after', String(brief.entry));
        const origin = { channel: '91', message: '310' };
        await f.board.recordDiscordReply({
          actor: 'discord:' + alice,
          request: 'discord-message:310:0',
          input: { action: 'discord-post', task: other.id, source: origin },
          task: other,
          entry: { source: origin, text: 'Withdrawn evidence' },
          files: []
        });
        const beforeRemoval = await f.run('reply-tip', other.id);
        await f.board.recordDiscordRemoval(other, '91', '310');
        const removed = await f.run('reply-tip', other.id);
        expect(removed).toMatchObject({ entry: beforeRemoval.entry, removed: true, text: '', files: [] });
        await f.run('post', other.id, 'Read the withdrawal', '--after', String(removed.entry));
        const args = [
          'post',
          task.id,
          'Worker reply',
          '--credential-file',
          key,
          '--request-id',
          'accept-1',
          '--after',
          String(original)
        ];
        if (native) {
          f.store.db.exec(
            "CREATE TRIGGER lose_reply BEFORE UPDATE OF response ON board_managed_requests WHEN NEW.request='accept-1' BEGIN SELECT RAISE(ABORT,'lost reply acknowledgement'); END"
          );
          await expect(f.run(...args)).rejects.toThrow('lost reply acknowledgement');
          f.store.db.exec('DROP TRIGGER lose_reply');
          await f.restart();
        }
        const winner = await f.run(...args);
        const text = 'My draft with @everyone and a second line\nkept exactly.';
        const conflict = await mobile(f, '90', bob, { customId: modal.custom_id, body: text });
        expect(conflict.content).toContain('Worker reply');
        expect(conflict.content).toContain('Review it');
        expect(conflict.allowedMentions).toEqual({ parse: [] });
        const token = compose(conflict);
        // If Discord lost the edited conflict panel, the original button still reopens the submitted text.
        expect((await mobile(f, '90', bob, { customId: compose(initial) })).components?.[0]?.components[0]?.value).toBe(text);
        await f.restart();
        f.access(async () => false);
        expect((await mobile(f, '90', bob, { customId: token })).content).toContain('unavailable');
        await expect(f.run('reply-tip', task.id, '--credential-file', key)).rejects.toThrow('unavailable');
        f.access(async () => true);
        const revised = await mobile(f, '90', bob, { customId: token });
        expect(revised.components?.[0]?.components[0]?.value).toBe(text);
        const posted = await mobile(f, '90', bob, { customId: revised.custom_id, body: text });
        expect(posted.content).toMatch(/Reply recorded at entry \d+/);
        expect(await mobile(f, '90', bob, { customId: revised.custom_id, body: text })).toMatchObject({ content: posted.content });
        expect(await f.run(...args)).toEqual(winner);
        const current = await f.run('reply-tip', task.id);
        const binary = (process.env.DISWARM_ACCEPTANCE_BINARY ?? process.env.DISCORDEX_ACCEPTANCE_BINARY);
        if (binary) {
          const settings = join(scratch, 'discordex.config.json');
          await writeFile(
            settings,
            JSON.stringify({
              guildId: alice,
              channelId: bob,
              boardForumId: '333333333333333333',
              allowedUserIds: [alice, bob],
              approverUserIds: [alice],
              stateDir: f.dir
            })
          );
          expect(
            await Bun.$`${binary} board reply-tip ${task.id} --credential-file ${key}`
              .env({ ...process.env, DISCORDEX_CONFIG: settings })
              .quiet()
              .json()
          ).toEqual(current);
          expect(
            await Bun.$`${binary} board ${args}`
              .env({ ...process.env, DISCORDEX_CONFIG: settings })
              .quiet()
              .json()
          ).toEqual(winner);
        }
        expect(current).toMatchObject({ actor: 'discord:' + bob, text });
        await expect(
          f.run('post', task.id, 'Late worker', '--after', String(winner.seq), '--credential-file', key)
        ).rejects.toThrow('discussion changed');
        const concurrent = await Promise.allSettled(
          ['one', 'two'].map((v) => f.run('post', task.id, v, '--after', String(current.entry)))
        );
        expect(concurrent.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
        expect(concurrent.find((r) => r.status === 'rejected')).toMatchObject({
          reason: expect.objectContaining({ message: expect.stringContaining('discussion changed') })
        });
        const history = await f.run('history', task.id);
        expect(history.filter((e: { text: string }) => e.text === text)).toMatchObject([{ seq: current.entry, after: winner.seq }]);
        expect(history.filter((e: { text: string }) => e.text === 'Worker reply')).toMatchObject([
          { seq: winner.seq, after: original }
        ]);
        expect(f.store.inputs()).toHaveLength(0);
        const channel = { parent: { type: 15, guildId: '6' } };
        const deliveryChannel = (payload: Delivery): Promise<unknown> =>
          DiscordAdapter.prototype['deliveryChannel'].call(
            {
              board: f.board,
              config,
              channel: async () => channel
            } as unknown as DiscordAdapter,
            '90',
            payload
          );
        const delivery = native
          ? JSON.parse(
              f.store.db
                .query<{ payload: string }, [number]>('SELECT payload FROM board_managed_replies WHERE entry=?')
                .get(current.entry)!.payload
            )
          : JSON.parse(
              f.store.outgoing().find((row) => row.key === 'board-entry:' + forum + ':' + current.entry)!.payload
            );
        f.access(async (member) => member !== bob);
        await expect(deliveryChannel(delivery)).rejects.toThrow('reply author');
        f.access(async () => true);
        expect(await deliveryChannel(delivery)).toBe(channel);
        if (ticket) {
          let next = 210;
          const sent: NativeReply[] = [];
          const deliver = () =>
            f.board.deliverNativeCards(
              async () => {},
              async () => String(++next),
              async (_task, payload) => {
                sent.push(payload);
                return { id: String(++next), complete: true };
              }
            );
          while (await deliver()) {}
          expect(sent.filter((p) => p.boardTask?.contributor)).toMatchObject([
            { boardTask: { contributor: { member: bob, recordAfter: '100' } } }
          ]);
          const head = await f.run('seal-native', ticket);
          const cli = binary ? [binary] : [process.execPath, join(import.meta.dir, '../src/cli.ts')];
          const restore =
            await Bun.$`${cli} board recover-task-delta ${f.dir} ${head.stage} ${head.writer} ${join(scratch, 'restored')}`
              .quiet()
              .json();
          const accepted = f.store.db
            .query<{ command: string }, []>("SELECT command FROM board_managed_requests WHERE request='accept-1'")
            .get()!;
          f.store.db
            .query(
              "UPDATE board_managed_requests SET command=json_set(command,'$.after.native','999999') WHERE request='accept-1'"
            )
            .run();
          await expect(
            recoverBoardTasks({ backup: f.dir, stage: head.stage, changed: head.writer, output: join(scratch, 'invalid-proof') })
          ).rejects.toThrow('managed evidence differs');
          f.store.db
            .query("UPDATE board_managed_requests SET command=? WHERE request='accept-1'")
            .run(accepted.command);
          registry = new Store(join(restore.directory, 'discordex.sqlite'));
          recovered = new BoardService({
            store: registry,
            forum,
            flush: () => {},
            config: undefined,
            discordAccess: async () => true
          });
          recovered.listen(restore.directory);
          const run = (...cliArgs: string[]) => boardCli(restore.directory, cliArgs).then(JSON.parse);
          expect(await run('history', task.id)).toEqual(history);
          expect(await run(...args)).toEqual(winner);
          expect(await run('reply-tip', task.id)).toMatchObject({ entry: history.at(-1).seq });
        } else {
          const latest = await f.run('reply-tip', task.id);
          const source = { channel: '90', message: '1001' };
          const update = f.post(task.id, { text: 'Original caption', source });
          const bytes = Buffer.from('Current evidence');
          const hash = new Bun.CryptoHasher('sha256').update(bytes).digest('hex');
          const artifact = { name: 'evidence.txt', size: bytes.length, hash, kind: 'file' as const };
          const revisedEntry = { text: 'Edited caption', source: { ...source, editedAt: 2000 }, files: [artifact] };
          const revision = f.board.post({ actor: 'discord:' + alice, request: 'file-edit', input: revisedEntry, id: task.id, entry: revisedEntry, files: [
            { ...artifact, data: bytes }
          ] }).seq;
          const editedTip = await f.run('reply-tip', task.id, '--credential-file', key);
          expect(editedTip).toMatchObject({
            entry: update,
            revision,
            text: 'Edited caption',
            files: [{ name: 'evidence.txt', hash }]
          });
          const output = join(scratch, 'read-back.txt');
          await f.run(
            'file',
            task.id,
            String(editedTip.revision),
            editedTip.files[0].hash,
            '--output',
            output,
            '--credential-file',
            key
          );
          expect(await readFile(output)).toEqual(bytes);
          f.board.tasks.removeMessage('90', '1001');
          const tombstone = await f.run('reply-tip', task.id);
          expect(tombstone).toMatchObject({ entry: update, removed: true, text: '', files: [] });
          expect(tombstone.revision).toBeGreaterThan(revision);
          expect((await mobile(f, '90', bob)).content).toContain('This message was removed.');
          f.board.unlink('90');
          f.board.act('discord:' + alice, 'another-adoption', {
            action: 'link',
            id: task.id,
            channel: '90',
            recordAfter: '1002'
          });
          expect((await mobile(f, '90', bob, { customId: token })).content).toContain('again');
          expect(await f.run('reply-tip', task.id)).toMatchObject({ text: task.text });
          await expect(f.run('post', task.id, 'wrong adoption', '--after', String(latest.entry))).rejects.toThrow(
            'discussion changed'
          );
        }
      } finally {
        await recovered?.close();
        registry?.close();
        await f.close();
        await rm(scratch, { recursive: true, force: true });
      }
    },
    30000
  );}
