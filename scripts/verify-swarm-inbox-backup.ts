import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { copyRegular, present } from '../src/board-backup.js';
import { BoardService } from '../src/board-service.js';
import { registryPath } from '../src/install.js';
import { Store } from '../src/store.js';

const [directory, binary] = process.argv.slice(2);
if (!directory || !binary) throw Error('Use verify-swarm-inbox-backup.ts STOPPED_PILOT_DIRECTORY STANDALONE_BINARY');
const pilot = resolve(directory),
  executable = resolve(binary);
const { task, forumReceipt: forum, decisionReceipt: receipt } = await Bun.file(join(pilot, 'result.json')).json();
assert(receipt.scripted && receipt.recoveredAfterLostAck && receipt.richEvidence.pages >= 2);
assert.deepEqual(receipt.richEvidence.sourceTasks, [task, 'chat']);
const details = JSON.parse(await readFile(join(pilot, 'decision-details.json'), 'utf8'));
const state = await mkdtemp(join(tmpdir(), 'dx-inbox-'));
try {
  const registry = registryPath(state);
  await copyRegular(join(pilot, 'board.sqlite'), registry);
  if (await present(join(pilot, 'board.sqlite-wal')))
    await copyRegular(join(pilot, 'board.sqlite-wal'), registry + '-wal');
  const cfg = join(state, 'diswarm.config.json');
  await writeFile(
    cfg,
    JSON.stringify({
      guildId: forum.guild,
      channelId: forum.post,
      boardForumId: forum.forum,
      stateDir: state,
      allowedUserIds: [receipt.owner],
      approverUserIds: [receipt.owner]
    })
  );
  const store = new Store(registry);
  const board = new BoardService(
    store,
    forum.forum,
    () => {},
    undefined,
    async (owner, channel) => owner === receipt.owner && [forum.post, forum.forum].includes(channel)
  );
  try {
    board.listen(state);
    async function read(...args: string[]) {
      const proc = Bun.spawn(
        [executable, 'board', ...args, '--credential-file', join(pilot, 'replacement-agent.key')],
        {
          cwd: state,
          env: { PATH: '/usr/bin:/bin', DISWARM_CONFIG: cfg },
          stdout: 'pipe',
          stderr: 'pipe'
        }
      );
      const [out, err, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited
      ]);
      if (code) throw Error(err.trim());
      return JSON.parse(out);
    }
    const decision = () => read('decision', task, 'receipt-source');
    const item = await decision();
    assert.equal(item.id, receipt.item);
    assert.equal(item.state, 'answered');
    assert.equal(item.answer.entry, receipt.entry);
    assert.equal(item.projected.message, receipt.message);
    assert.equal(item.description, details.description);
    assert.deepEqual(item.blocks, details.blocks);
    const [post, chat] = item.sources;
    assert.equal(post.task, task);
    assert.equal(post.message, receipt.anchor);
    assert(post.text?.trim());
    const chatMessage = (await read('chat-read')).items.find((m: { position: number }) => m.position === chat.seq);
    assert(chatMessage?.body);
    assert.equal(chat.text, chatMessage.body);
    const enrolled = (await board.chats.list(receipt.owner, 0)).items.find((a) => a.agent === receipt.rotatedAgent);
    assert(enrolled?.enabled);
    const disabled = await board.chats.toggle(
      receipt.owner,
      enrolled.agent,
      enrolled.generation,
      false,
      'restore-disable'
    );
    await assert.rejects(decision(), /unavailable/);
    await board.chats.toggle(receipt.owner, enrolled.agent, disabled.generation, true, 'restore-enable');
    await assert.rejects(decision(), /unavailable/);
    assert.equal(
      (await board.decisions.page(receipt.owner, { filter: 'archived', sort: 'latest', direction: 'desc', page: 0 }))
        .count,
      0
    );
    assert.equal(await board.decisions.canDeliver(receipt.owner, receipt.item, forum.post, receipt.anchor), false);
    console.log(
      JSON.stringify({
        task,
        item: item.id,
        blocks: item.blocks.length,
        sources: item.sources.length,
        recoveredAnswer: receipt.message,
        revokedSourceDenied: true,
        retiredQuestionHiddenAfterRegrant: true
      })
    );
  } finally {
    await board.close();
    store.close();
  }
} finally {
  await rm(state, { recursive: true, force: true });
}
