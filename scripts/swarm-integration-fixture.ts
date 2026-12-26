import assert from 'node:assert/strict';
import { join } from 'node:path';
import { connectBoard } from '../src/board-connect.js';
import type { BoardService } from '../src/board-service.js';
import type { Config } from '../src/config.js';
import { interactSpaces } from '../src/discord-spaces.js';
import { chatDevice } from './swarm-chat-fixture.js';

export async function verifyIntegration({ board, config, forumPost, owner, agent, file, name, task, sha }: {
  board: BoardService;
  config: Config;
  forumPost: string;
  owner: string;
  agent: string;
  file: string;
  name: string;
  task: string;
  sha: string;
}) {
  const phone = chatDevice({
    invoke: (i) => interactSpaces(i, board, config),
    guild: config.guildId,
    forum: config.boardForumId!,
    channel: forumPost,
    owner,
  });
  const root = await phone({ command: 'space', strings: { board: name } });
  const newChannel = await phone({ button: root.control('Create channel') });
  const lane = 'integrations/review';
    const key = 'ticket-desk';
  const channel = await phone({ submit: newChannel.modal!.custom_id, fields: { path: lane, audience: 'private' } });
  const integrations = await phone({ button: channel.control('Integrations') });
  const add = await phone({ button: integrations.control('Add integration') });
  const preview = await phone({
    submit: add.modal!.custom_id,
    fields: { key, platform: 'tickets', agent, destination: key + ':reviews' }
  });
  assert(JSON.stringify(preview.embeds).includes(lane) && JSON.stringify(preview.embeds).includes(key + ':reviews'));
  const approve = preview.control('Approve integration');
  const enabled = await phone({ button: approve });
  const detail = await phone({ select: enabled.control('Inspect an installation'), values: ['0'] });
  const grant = JSON.parse(detail.files[0]!.attachment.toString()).grant as string;
  const conn = await connectBoard(config.stateDir, { board: name, channel: lane, keyFile: file, integration: key });
  try {
    const program = Bun.spawn(
      [process.execPath, join(import.meta.dir, 'swarm-integration-client.ts'), lane, task, sha],
      {
        env: { PATH: process.env.PATH, BOARD_URL: conn.url, BOARD_TOKEN: conn.token },
        stdout: 'pipe',
        stderr: 'pipe'
      }
    );
    const [out, err, code] = await Promise.all([
      new Response(program.stdout).text(),
      new Response(program.stderr).text(),
      program.exited
    ]);
    assert.equal(code, 0, err);
    const receipt = JSON.parse(out);
    assert.equal(receipt.rawEvents, 1);
    const history = await phone({ command: 'space', strings: { board: name, path: lane } });
    assert(history.embeds.some((e: { description?: string }) => e.description === 'Private provider receipt ' + task + ' ' + sha));
    const grants = await phone({ button: detail.control('Manage grants') });
    const select = grants.controls.find((c: { placeholder?: string }) => c.placeholder === 'Review a grant to revoke');
    const option = select!.options!.find((o: { label: string }) => o.label.startsWith(grant + ' ·'));
    assert(option);
    const revoke = await phone({ select: select!.custom_id, values: [option.value] });
    await phone({ button: revoke.control('Revoke grant') });
    await phone({ button: approve });
    const denied = await fetch(conn.url + '/inbox/' + key, { headers: { authorization: 'Bearer ' + conn.token } });
    assert.equal(denied.status, 404);
    const status = (await board.spaces!.integrationStatus({ reader: { member: owner }, name, channel: lane }))[0]!;
    assert.equal(status.grant, null);
    assert.equal(status.history.find((h) => h.grant === grant)?.handoffs.acked, 1);
    return { installation: key, grant, lane, ...receipt };
  } finally {
    await conn.close();
  }
}
