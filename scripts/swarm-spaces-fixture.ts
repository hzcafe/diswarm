import { boardCommands, credentialCommands } from './board-cli-fixture.js';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { join } from 'node:path';
import { MessageFlags, type REST } from 'discord.js';
import { openBoardConnection } from '../src/board-connect.js';
import { boardPrincipal } from '../src/board-authority.js';
import type { BoardService } from '../src/board-service.js';
import { interactSpaces } from '../src/discord-spaces.js';
import { chatDevice, verifyPrivateForumBodies } from './swarm-chat-fixture.js';
import type { Config } from '../src/config.js';
import type { Store } from '../src/store.js';

export async function verifyForumSpaces({ board, store, config, rest, channel, owner, agent, task, sha256, patch }: {
  board: BoardService;
  store: Store;
  config: Config;
  rest: REST;
  channel: string;
  owner: string;
  agent: string;
  task: string;
  sha256: string;
  patch?: string;
}) {
  const phone = chatDevice({
    invoke: (i) => interactSpaces(i, board, config),
    guild: config.guildId,
    forum: config.boardForumId!,
    channel,
    owner,
  });
  const worker = credentialCommands(boardCommands(config.stateDir), join(config.stateDir, 'replacement-agent.key'), 'space');
  const list = await phone({ command: 'space' });
  assert.equal(list.flags, MessageFlags.Ephemeral);
  const create = await phone({ button: list.control('Create Board') });
  const name = 'review-room';
    const path = 'reviews/patch';
  const manager = await phone({ submit: create.modal!.custom_id, fields: { name } });
  const channelForm = await phone({ button: manager.control('Create channel') });
  const lane = await phone({ submit: channelForm.modal!.custom_id, fields: { path, audience: 'private' } });
  const form = await phone({ button: lane.control('Write') });
  const marker = 'Private reviewer note ' + randomUUID();
    const ref = marker + ' · task ' + task + ' · SHA-256 ' + sha256;
  await phone({ submit: form.modal!.custom_id, fields: { body: ref } });
  assert.deepEqual((await worker('list')).items, []);
  await assert.rejects(worker('history', name, path), /unavailable/);
  const access = await phone({ button: manager.control('Manage grants') });
  const grant = await phone({ button: access.control('Grant access') });
  const intended = await phone({
    submit: grant.modal!.custom_id,
    fields: { pattern: path, target: 'agent:' + agent, rights: 'writer' }
  });
  assert(intended.embeds[0]!.description!.includes('agent:' + agent) && intended.embeds[0]!.description!.includes(path));
  const apply = intended.control('Apply grant');
  const granted = await phone({ button: apply });
  assert.equal((await worker('list')).items[0].name, name);
  const read = await worker('history', name, path);
  assert.deepEqual(
    read.items.map((m: { text: string }) => m.text),
    [ref]
  );
  const privateReply = 'Private worker read-back ' + randomUUID();
  const ack = await worker('post', name, path, privateReply, '--request-id', 'read-review');
  assert.deepEqual(await worker('post', name, path, privateReply, '--request-id', 'read-review'), ack);
  const newest = await phone({ command: 'space', strings: { board: name, path } });
  assert(newest.embeds.some((e: { description?: string }) => e.description === privateReply));
  const connection =
    patch && (await openBoardConnection(config.stateDir, name, path, join(config.stateDir, 'replacement-agent.key')));
  let protocol: { reply: string; file: string; actor: string; bytes: number; sha256: string } | undefined;
  let grantId: string;
  try {
    if (connection && patch) {
      const client = Bun.spawn(
        [process.execPath, join(import.meta.dir, 'swarm-protocol-client.ts'), path, read.items[0].id, patch, sha256],
        {
          env: { PATH: process.env.PATH, BOARD_URL: connection.url, BOARD_TOKEN: connection.token },
          stdout: 'pipe',
          stderr: 'pipe'
        }
      );
      const [out, err, code] = await Promise.all([
        new Response(client.stdout).text(),
        new Response(client.stderr).text(),
        client.exited
      ]);
      assert.equal(code, 0, err);
      const receipt: NonNullable<typeof protocol> = JSON.parse(out);
      assert.equal(receipt.actor, boardPrincipal('agent:' + agent));
      assert.equal(receipt.sha256, sha256);
      const history = await phone({ command: 'space', strings: { board: name, path } });
      const pick = history.controls.find((c: { placeholder?: string }) => c.placeholder === 'Open a message');
      const selected = pick!.options!.find((o: { label: string }) => o.label.startsWith(receipt.reply + ' ·'));
      assert(selected);
      const detail = await phone({ select: pick!.custom_id, values: [selected.value] });
      const download = await phone({ select: detail.control('Download a file'), values: ['0'] });
      assert.equal(download.files.length, 1);
      assert.equal(download.files[0]!.name, 'reviewed.patch');
      assert.equal(createHash('sha256').update(download.files[0]!.attachment).digest('hex'), sha256);
      protocol = receipt;
    }
    const pick = granted.controls.find((c: { placeholder?: string }) => c.placeholder === 'Review a grant to revoke');
    const option = pick!.options!.find((o: { label: string }) => o.label.includes(agent));
    assert(option);
    grantId = option.label.split(' · ')[0]!;
    const preview = await phone({ select: pick!.custom_id, values: [option.value] });
    await phone({ button: preview.control('Revoke grant') });
    await phone({ button: apply });
    await assert.rejects(worker('message', name, path, ack.id), /unavailable/);
    assert.deepEqual((await worker('list')).items, []);
    if (connection && protocol) {
      const denied = await fetch(connection.url + '/attachments/' + protocol.file, {
        headers: { authorization: 'Bearer ' + connection.token }
      });
      assert.equal(denied.status, 404);
    }
  } finally {
    if (connection) await connection.close();
  }
  const publicJournal = JSON.stringify(board.tasks.events(0, task));
  const privateBodies = [marker, privateReply, ...(protocol ? ['SDK verified patch ' + sha256] : [])];
  for (const text of privateBodies) {
    assert(!publicJournal.includes(text));
    assert.equal(
      store.db.query<{ n: number }, [string]>('SELECT count(*) AS n FROM outbox WHERE instr(payload,?)').get(text)!.n,
      0
    );
  }
  const checked = await verifyPrivateForumBodies(rest, channel, privateBodies);
  return {
    task,
    channel,
    board: name,
    boardId: (await board.spaces!.info({ member: owner }, name)).id,
    path,
    agent,
    actor: read.items[0].author,
    evidence: read.items[0].id,
    workerEntry: ack.id,
    nativeAuthor: ack.author,
    grant: grantId,
    protocol,
    checkedForumMessages: checked,
    reviewedPatchSha256: sha256,
    privateTextSha256: createHash('sha256').update(ref).digest('hex')
  };
}
