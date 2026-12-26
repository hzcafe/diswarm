import { boardCommands } from './board-cli-fixture.js';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Config } from '../src/config.js';
import { type BoardService } from '../src/board-service.js';
import { interactEnrollment } from '../src/discord-enrollment.js';
import { openBoardConnection } from '../src/board-connect.js';
import { chatDevice } from './swarm-chat-fixture.js';

export function invitationPhone({ board, guild, forum, post, member }: {
  board: () => BoardService;
  guild: string;
  forum: string;
  post: string;
  member: string;
}) {
  return chatDevice({
    invoke: async (i) => {
      if (i.isButton() || i.isStringSelectMenu() || i.isChatInputCommand()) await interactEnrollment(i, board());
    },
    guild,
    forum,
    channel: post,
    owner: member,
  });
}
export async function chooseStartingChannel(
  phone: ReturnType<typeof invitationPhone>,
  { id, board, path, rights }: { id: string; board: string; path: string; rights: 'read' | 'write' }
) {
  const pick = async (card: Awaited<ReturnType<typeof phone>>, label: string, option: string) => {
    const menu = card.controls.find((c: { placeholder?: string }) => c.placeholder === label);
    const item = menu?.options!.find((o: { label: string }) => o.label === option);
    assert(item, 'Missing ' + option + ' in ' + label + ' ' + JSON.stringify(card.embeds));
    return phone({ select: card.control(label), values: [item.value] });
  };
  const home = await phone({ command: 'invitations', strings: { id } });
  const selected = await phone({ button: home.control('Starting channels') });
  const boards = await phone({ button: selected.control('Choose channels') });
  const paths = await pick(boards, 'Named Boards', board);
  const access = await pick(paths, 'Choose a channel', path);
  const edited = await phone({ button: access.control(rights === 'read' ? 'Invite to read' : 'Invite to write') });
  assert(edited.embeds[0]?.description!.includes(path));
  return edited;
}

export async function verifyStartingChannels({ board, config, post, manager, member, proof, patch }: {
  board: BoardService;
  config: Config;
  post: string;
  manager: string;
  member: string;
  proof: {
    task: string;
    board: string;
    path: string;
    protocol?: { reply: string; file: string };
    reviewedPatchSha256: string;
  };
  patch: Buffer;
}) {
  assert(proof.protocol);
  const phone = invitationPhone({ board: () => board, guild: config.guildId, forum: board.tasks.forum, post, member });
  const cli = boardCommands(config.stateDir);
  const file = (name: string) => join(config.stateDir, name);
  const invite = file('starting-invite.key');
    const key = file('starting-worker.key');
    const next = file('starting-second.key');
  const spaces = board.spaces!;
    const secondBoard = 'studio';
    const notes = 'work/notes';
    const hidden = 'work/private';
  const founder = { member: manager };
    const target = 'discord:' + member;
  await spaces.create(founder, secondBoard);
  await spaces.channel({ reader: founder, name: secondBoard, path: notes, privateChannel: false, request: 'notes' });
  await spaces.channel({ reader: founder, name: secondBoard, path: hidden, privateChannel: true, request: 'private' });
  let n = 0;
  const guest = async (
    name: string,
    action: 'restrict' | 'invite-read' | 'invite-write' | 'withdraw',
    path = ''
  ) => {
    const { panel } = await spaces.guestAccess({ member: manager, input: name, target, action, path });
    await spaces.guestAccess({ member: manager, input: name, target, action, path, confirmation: { panel: panel!, request: 'setup-' + ++n } });
  };
  await guest(proof.board, 'restrict');
  await guest(proof.board, 'invite-read', proof.path);
  await guest(secondBoard, 'restrict');
  await guest(secondBoard, 'invite-write', notes);
  const draft = await cli('enrollment', 'prepare', member, '3', 'never', '--invite-file', invite);
  const prior = await phone({ command: 'invitations', strings: { id: draft.id } });
  await chooseStartingChannel(phone, { id: draft.id, board: proof.board, path: proof.path, rights: 'read' });
  await chooseStartingChannel(phone, { id: draft.id, board: secondBoard, path: notes, rights: 'write' });
  assert((await phone({ button: prior.control('Activate invitation') })).content.includes('changed'));
  const prepared = await phone({ command: 'invitations', strings: { id: draft.id } });
  assert((await phone({ button: prepared.control('Activate invitation') })).content.includes('Active'));
  const worker = (k: string, ...args: string[]) => cli('space', ...args, '--credential-file', k);
  const enroll = (k: string, name: string) =>
    cli('enrollment', 'join', name, '--invite-file', invite, '--credential-file', k);
  await guest(proof.board, 'withdraw', proof.path);
  await assert.rejects(enroll(key, 'first'), /unavailable/i);
  assert.equal((await board.enrollmentInvites.inspect(manager, draft.id)).used, 0);
  assert(!board.agentAccess.enrollment((await readFile(key, 'utf8')).trim(), 'worker'));
  await guest(proof.board, 'invite-read', proof.path);
  const first = await enroll(key, 'first');
  assert.deepEqual((await worker(key, 'channels', proof.board)).items, [proof.path]);
  assert.deepEqual((await worker(key, 'channels', secondBoard)).items, [notes]);
  await worker(
    key,
    'file',
    proof.board,
    proof.path,
    proof.protocol.reply,
    proof.protocol.file,
    '--output',
    file('starting-read-back.patch')
  );
  assert((await readFile(file('starting-read-back.patch'))).equals(patch));
  await assert.rejects(worker(key, 'post', proof.board, proof.path, 'unauthorized write'), /unavailable/i);
  await worker(key, 'post', secondBoard, notes, 'Verified ' + proof.reviewedPatchSha256);
  await assert.rejects(worker(key, 'history', secondBoard, hidden), /unavailable/i);
  const bridge = await openBoardConnection(config.stateDir, proof.board, proof.path, key);
  try {
    await guest(proof.board, 'withdraw', proof.path);
    assert(!(await fetch(bridge.url + '/me', { headers: { authorization: 'Bearer ' + bridge.token } })).ok);
    assert.equal((await enroll(key, 'first')).agent, first.agent);
    await guest(proof.board, 'invite-read', proof.path);
    assert(!(await fetch(bridge.url + '/me', { headers: { authorization: 'Bearer ' + bridge.token } })).ok);
  } finally {
    await bridge.close();
  }
  const another = await enroll(next, 'second');
  await worker(
    next,
    'file',
    proof.board,
    proof.path,
    proof.protocol.reply,
    proof.protocol.file,
    '--output',
    file('starting-second.patch')
  );
  assert((await readFile(file('starting-second.patch'))).equals(patch));
  assert.equal((await board.enrollmentInvites.inspect(member, draft.id)).used, 2);
  return {
    task: proof.task,
    post,
    owner: member,
    id: draft.id,
    first: first.agent,
    second: another.agent,
    board: proof.board,
    path: proof.path,
    secondBoard,
    notes,
    hidden,
    message: proof.protocol.reply,
    file: proof.protocol.file,
    sha256: proof.reviewedPatchSha256,
    bytes: patch.length
  };
}
