import { boardCommands, credentialCommands } from './board-cli-fixture.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { REST } from 'discord.js';
import { openBoardConnection } from '../src/board-connect.js';
import { type BoardService } from '../src/board-service.js';
import type { Config } from '../src/config.js';
import { interactSpaces } from '../src/discord-spaces.js';
import type { Store } from '../src/store.js';
import { chatDevice, verifyPrivateForumBodies } from './swarm-chat-fixture.js';

export async function verifyForumChannelArchive({ board, store, config, rest, post, owner, name, task, agent, patch, delaySeconds = 45 }: {
  board: BoardService;
  store: Store;
  config: Config;
  rest: REST;
  post: string;
  owner: string;
  name: string;
  task: string;
  agent: string;
  patch: Uint8Array;
  delaySeconds?: number;
}) {
  const viewer = { member: owner };
    const spaces = board.spaces!;
    const lane = 'archive/review-' + task.slice(0, 8);
  const phone = chatDevice({ invoke: (i) => interactSpaces(i, board, config), guild: config.guildId, forum: config.boardForumId!, channel: post, owner });
  const open = () => phone({ command: 'space', strings: { board: name, path: lane } });
  const details = async () => phone({ button: (await open()).control('Channel info') });
  const key = join(config.stateDir, 'replacement-agent.key');
  const cli = credentialCommands(boardCommands(config.stateDir), key, 'space');
  await spaces.channel({ reader: viewer, name, path: lane, privateChannel: true, request: 'archive-lane' });
  const grant = await spaces.grant({ reader: viewer, name, pattern: lane, target: 'agent:' + agent, rights: 'writer', request: 'archive-fx-writer' });
  const socket = await openBoardConnection(config.stateDir, name, lane, key);
  const headers = { authorization: 'Bearer ' + socket.token };
  const sdk = (route: string, data?: unknown) =>
    fetch(socket.url + route, {
      headers: { ...headers, 'content-type': 'application/json' },
      method: data === undefined ? 'GET' : 'POST',
      body: data === undefined ? undefined : JSON.stringify(data)
    });
  const marker = 'Private archive exercise ' + task;
    const sha256 = createHash('sha256').update(patch).digest('hex');
  try {
    const uploaded = await fetch(socket.url + '/attachments', {
      method: 'POST',
      headers: { ...headers, 'x-board-filename': 'archive-review.patch' },
      body: Buffer.from(patch)
    });
    assert(uploaded.ok);
    const file = (await uploaded.json()).attachment.id;
    const body = { channel: lane, id: 'archive-' + task, text: marker, attachments: [file], noSync: true };
    const before = await sdk('/messages', body);
    assert(before.ok);
    const message = (await before.json()).message.id;
    assert.equal((await cli('channel-info', name, lane)).canArchive, false);
    await assert.rejects(cli('archive', name, lane, '0', '--request-id', 'unrelated-archive'), /unavailable/);
    const info = await details();
    assert(info.content.includes('Created by discord:' + owner));
    const preview = await phone({ button: info.control('Archive channel') });
    assert(preview.content.includes('pending send'));
    const due = await sdk('/schedules', {
      channel: lane,
      text: marker + ' timer',
      in: delaySeconds + 's',
      noSync: true
    });
    assert(due.ok);
    const scheduled = (await due.json()).schedule.id;
    const confirmed = await phone({ button: preview.control('Confirm archive') });
    assert(confirmed.content.includes('Archived · Read-only') && confirmed.content.includes('Revision 1'));
    const oldControl = await phone({ button: preview.control('Confirm archive') });
    assert(oldControl.content.includes('state changed'));
    const archived = await open();
    assert(archived.content.includes('Archived') && !archived.controls.some((b: { label?: string }) => b.label === 'Write'));
    assert.equal((await sdk('/messages', { channel: lane, text: marker + ' blocked' })).status, 409);
    assert.equal((await sdk('/messages/' + message + '/delete', {})).status, 409);
    const newId = await sdk('/messages', { ...body, id: 'new-' + task });
    assert.equal(newId.status, 422);
    assert((await newId.text()).includes('archived'));
    assert.equal(
      (await fetch(socket.url + '/attachments', { method: 'POST', headers, body: 'unpublished' })).status,
      409
    );
    const retry = await sdk('/messages', body);
    assert(retry.ok);
    assert.equal((await retry.json()).message.id, message);
    const downloaded = await sdk('/attachments/' + file);
    assert(downloaded.ok);
    assert.equal(
      createHash('sha256')
        .update(new Uint8Array(await downloaded.arrayBuffer()))
        .digest('hex'),
      sha256
    );
    const flat = await phone({ command: 'space', strings: { board: name } });
    const groups = await phone({ button: flat.control('My channels') });
    const hidden = await phone({ button: groups.control('Hide archived') });
    assert(!hidden.content.includes(lane));
    const shown = await phone({ button: hidden.control('Show archived') });
    assert(shown.content.includes('Archived'));
    let send;
    const end = Date.now() + (delaySeconds + 45) * 1000;
    for (;;) {
      const list = await sdk('/schedules?all=1');
      assert(list.ok);
      send = (await list.json()).schedules.find((s: { id: unknown }) => s.id === scheduled);
      if (send?.state !== 'pending') break;
      assert(Date.now() < end, 'The due schedule failed to settle.');
      await Bun.sleep(Math.min(delaySeconds * 100, 1500));
    }
    assert.equal(send?.canceled?.reason, 'dropped');
    assert.equal(send.sent, 0);
    const reopen = await phone({ button: confirmed.control('Reopen channel') });
    const reopened = await phone({ button: reopen.control('Confirm reopen') });
    assert(reopened.content.includes('Revision 2'));
    const normal = await sdk('/messages', { channel: lane, text: marker + ' after reopen', noSync: true });
    assert(normal.ok);
    const followup = (await normal.json()).message.id;
    const again = await phone({ button: reopened.control('Archive channel') });
    assert((await phone({ button: again.control('Confirm archive') })).content.includes('Revision 3'));
    await spaces.revoke({ reader: viewer, name, id: grant.id, request: 'withdraw-archive-writer' });
    assert.equal((await sdk('/attachments/' + file)).status, 404);
    assert(!JSON.stringify(board.tasks.events(0, task)).includes(marker));
    assert.equal(
      store.db.query<{ n: number }, [string]>('SELECT count(*) AS n FROM outbox WHERE instr(payload,?)').get(marker)!.n,
      0
    );
    const checkedPosts = await verifyPrivateForumBodies(rest, post, [marker]);
    return {
      task,
      post,
      board: name,
      lane,
      message,
      followup,
      file,
      bytes: patch.byteLength,
      sha256,
      schedule: scheduled,
      reason: send.canceled.reason,
      revision: 3,
      checkedPosts
    };
  } finally {
    await socket.close();
  }
}
