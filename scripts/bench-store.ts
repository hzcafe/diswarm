import assert from 'node:assert/strict';
import { Bridge } from '../src/bridge.js';
import { CodexClient } from '../src/codex.js';
import { Store } from '../src/store.js';

const row = (before: number, after: number) => ({ before, after, speedup: before / after });

function medianMicros(repeats: number, read: () => unknown) {
  for (let i = 0; i < 15; i++) read();
  const samples = Array.from({ length: 7 }, () => {
    const start = performance.now();
    for (let i = 0; i < repeats; i++) read();
    return (performance.now() - start) * 1000 / repeats;
  });
  return samples.toSorted((a, b) => a - b)[3]!;
}

const unexpected = async () => { throw new Error('Unexpected Discord operation'); };

async function flushMicros(store: Store, rows: number, edits: number, repeats: number) {
  const config = { stateDir: ':memory:', guildId: 'guild', channelId: 'parent', sessionForumId: 'forum', projectRoots: [],
    allowedUserIds: ['owner'], approverUserIds: ['owner'], autoDiscover: false, socketPath: 'unused' };
  const seen: string[] = [];
  const bridge = new Bridge({ config, codex: new CodexClient(config.socketPath), store, chat: {
    createThread: unexpected, checkThread: unexpected, send: unexpected,
    async edit(channel, message) { seen.push(channel + '/' + message); }
  } });
  const expected = Array.from({ length: edits }, (_, i) => rows - edits + i).map(i => i % 12 + '/m' + i);
  const pending = store.db.query('UPDATE outbox SET pending = 1 WHERE rowid > ?');
  const samples = [];
  for (let batch = 0; batch < 8; batch++) {
    let elapsed = 0;
    for (let i = 0; i < repeats; i++) {
      if (edits) pending.run(rows - edits);
      const start = performance.now();
      await bridge.flush();
      elapsed += performance.now() - start;
      assert.deepEqual(seen, expected);
      seen.length = 0;
    }
    assert.equal(store.outgoing().length, 0);
    if (batch) samples.push(elapsed * 1000 / repeats);
  }
  return samples.toSorted((a, b) => a - b)[3]!;
}

const count = Number(process.argv[2] ?? 1_092);
assert(Number.isSafeInteger(count) && count >= 10 && count <= 100_000, 'Choose 10–100000 deliveries');
const store = new Store(':memory:');
const { db } = store;
try {
  db.transaction(() => {
    for (let i = 0; i < 40; i++) {store.saveBinding({
      threadId: 't' + i, channelId: String(i % 12), parentThreadId: i < 12 ? null : 't' + (i % 12),
      label: 'Project', cwd: '/work', initialTurnId: null, checkpoint: null
    });}
    const add = db.query('INSERT INTO outbox (key, channel, payload, pending, message) VALUES (?, ?, ?, 0, ?)');
    const payload = JSON.stringify({ content: 'x'.repeat(800) });
    for (let i = 0; i < count; i++) add.run('k' + i, String(i % 12), payload, 'm' + i);
  })();
  const scan = () => store.bindings().find(b => b.channelId === '11' && !b.parentThreadId);
  const lookup = () => store.byChannel('11');
  assert.deepEqual(scan(), lookup());
  const measure = async () => {
    const repeats = Math.max(10, Math.ceil(120000 / count));
    const pending = db.query('UPDATE outbox SET pending = ? WHERE rowid > ?');
    pending.run(0, count - 5);
    assert.equal(store.outgoing().length, 0);
    const idle = medianMicros(repeats, () => store.outgoing());
    const idleFlush = await flushMicros(store, count, 0, repeats);
    pending.run(1, count - 5);
    const messages = store.outgoing();
    assert.equal(messages.length, 5);
    const busy = medianMicros(repeats, () => store.outgoing());
    const editFlush = await flushMicros(store, count, 5, repeats);
    return { idle, busy, messages, idleFlush, editFlush };
  };
  const indexed = await measure();
  db.exec('DROP INDEX outbox_pending');
  const unindexed = await measure();
  assert.deepEqual(indexed.messages, unindexed.messages);
  console.log(JSON.stringify({ count, unit: 'microseconds per operation', channel: row(medianMicros(5000, scan), medianMicros(5000, lookup)),
    idle: row(unindexed.idle, indexed.idle), fivePending: row(unindexed.busy, indexed.busy),
    idleFlush: row(unindexed.idleFlush, indexed.idleFlush), fiveEditFlush: row(unindexed.editFlush, indexed.editFlush) }, null, 2));
} finally { store.close(); }
