import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { boardCli, type BoardService } from '../src/board-service.js';
import { interactDecisions } from '../src/discord-decisions.js';
import { chatDevice } from './swarm-chat-fixture.js';

export async function verifyDelegatedInbox({ board, dir, guild, post, owner, task, source, hash, expected, proposerKey, hiddenItem }: {
  board: BoardService;
  dir: string;
  guild: string;
  post: string;
  owner: string;
  task: string;
  source: number;
  hash: string;
  expected: Buffer;
  proposerKey: string;
  hiddenItem?: number;
}) {
  const worker = (key: string, ...args: string[]) =>
    boardCli(dir, [...args, '--credential-file', key]).then(JSON.parse);
  const key = join(dir, 'inbox-helper.key');
    const output = join(dir, 'inbox-candidate.patch');
  const { agent } = await worker(key, 'pair', owner, 'inbox-helper');
  const phone = chatDevice({
    invoke: (i) => interactDecisions(i, board.decisions, board.tasks.forum),
    guild,
    forum: board.tasks.forum,
    channel: post,
    owner,
  });
  const link = () => phone({ command: 'link-agent', agent });
  const preview = await link();
  const title = 'Private review follow-up ' + crypto.randomUUID();
  const item = await worker(
    proposerKey,
    'propose',
    task,
    'delegation-review',
    title,
    'Accept',
    'Revise',
    '--evidence',
    String(source)
  );
  const get = () => worker(key, 'inbox', 'get', String(item.id));
  const query = () => worker(key, 'inbox', 'search', title);
  assert.equal((await query()).count, 0);
  await assert.rejects(get());
  const enable = preview.control('Allow Inbox delegation');
  assert((await phone({ button: enable })).content.includes('enabled'));
  assert((await phone({ button: enable })).content.includes('enabled'));
  assert.equal((await query()).count, 1);
  const view = await get();
  assert.equal(view.title, title);
  assert(view.sources[0]?.files.some((f: { hash: string }) => f.hash === hash));
  if (hiddenItem !== undefined) await assert.rejects(worker(key, 'inbox', 'get', String(hiddenItem)));
  await assert.rejects(worker(key, 'inbox', 'answer', String(item.id), 'Accept'));
  await assert.rejects(worker(key, 'inbox', 'mark-read', String(item.id)));
  const file = await worker(key, 'inbox', 'file', String(item.id), task, String(source), hash, '--output', output);
  assert(file.sha256 === hash && (await readFile(output)).equals(expected));
  const close = ['inbox', 'done', String(item.id), String(view.version), '--request-id', 'helper-close'];
  const closed = await worker(key, ...close);
  assert.equal(closed.state, 'done');
  assert.equal((await worker(key, ...close)).version, closed.version);
  assert.equal((await board.decisions.inspect(owner, item.id)).seen, false);
  const restored = await worker(
    key,
    'inbox',
    'restore',
    String(item.id),
    String(closed.version),
    '--request-id',
    'helper-reopen'
  );
  assert.equal(restored.state, 'open');
  const withdraw = (await link()).control('Remove Inbox delegation');
  await phone({ button: withdraw });
  await assert.rejects(get());
  await assert.rejects(worker(key, ...close));
  assert.equal((await query()).count, 0);
  return {
    task,
    post,
    owner,
    agent,
    item: item.id,
    source,
    hash,
    bytes: file.bytes,
    title,
    withdrawn: true,
    hiddenItem
  };
}
