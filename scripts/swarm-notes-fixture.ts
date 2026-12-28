import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { InputAttachment } from '../src/inbound-media.js';
import type { ThreadChannel } from 'discord.js';
import { boardCli, type BoardService } from '../src/board-service.js';
import { interactNotes } from '../src/discord-notes.js';

export async function verifyForumNotes({ board, dir, channel, member, task, message, bytes, file }: {
  board: BoardService;
  dir: string;
  channel: ThreadChannel;
  member: string;
  task: string;
  message: string;
  bytes: Buffer;
  file: InputAttachment & { id: string };
}) {
  const notes = board.notes;
  assert(notes);
  const scope = notes.member(member, channel.id);
  assert(file.size === bytes.length && file.name === 'assignment-note.txt');
  let reply: { content: string } | undefined;
  // The scripted modal supplies an actual attachment from this forum post. The handler downloads it from Discord.
  await interactNotes(
    {
      user: { id: member },
      id: randomUUID(),
      channel,
      customId: 'dx:notes:replace:' + scope.boundary + ':0',
      isChatInputCommand: () => false,
      isButton: () => false,
      isModalSubmit: () => true,
      isStringSelectMenu: () => false,
      deferReply: async () => {},
      fields: { getUploadedFiles: () => ({ first: () => file }) },
      editReply: async (value: { content: string }) => {
        reply = value;
      },
      reply: async (value: { content: string }) => {
        throw new Error(value.content);
      }
    } as unknown as Parameters<typeof interactNotes>[0],
    board,
    board.tasks.forum
  );
  assert.equal(reply?.content, 'Task notes saved · v1');
  const credential = ['--credential-file', join(dir, 'replacement-agent.key')];
  const command = (...args: string[]) => boardCli(dir, [...args, ...credential]).then(JSON.parse);
  const original = await command('notes', task);
  assert.equal(original.author, 'discord:' + member);
  assert(bytes.equals(Buffer.from(original.body)));
  const changes =
    original.body +
    '\n# Verification\n' +
    Array(160).fill('The reviewer will compare receipt.txt with the coordinator’s original message.').join('\n');
  const path = join(dir, 'pilot-notes.md');
  await Bun.write(path, changes);
  const save = ['save-notes', task, scope.boundary, '1', '--file', path, '--request-id', 'pilot-notes'];
  const revised = await command(...save);
  assert.equal(revised.version, 2);
  assert.deepEqual(await command(...save), revised);
  assert.equal((await notes.read(scope, 2)).body, changes);
  assert.deepEqual(
    (await notes.history(scope)).versions.map((v) => v.version),
    [2, 1]
  );
  return {
    boundary: scope.boundary,
    message,
    attachment: file.id,
    scriptedDiscordAuthor: original.author,
    entrySha256: original.digest,
    workerAuthor: revised.author,
    version: revised.version,
    bytes: revised.bytes,
    sha256: revised.digest
  };
}
