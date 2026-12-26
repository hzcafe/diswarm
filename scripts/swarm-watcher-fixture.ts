import assert from 'node:assert/strict';
import { boardCli, type BoardService } from '../src/board-service.js';
import { openBoardConnection } from '../src/board-connect.js';
import { interactSpaces } from '../src/discord-spaces.js';
import type { Config } from '../src/config.js';
import { chatDevice } from './swarm-chat-fixture.js';

export async function verifyForumWatchers({ board, config, channel, owner, agent, key, name, task, sha256 }: {
  board: BoardService;
  config: Config;
  channel: string;
  owner: string;
  agent: string;
  key: string;
  name: string;
  task: string;
  sha256: string;
}) {
  const lane = 'automation/watchers';
    const member = { member: owner };
    const marker = 'Private watcher review ' + task + ' ' + sha256;
  const spaces = board.spaces!;
    const phone = chatDevice({ invoke: (i) => interactSpaces(i, board, config), guild: config.guildId, forum: config.boardForumId!, channel, owner });
  await spaces.channel({ reader: member, name, path: lane, privateChannel: true, request: 'watch-channel' });
  const grant = await spaces.grant({ reader: member, name, pattern: lane, target: 'agent:' + agent, rights: 'writer', request: 'watch-reader' });
  const client = await openBoardConnection(config.stateDir, name, lane, key);
  const controls = [];
  const watchers = async () => {
    const view = await phone({ command: 'space', strings: { board: name, path: lane } });
    return phone({ button: view.control('Watchers') });
  };
  try {
    for (const id of ['author', 'reviewer']) {
      const home = await watchers();
      const form = await phone({ button: home.control('Add watcher') });
      const preview = await phone({
        submit: form.modal!.custom_id,
        fields: { id, event: 'message.posted', reply: id + ' checked the review' }
      });
      assert(JSON.stringify(preview.embeds).includes('Board only'));
      const confirmation = preview.control('Enable watcher');
      const active = await phone({ button: confirmation });
      assert(active.content.includes('active'));
      const again = await phone({ button: confirmation });
      assert(again.content.includes('active'));
      controls.push(active.control('Stop watcher'));
    }
    const { id: source } = JSON.parse(
      await boardCli(config.stateDir, [
        'space',
        'post',
        name,
        lane,
        marker,
        '--credential-file',
        key,
        '--request-id',
        'reviewed-source'
      ])
    );
    const generations = (await spaces.listWatchers({ reader: member, name, path: lane })).items.map((w) => w.generation);
    assert.equal(generations.length, 2);
    const deadline = Date.now() + 360_000;
    const settle = async (gen: (typeof generations)[number]) => {
      for (;;) {
        const w = await spaces.inspectWatcher({ reader: member, name, path: lane, gen });
        if (w.effects.some((e) => e.state === 'cycle' && e.acked)) return;
        if (Date.now() > deadline)
          {throw new Error('Watcher effects did not settle in time: ' + w.state + ' ' + (w.detail ?? ''));}
        await Bun.sleep(1000);
      }
    };
    for (const gen of generations) await settle(gen);
    const feed = await fetch(client.url + '/messages?channel=' + lane, {
      headers: { authorization: 'Bearer ' + client.token }
    });
    assert(feed.ok);
    const { messages } = await feed.json();
    assert.equal(messages.length, 5);
    assert.equal(messages.filter((m: { re?: unknown; noSync?: boolean }) => m.re === source && m.noSync).length, 4);
    const effects = (
      await Promise.all(generations.map((gen) => spaces.inspectWatcher({ reader: member, name, path: lane, gen })))
    ).flatMap((w) => w.effects);
    const emitted = effects.filter((e) => e.state === 'sent' && e.acked);
    assert.equal(emitted.length, 4);
    assert.equal(new Set(emitted.map((e) => e.message)).size, 4);
    assert.equal(new Set(emitted.map((e) => e.origin)).size, 1);
    for (const stop of controls) {
      const preview = await phone({ button: stop });
      const stopped = await phone({ button: preview.control('Confirm stop') });
      assert(stopped.content.includes('stopped'));
    }
    return {
      task,
      sha256,
      lane,
      source,
      generations,
      replies: emitted.map((e) => e.message),
      cycles: effects.filter((e) => e.state === 'cycle' && e.acked).length,
      origin: emitted[0]!.origin
    };
  } finally {
    await client.close();
    await spaces.revoke({ reader: member, name, id: grant.id, request: 'withdraw-watcher-reader' });
  }
}
