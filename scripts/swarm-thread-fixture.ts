import { boardCommands, credentialCommands } from './board-cli-fixture.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { REST } from 'discord.js';
import type { Config } from '../src/config.js';
import type { BoardService } from '../src/board-service.js';
import { profilePhone } from './swarm-profile-fixture.js';
import { verifyPrivateForumBodies } from './swarm-chat-fixture.js';

export async function verifyForumThread({ board, config, rest, owner, guest, proof }: {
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
    evidence: string;
    reviewedPatchSha256: string;
    protocol?: { reply: string; file: string };
  };
}) {
  assert(proof.protocol);
  const { task, channel, board: name, path, agent, evidence, protocol } = proof;
  const spaces = board.spaces!;
    const actor = 'agent:' + agent;
  const cli = credentialCommands(boardCommands(config.stateDir), join(config.stateDir, 'replacement-agent.key'), 'space');
  const grant = await spaces.grant({ reader: { member: owner }, name, pattern: path, target: actor, rights: 'writer', request: 'thread-worker' });
  const guestGrant = await spaces.grant({
    reader: { member: owner },
    name,
    pattern: path,
    target: 'discord:' + guest,
    rights: 'writer',
    request: 'thread-guest'
  });
  const phone = (member: string) => profilePhone({ board: () => board, config, channel, member });
  const openFileDiscussion = async (member: string) => {
    const device = phone(member);
    const page = await device({ command: 'space', strings: { board: name, path } });
    const choices = page.controls.find((c: { placeholder?: string }) => c.placeholder === 'Open a message');
    const option = choices!.options!.find((o: { label: string }) => o.label.startsWith(protocol.reply + ' ·'));
    assert(option);
    const source = await device({ select: page.control('Open a message'), values: [option.value] });
    const discussion = await device({ button: source.control('Open thread') });
    assert(discussion.content.includes('Thread #' + evidence));
    return device({ button: discussion.control('Reply to #' + protocol.reply) });
  };
  const guestForm = await openFileDiscussion(guest);
  const ownerForm = await openFileDiscussion(owner);
  const body = 'Checked the attached patch for ' + task;
  const input = {
    submit: ownerForm.modal!.custom_id,
    fields: { body },
    selectedFields: { as: ['self'] },
    id: 'thread-mobile-proof'
  };
  const ownerDevice = phone(owner);
  const mobile = await ownerDevice(input);
  assert.equal(mobile.embeds[0]!.description, body);
  await ownerDevice(input);
  const first = await cli('thread', name, path, protocol.reply);
  const human = first.items.find((r: { text: string }) => r.text === body);
  assert.equal(human.replyTo, protocol.reply);
  const args = [
    'reply',
    name,
    path,
    human.id,
    body + ' worker',
    '--as',
    'reviewer',
    '--request-id',
    'thread-worker-proof'
  ];
  const worker = await cli(...args);
  assert.equal((await cli(...args)).id, worker.id);
  assert.deepEqual([worker.thread, worker.replyTo], [evidence, human.id]);
  const view = await cli('thread', name, path, worker.id);
  assert.equal(view.root.id, evidence);
  assert.deepEqual(
    view.items.map((m: { id: string }) => m.id),
    [protocol.reply, human.id, worker.id]
  );
  assert.equal(view.replies, 3);
  assert.equal(view.participants, 2);
  const threads = await cli('threads', name, path);
  assert.equal(threads.items.find((i: { id: string }) => i.id === evidence)?.replies, 3);
  await spaces.revoke({ reader: { member: owner }, name, id: guestGrant.id, request: 'thread-withdraw-guest' });
  const denied = await phone(guest)({
    submit: guestForm.modal!.custom_id,
    fields: { body: 'Withdrawn ' + body },
    selectedFields: { as: ['self'] }
  });
  assert.match(denied.content, /unavailable/i);
  const target = join(config.stateDir, 'thread-reviewed.patch');
  await cli('file', name, path, protocol.reply, protocol.file, '--output', target);
  const bytes = await readFile(target);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), proof.reviewedPatchSha256);
  await spaces.revoke({ reader: { member: owner }, name, id: grant.id, request: 'thread-withdraw-worker' });
  await assert.rejects(cli('thread', name, path, worker.id), /unavailable/i);
  const checked = await verifyPrivateForumBodies(rest, channel, [body]);
  return {
    task,
    post: channel,
    board: name,
    path,
    agent,
    guest,
    root: evidence,
    reviewed: protocol.reply,
    file: protocol.file,
    human: human.id,
    worker: worker.id,
    body,
    bytes: bytes.length,
    patchSha256: proof.reviewedPatchSha256,
    checked
  };
}
