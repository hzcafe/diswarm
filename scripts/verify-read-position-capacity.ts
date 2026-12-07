import assert from 'node:assert/strict';
import { Database } from 'bun:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChannelReads, type ReadCapture } from '../src/board-channel-reads.js';
import { ChannelMentions } from '../src/board-channel-mentions.js';
import { boardPrincipal } from '../src/board-authority.js';
import { taskLog } from '../src/board-task-stage.js';
import { Store } from '../src/store.js';

// A synthetic message-log workload isolates count and receipt costs from Discord and model latency.
const dir = await mkdtemp(join(tmpdir(), 'dx-reads-load-'));
const store = new Store(join(dir, 'registry.db')),
  native = new Database(join(dir, 'local.db'), { create: true });
try {
  const reads = new ChannelReads(store);
  new ChannelMentions(store);
  native.exec(
    'CREATE TABLE a2_events(session_id TEXT,idx INTEGER,event_type TEXT,payload TEXT,PRIMARY KEY(session_id,idx))'
  );
  const owner = 'discord:111111111111111111',
    writer = 'agent:fixture',
    space = 'capacity';
  const paths = Array.from({ length: 1000 }, (_, i) => 'channel/' + i.toString().padStart(4, '0'));
  reads.enroll(space, owner, dir);
  let seq = 0;
  const insert = native.query('INSERT INTO a2_events VALUES(?,?,?,?)');
  function post(channel: string, actor: string, re?: number) {
    insert.run(
      taskLog,
      ++seq,
      'message.posted',
      JSON.stringify({ channel, by: { principal: boardPrincipal(actor) }, re })
    );
    return seq;
  }
  native.transaction(() => {
    for (const p of paths) {
      const root = post(p, owner);
      post(p, writer);
      for (let i = 0; i < 8; i++) post(p, writer, root);
    }
  })();
  let start = performance.now();
  const head = await reads.sync(space, dir),
    replayMs = Math.round(performance.now() - start);
  const capture: ReadCapture = { kind: 'channelReads', head, paths: paths.filter((_, i) => i % 2 === 0) };
  start = performance.now();
  const result = reads.counts(space, owner, capture),
    countMs = Math.round(performance.now() - start);
  assert.equal(result.length, 500);
  for (const row of result) assert.deepEqual([row.unread, row.forMe, row.threads], [1, 8, 1]);
  post(paths[0]!, writer, 1);
  await reads.sync(space, dir);
  reads.mark(space, owner, capture, new Set(paths));
  const later = reads.counts(space, owner, { ...capture, paths });
  assert.equal(later.length, 501);
  assert.deepEqual([later[0]?.unread, later[0]?.forMe], [0, 1]);
  console.log(
    JSON.stringify({
      channels: paths.length,
      nativeMessages: seq,
      visibleAtCapture: capture.paths.length,
      remainingAfterMark: later.length,
      replayMs,
      countMs
    })
  );
} finally {
  native.close();
  store.close();
  await rm(dir, { recursive: true, force: true });
}
