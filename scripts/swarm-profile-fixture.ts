import { boardCommands, credentialCommands } from './board-cli-fixture.js';
import { downloadBoardAttachment } from '../src/inbound-media.js';
import { openBoardConnection } from '../src/board-connect.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Routes, type REST, type APIMessage } from 'discord.js';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Config } from '../src/config.js';
import type { BoardService } from '../src/board-service.js';
import { interactProfile } from '../src/discord-profiles.js';
import { interactSearch } from '../src/discord-search.js';
import { interactSpaces } from '../src/discord-spaces.js';
import { chatDevice } from './swarm-chat-fixture.js';

export const profilePhone = ({ board, config, channel, member, fetchPicture = downloadBoardAttachment }: {
  board: () => BoardService;
  config: Config;
  channel: string;
  member: string;
  fetchPicture?: typeof downloadBoardAttachment;
}) =>
  chatDevice({
    invoke: async (input) => {
      if ((input.isButton() || input.isModalSubmit()) && input.customId.startsWith('dx:profile:'))
        {return interactProfile(input, board(), fetchPicture);}
      if (
        (input.isButton() && input.customId.startsWith('dx:search:')) ||
        (input.isChatInputCommand() && input.options.getSubcommand() === 'directory')
      )
        {return interactSearch(input, board());}
      return interactSpaces(input, board(), config);
    },
    guild: config.guildId,
    forum: config.boardForumId!,
    channel,
    owner: member,
  });

export async function rosterProfile(
  phone: ReturnType<typeof profilePhone>,
  board: string,
  path: string,
  actor: string
) {
  const lane = await phone({ command: 'space', strings: { board, path } });
  const info = await phone({ button: lane.control('Channel info') });
  const roster = await phone({ button: info.control('Members') });
  const menu = roster.controls.find((c: { placeholder?: string }) => c.placeholder === 'Open participant profile');
  const option = menu?.options!.find((o: { label: string }) => o.label === actor);
  assert(option, 'Participant missing from the roster');
  return phone({ select: menu!.custom_id, values: [option.value] });
}

export async function verifyForumProfiles({ board, config, viewer, proof, patch, owner, rest }: {
  board: BoardService;
  config: Config;
  viewer: string;
  proof: {
    task: string;
    channel: string;
    board: string;
    path: string;
    agent: string;
    reviewedPatchSha256: string;
    protocol?: { reply: string; file: string };
  };
  patch: Buffer;
  owner: string;
  rest: REST;
}) {
  assert(proof.protocol);
  const founder = { member: owner };
    const spaces = board.spaces!;
    const target = 'agent:' + proof.agent;
    const key = join(config.stateDir, 'replacement-agent.key');
    const hidden = 'private/profile-notes';
  const worker = credentialCommands(boardCommands(config.stateDir), key);
  const guest = profilePhone({ board: () => board, config, channel: proof.channel, member: viewer });
    const admin = profilePhone({ board: () => board, config, channel: proof.channel, member: owner });
  const access = await spaces.grant({ reader: founder, name: proof.board, pattern: proof.path, target, rights: 'writer', request: 'profile-patch' });
  await spaces.channel({ reader: founder, name: proof.board, path: hidden, privateChannel: true, request: 'profile-notes' });
  const secret = await spaces.grant({ reader: founder, name: proof.board, pattern: hidden, target, rights: 'writer', request: 'profile-notes-grant' });
  const limited = await spaces.grant({
    reader: founder,
    name: proof.board,
    pattern: proof.path,
    target: 'discord:' + viewer,
    rights: 'reader',
    request: 'profile-reader'
  });
  const via = 'pilot-reviewer';
  const connection = await openBoardConnection(config.stateDir, proof.board, hidden, key);
  try {
    const sent = await fetch(connection.url + '/messages', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + connection.token,
        'content-type': 'application/json',
        'x-board-profile': via
      },
      body: JSON.stringify({ channel: hidden, text: 'Private counting fixture.', id: 'profile-attribution' })
    });
    assert(sent.ok, 'Native Board did not accept the attributed message.');
  } finally {
    await connection.close();
  }

  const changes = await worker(
    'runtime',
    'set',
    JSON.stringify({ harness: 'pilot fixture', model: 'declared-model', tools: ['bun'] }),
    '--request-id',
    'profile-description'
  );
  const privateCard = await rosterProfile(guest, proof.board, proof.path, target);
  const details = await guest({ button: privateCard.control('Download details') });
  const partial = JSON.parse(details.files[0]!.attachment.toString());
  assert.equal(partial.runtime.fields.model, 'declared-model');
  assert.deepEqual(
    partial.activity.channels.map((r: { channel: string }) => r.channel),
    [proof.path]
  );
  assert(!privateCard.controls.some((b: { label?: string }) => b.label === 'Edit runtime'));
  const full = await worker('space', 'profile', proof.board, 'me');
  assert.equal(full.activity.count, partial.activity.count + 1);
  assert.deepEqual(full.activity.via, [{ profile: via, count: 1 }]);
  assert.deepEqual(partial.activity.via, []);
  assert.equal(
    full.activity.daily.reduce((n: number, r: { count: number }) => n + r.count, 0),
    full.activity.count
  );
  const ownerCard = await rosterProfile(admin, proof.board, proof.path, target);
  const modal = await admin({ button: ownerCard.control('Edit runtime') });
  const cleared = await admin({ submit: modal.modal!.custom_id, body: 'null' });
  assert(cleared.embeds[0] && !cleared.embeds[0].description!.includes('declared-model'));
  const replay = await worker(
    'runtime',
    'set',
    JSON.stringify({ harness: 'pilot fixture', model: 'declared-model', tools: ['bun'] }),
    '--request-id',
    'profile-description'
  );
  assert.equal(replay.appliedRevision, changes.appliedRevision);
  assert.equal((await worker('space', 'profile', proof.board, 'me')).runtime, null);
  await worker(
    'runtime',
    'set',
    JSON.stringify({ harness: 'pilot fixture', version: 'verified-transport-only' })
  );
  const output = join(config.stateDir, 'profile-reviewed.patch');
  await worker(
    'space',
    'file',
    proof.board,
    proof.path,
    proof.protocol.reply,
    proof.protocol.file,
    '--output',
    output
  );
  assert((await readFile(output)).equals(patch));
  const first = privateCard.files[0]!.attachment;
  const seed = 47021;
  await worker('picture', 'pattern', String(seed));
  const patterned = await admin({ button: ownerCard.control('Refresh') });
  const second = patterned.files[0]!.attachment;
  assert(!first.equals(second));
  // Only these two disposable generated patterns are sent to the authorized task post.
  const posted = (await rest.post(Routes.channelMessages(proof.channel), {
    body: {
      content: 'Profile picture pilot · generated test images',
      allowed_mentions: { parse: [] },
      embeds: [{ thumbnail: { url: 'attachment://second.png' } }]
    },
    files: [
      { name: 'first.png', data: first },
      { name: 'second.png', data: second }
    ]
  })) as APIMessage;
  const delivered = (await rest.get(Routes.channelMessage(proof.channel, posted.id))) as APIMessage;
  assert.equal(delivered.channel_id, proof.channel);
  assert(delivered.embeds[0]?.thumbnail?.url);
  const file = delivered.attachments.find((a) => a.filename === 'first.png');
  assert(file?.content_type && file.size === first.length);
  const modalPicture = await admin({ button: patterned.control('Change picture') });
  const uploaded = await admin({
    submit: modalPicture.modal!.custom_id,
    upload: {
      name: file.filename,
      url: file.url,
      size: file.size,
      contentType: file.content_type
    },
    fields: { pattern: '' }
  });
  assert(uploaded.files[0]!.attachment.equals(first));
  const uploadPath = join(config.stateDir, 'pilot-replacement.png');
  await writeFile(uploadPath, second, { flag: 'wx', mode: 0o600 });
  const replace = await worker('picture', 'set', '--file', uploadPath, '--request-id', 'picture-replacement');
  const replaced = await guest({ button: privateCard.control('Refresh') });
  assert(replaced.files[0]!.attachment.equals(second));
  const stale = await admin({ submit: modalPicture.modal!.custom_id, fields: { pattern: 'remove' } });
  assert.match(stale.content, /changed/i);
  const saved = join(config.stateDir, 'profile-picture.png');
  const pictureDownload = await worker('space', 'picture', proof.board, 'me', '--output', saved);
  assert((await readFile(saved)).equals(second));
  const pictureHash = createHash('sha256').update(second).digest('hex');
  assert.equal(pictureDownload.sha256, pictureHash);
  const asUpload = await worker('space', 'profile', proof.board, 'me');
  assert.equal(asUpload.picture.source, 'upload');
  assert.equal(asUpload.picture.sha256, pictureHash);
  await worker('picture', 'remove');
  const removed = await worker('space', 'profile', proof.board, 'me');
  assert.equal(removed.picture.source, 'pattern');
  assert.equal(removed.picture.seed, seed);
  assert.equal(
    (await worker('picture', 'set', '--file', uploadPath, '--request-id', 'picture-replacement'))
      .appliedRevision,
    replace.appliedRevision
  );
  assert.equal((await worker('space', 'profile', proof.board, 'me')).picture.source, 'pattern');
  await worker('picture', 'set', '--file', uploadPath, '--request-id', 'stored-picture');
  const latest = await worker('space', 'profile', proof.board, 'me');
  assert.equal(latest.actor, target);
  assert.deepEqual(latest.activity, full.activity);
  const picture = {
    message: posted.id,
    sha256: pictureHash,
    seed,
    revision: latest.picture.revision,
    firstUpload: file.id
  };
  const forumCard = await admin({ command: 'directory', strings: { profile: target } });
  assert(forumCard.embeds[0]?.description!.includes(proof.agent));
  const forumData = JSON.parse(
    (await admin({ button: forumCard.control('Download details') })).files[0]!.attachment.toString()
  );
  assert(!forumData.activity.channels.some((r: { channel: string }) => r.channel === hidden || r.channel === proof.path));
  await spaces.revoke({ reader: founder, name: proof.board, id: limited.id, request: 'profile-withdraw-reader' });
  const closed = await guest({ button: privateCard.control('Download details') });
  assert.equal(closed.files.length, 0);
  assert.equal(closed.embeds.length, 0);
  assert.match(closed.content, /unavailable/i);
  await spaces.revoke({ reader: founder, name: proof.board, id: secret.id, request: 'profile-withdraw-private' });
  await spaces.revoke({ reader: founder, name: proof.board, id: access.id, request: 'profile-withdraw-worker' });
  return {
    task: proof.task,
    post: proof.channel,
    board: proof.board,
    path: proof.path,
    hidden,
    agent: proof.agent,
    owner,
    viewer,
    via,
    picture,
    partial: partial.activity.count,
    full: full.activity.count,
    forumCount: forumData.activity.count,
    bytes: patch.length,
    sha256: proof.reviewedPatchSha256,
    file: proof.protocol.file,
    message: proof.protocol.reply
  };
}
