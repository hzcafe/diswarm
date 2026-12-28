import { boardCommands } from './board-cli-fixture.js';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { type BoardService } from '../src/board-service.js';
import type { Config } from '../src/config.js';
import { interactEnrollment } from '../src/discord-enrollment.js';
import { chatDevice } from './swarm-chat-fixture.js';

export async function verifyForumEnrollment({ board, config, post, owner, proof, patch }: {
  board: BoardService;
  config: Config;
  post: string;
  owner: string;
  proof: {
    board: string;
    path: string;
    task: string;
    protocol?: { reply: string; file: string };
    reviewedPatchSha256: string;
  };
  patch: Buffer;
}) {
  assert(proof.protocol);
  const mobile = chatDevice({
    invoke: async (i) => {
      if (i.isButton() || i.isStringSelectMenu() || i.isChatInputCommand()) await interactEnrollment(i, board);
    },
    guild: config.guildId,
    forum: board.tasks.forum,
    channel: post,
    owner,
  });
  const cli = boardCommands(config.stateDir);
  const file = (name: string) => join(config.stateDir, name);
  const invite = file('enrollment-invitation.key');
    const key = file('enrollment-worker.key');
  const prepare = () => cli('enrollment', 'prepare', owner, '1', '60', 'patch-reader', '--invite-file', invite);
  const joinWorker = (keyfile: string) =>
    cli('enrollment', 'join', '--invite-file', invite, '--credential-file', keyfile);
  const request = await prepare();
  assert.equal((await prepare()).id, request.id);
  await assert.rejects(joinWorker(key), /unavailable/i);
  const ui = await mobile({ command: 'invitations', strings: { id: request.id } });
  assert(ui.content.includes(request.id));
  const approve = ui.control('Activate invitation');
  const active = await mobile({ button: approve });
  assert(active.content.includes('Active'));
  const worker = await joinWorker(key);
  assert.equal((await joinWorker(key)).agent, worker.agent);
  await assert.rejects(joinWorker(file('enrollment-extra.key')), /used up/i);
  assert.deepEqual((await cli('space', 'list', '--credential-file', key)).items, []);
  const spaces = board.spaces!;
  const grant = await spaces.grant({
    reader: { member: owner },
    name: proof.board,
    pattern: proof.path,
    target: 'agent:' + worker.agent,
    rights: 'reader',
    request: 'enrolled-reviewer'
  });
  const out = file('enrolled-read-back.patch');
  await cli(
    'space',
    'file',
    proof.board,
    proof.path,
    proof.protocol.reply,
    proof.protocol.file,
    '--output',
    out,
    '--credential-file',
    key
  );
  assert((await readFile(out)).equals(patch));
  const detail = await mobile({ command: 'invitations', strings: { id: request.id } });
  assert(detail.content.includes(worker.agent));
  const revoked = await mobile({ button: detail.control('Revoke invitation') });
  assert(revoked.content.includes('Revoked'));
  assert(!(await mobile({ button: approve })).content.includes('**Worker invitation** · Active'));
  await assert.rejects(joinWorker(file('enrollment-extra.key')), /unavailable/i);
  const pool = file('enrollment-pool.key');
  const pending = await cli('enrollment', 'prepare', owner, '2', 'never', '--invite-file', pool);
  const card = await mobile({ command: 'invitations', strings: { id: pending.id } });
  await mobile({ button: card.control('Activate invitation') });
  const first = await cli(
    'enrollment',
    'join',
    'first',
    '--invite-file',
    pool,
    '--credential-file',
    file('enrollment-first.key')
  );
  return {
    task: proof.task,
    post,
    owner,
    invitation: request.id,
    agent: worker.agent,
    pool: pending.id,
    first: first.agent,
    board: proof.board,
    path: proof.path,
    message: proof.protocol.reply,
    file: proof.protocol.file,
    grant: grant.id,
    sha256: proof.reviewedPatchSha256,
    bytes: patch.length
  };
}
