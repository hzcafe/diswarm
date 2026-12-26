import assert from 'node:assert/strict';
import { openBoardConnection } from '../src/board-connect.js';
import type { BoardService } from '../src/board-service.js';
import type { Config } from '../src/config.js';
import { interactSpaces } from '../src/discord-spaces.js';
import { chatDevice } from './swarm-chat-fixture.js';

export async function verifyForumPostingRules({ board, config, channel, owner, agent, keyFile, name, task, sha256 }: {
  board: BoardService;
  config: Config;
  channel: string;
  owner: string;
  agent: string;
  keyFile: string;
  name: string;
  task: string;
  sha256: string;
}) {
  const member = { member: owner };
    const lane = 'automation/posting-rules';
  const marker = 'Private rule review ' + task + ' ' + sha256;
  const phone = chatDevice({
    invoke: (i) => interactSpaces(i, board, config),
    guild: config.guildId,
    forum: config.boardForumId!,
    channel,
    owner,
  });
  await board.spaces!.channel({ reader: member, name, path: lane, privateChannel: true, request: 'rules-channel' });
  const writer = await board.spaces!.grant({ reader: member, name, pattern: lane, target: 'agent:' + agent, rights: 'writer', request: 'rules-writer' });
  const client = await openBoardConnection(config.stateDir, name, lane, keyFile);
  const request = async (path: string, body?: unknown) => {
    const response = await fetch(client.url + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: 'Bearer ' + client.token, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { status: response.status, data: await response.json() };
  };
  try {
    const channelView = await phone({ command: 'space', strings: { board: name, path: lane } });
    const start = await phone({ button: channelView.control('Posting rules') });
    const form = await phone({ button: start.control('Add or replace rule') });
    const preview = await phone({
      submit: form.modal!.custom_id,
      fields: {
        id: 'private-draft',
        source: 'all',
        action: 'reject',
        prefix: 'Draft:',
        value: 'Finish the draft before sharing.'
      }
    });
    const sample = await phone({ button: preview.control('Try a message') });
    const simulated = await phone({
      submit: sample.modal!.custom_id,
      fields: { source: 'api', kind: 'post', body: 'Draft: ' + marker }
    });
    assert(simulated.content.includes('Declined'));
    assert(JSON.stringify(simulated.embeds).includes('Finish the draft before sharing.'));
    const activation = await phone({ button: simulated.control('Apply this change') });
    assert(activation.content.includes('Saved revision 1'));
    const replay = await phone({ button: preview.control('Apply this change') });
    assert(replay.content.includes('Saved revision 1'));
    const denied = await request('/messages', { channel: lane, text: 'Draft: ' + marker });
    assert.equal(denied.status, 422);
    assert.equal(denied.data.error.message, 'Finish the draft before sharing.');
    const add = async (fields: Record<string, string>, expected: number) => {
      const current = await phone({ command: 'space', strings: { board: name, path: lane } });
      const home = await phone({ button: current.control('Posting rules') });
      const dialog = await phone({ button: home.control('Add or replace rule') });
      const check = await phone({ submit: dialog.modal!.custom_id, fields });
      const saved = await phone({ button: check.control('Apply this change') });
      assert(saved.content.includes('Saved revision ' + expected));
    };
    await add({ id: 'review-prefix', source: 'api', prefix: 'Reviewed:', action: 'strip' }, 2);
    await add(
      { id: 'review-label', source: 'api', prefix: 'Private rule review', action: 'label', value: 'stage=verified' },
      3
    );
    const sent = { channel: lane, text: 'Reviewed: ' + marker, id: 'approved-proof', noSync: true };
    const {
      data: { message },
      status
    } = await request('/messages', sent);
    assert.equal(status, 201);
    assert.equal(message.text, marker);
    assert.equal(message.labels.stage, 'verified');
    assert.equal((await request('/messages', sent)).data.message.id, message.id);
    assert.equal((await request('/messages/' + message.id + '/edit', { text: 'Draft: ' + marker })).status, 422);
    const history = (await request('/messages?channel=' + lane)).data.messages;
    assert.deepEqual(
      history.map((m: { id: string }) => m.id),
      [message.id]
    );
    assert.equal(history[0].text, marker);
    return {
      task,
      sha256,
      lane,
      message: message.id,
      revision: 3,
      author: message.by.actor,
      declined: denied.status,
      label: message.labels.stage
    };
  } finally {
    await client.close();
    await board.spaces!.revoke({ reader: member, name, id: writer.id, request: 'withdraw-rules-writer' });
  }
}
