import { boardCommands, credentialCommands } from './board-cli-fixture.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { APIEmbed, REST } from 'discord.js';
import { type BoardService } from '../src/board-service.js';
import type { Config } from '../src/config.js';
import { profilePhone } from './swarm-profile-fixture.js';
import { verifyPrivateForumBodies } from './swarm-chat-fixture.js';

export async function verifyForumComposer({ board, config, rest, owner, guest, proof }: {
  board: BoardService;
  config: Config;
  rest: REST;
  owner: string;
  guest: string;
  proof: {
    task: string;
    channel: string;
    board: string;
    path: string;
    agent: string;
    reviewedPatchSha256: string;
    protocol?: { reply: string; file: string };
  };
}) {
  assert(proof.protocol);
  const spaces = board.spaces!;
    const founder = { member: owner };
    const actor = 'agent:' + proof.agent;
    const human = 'discord:' + owner;
  const key = join(config.stateDir, 'replacement-agent.key');
  const cli = credentialCommands(boardCommands(config.stateDir), key, 'space');
  const user = profilePhone({ board: () => board, config, channel: proof.channel, member: owner });
    const viewer = profilePhone({ board: () => board, config, channel: proof.channel, member: guest });
  const lane = () => user({ command: 'space', strings: { board: proof.board, path: proof.path } });
  const grant = await spaces.grant({ reader: founder, name: proof.board, pattern: proof.path, target: actor, rights: 'writer', request: 'composer-worker' });
  const guestGrant = await spaces.grant({
    reader: founder,
    name: proof.board,
    pattern: proof.path,
    target: 'discord:' + guest,
    rights: 'writer',
    request: 'composer-guest'
  });
  const alias = 'pilot-editor';
    const url = 'https://cdn.discordapp.com/embed/avatars/0.png';
    const second = 'https://cdn.discordapp.com/embed/avatars/1.png';
  const body = 'Composer proof ' + proof.task;
  const form = await user({ button: (await lane()).control('Write') });
  const first = await user({
    submit: form.modal!.custom_id,
    fields: { body, name: alias, avatar: url },
    selectedFields: { as: ['custom'] },
    id: 'pilot-composer-human'
  });
  assert(
    first.embeds.some(
      (e: APIEmbed) =>
        e.description === body && e.author?.icon_url === url && e.author.name.includes(alias + ' via ' + human)
    )
  );
  const picker = await user({ button: first.control('Write') });
  const opts = picker.modal!.components.find((x: { component?: { custom_id: string } }) => x.component?.custom_id === 'as')!.component!.options;
  assert(opts!.some((o: { value: string }) => o.value === 'profile:' + alias));
  const selection = await user({
    submit: picker.modal!.custom_id,
    fields: { body: body + ' again' },
    selectedFields: { as: ['profile:' + alias] },
    id: 'pilot-composer-again'
  });
  assert(selection.embeds.some((e: APIEmbed) => e.description === body + ' again' && e.author?.icon_url === url));
  assert(!(await cli('profiles', proof.board, proof.path)).includes(alias));
  const posted = await cli(
    'post',
    proof.board,
    proof.path,
    body + ' worker',
    '--as',
    alias,
    '--avatar',
    second,
    '--request-id',
    'pilot-worker-profile'
  );
  const replay = await cli(
    'post',
    proof.board,
    proof.path,
    body + ' worker',
    '--as',
    alias,
    '--avatar',
    second,
    '--request-id',
    'pilot-worker-profile'
  );
  assert.equal(posted.id, replay.id);
  await assert.rejects(
    cli(
      'post',
      proof.board,
      proof.path,
      body + ' worker',
      '--as',
      'changed',
      '--request-id',
      'pilot-worker-profile'
    ),
    /different input/i
  );
  const read = await cli('message', proof.board, proof.path, posted.id);
  assert.equal(read.participant.actor, actor);
  assert.equal(read.participant.via, alias);
  assert.equal(read.participant.avatar, second);
  const privateForm = await viewer({
    button: (await viewer({ command: 'space', strings: { board: proof.board, path: proof.path } })).control(
      'Write'
    )
  });
  assert(
    !privateForm.modal!.components.some((c: { component?: { options?: Array<{ value: string }> } }) =>
      c.component?.options?.some((o) => o.value === 'profile:' + alias)
    )
  );
  await spaces.revoke({ reader: founder, name: proof.board, id: guestGrant.id, request: 'composer-withdraw-member' });
  const denied = await viewer({
    submit: privateForm.modal!.custom_id,
    fields: { body: 'Withdrawn ' + body, name: alias },
    selectedFields: { as: ['custom'] }
  });
  assert.match(denied.content, /unavailable/i);
  const protectedMessage = await cli('message', proof.board, proof.path, proof.protocol.reply);
  assert.equal(protectedMessage.participant.actor, actor);
  const file = join(config.stateDir, 'composer-reviewed.patch');
  await cli('file', proof.board, proof.path, proof.protocol.reply, proof.protocol.file, '--output', file);
  const bytes = await readFile(file);
    const digest = createHash('sha256').update(bytes).digest('hex');
  assert.equal(digest, proof.reviewedPatchSha256);
  await spaces.revoke({ reader: founder, name: proof.board, id: grant.id, request: 'composer-withdraw-worker' });
  await assert.rejects(cli('profiles', proof.board, proof.path), /unavailable/i);
  const checked = await verifyPrivateForumBodies(rest, proof.channel, [body]);
  return {
    task: proof.task,
    post: proof.channel,
    board: proof.board,
    path: proof.path,
    agent: proof.agent,
    owner,
    guest,
    alias,
    url,
    workerURL: second,
    body,
    workerMessage: posted.id,
    reviewedMessage: proof.protocol.reply,
    file: proof.protocol.file,
    patchSha256: digest,
    bytes: bytes.length,
    checked
  };
}
