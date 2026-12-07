import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BoardService } from '../src/board-service.js';
import { Bridge } from '../src/bridge.js';
import { CodexClient } from '../src/codex.js';
import { readConfig } from '../src/config.js';
import { registryPath } from '../src/install.js';
import { copyRegular, present } from '../src/board-backup.js';
import { Store } from '../src/store.js';
import { Swarm } from '../src/swarm.js';
import type { JsonObject } from '../src/types.js';

const [pilot] = process.argv.slice(2);
if (!pilot) throw Error('Supply a completed forum pilot directory.');
const result = JSON.parse(await readFile(join(pilot, 'result.json'), 'utf8'));
const accepted = result.fixtureReceipts?.[0];
assert(accepted && result.verdict && accepted.candidateHash === result.sha256 && accepted.task === result.task);
const scratch = await mkdtemp(join(tmpdir(), 'diswarm-worker-reconnect-'));
try {
  const source = join(pilot, 'board.sqlite'),
    destination = registryPath(scratch);
  await copyRegular(source, destination);
  if (await present(source + '-wal')) await copyRegular(source + '-wal', destination + '-wal');
  const store = new Store(destination);
  const live = await readConfig();
  const forum = result.forumReceipt.forum;
  const binding = store.binding(accepted.reviewerThread)!;
  assert(binding && live.boardForumId === forum);
  const row = store.db
    .query<
      { spec: string; stage: string; turn: string },
      string[]
    >('SELECT spec,stage,turn FROM board_workers WHERE forum=? AND task=? AND thread=?')
    .get(forum, accepted.task, binding.threadId);
  assert(row && row.stage === 'ended' && row.turn === accepted.reviewerTurn);
  assert.equal(
    store.db.query<{ n: number }, []>("SELECT count(*) AS n FROM board_workers WHERE stage!='ended'").get()?.n,
    0
  );
  const resumes: string[] = [];
  class ProbeClient extends CodexClient {
    override request<T = any>(method: string, params: JsonObject = {}): Promise<T> {
      if (method === 'initialize') return super.request<T>(method, params);
      assert(['thread/read', 'thread/resume'].includes(method) && params.threadId === binding.threadId);
      if (method === 'thread/resume') resumes.push(String(params.permissions));
      return super.request<T>(method, params);
    }
  }
  const client = new ProbeClient(live.socketPath);
  const config = { ...live, autoDiscover: false, projectRoots: [binding.cwd], stateDir: scratch };
  const board = new BoardService(
    store,
    forum,
    () => {},
    undefined,
    async () => false
  );
  const bridge = new Bridge(config, client, store, {
    checkThread: async (id) => assert.equal(id, binding.channelId),
    createThread: async () => {
      throw Error('Unexpected new Discord thread');
    },
    send: async () => {
      throw Error('Unexpected Discord post');
    },
    edit: async () => {
      throw Error('Unexpected Discord edit');
    }
  });
  const swarm = new Swarm(bridge, board);
  try {
    const ready = once(client, 'ready', { signal: AbortSignal.timeout(15000) });
    client.start();
    await ready;
    const linked = await bridge.codexSessions.attach(binding.threadId);
    assert.equal(linked.channelId, binding.channelId);
    assert.equal(resumes.length, 1);
    assert(resumes[0] && resumes[0] !== 'undefined');
    console.log(
      JSON.stringify({
        task: accepted.task,
        thread: binding.threadId,
        channel: linked.channelId,
        profile: resumes[0],
        preservedReview: row.turn,
        workflowTurnsStarted: 0,
        discordMessagesSent: 0
      })
    );
  } finally {
    await swarm.close();
    client.stop();
    await board.close();
    store.close();
  }
} finally {
  await rm(scratch, { recursive: true, force: true });
}
