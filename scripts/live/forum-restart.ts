import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Harness } from '../../src/forum-native.js';
import { temporaryDirectory } from '../../src/temporary-directory.js';
import { alice, bob, discord, forum, guild } from '../../test/fixtures/forum.js';
import { conversation } from '../forum-conversation.js';
import { restartTrial, workerProcess } from './forum-cutover.js';

async function exercise(harness: Harness) {
  await using dir = await temporaryDirectory(join(tmpdir(), 'diswarm-restart-'));
  const d = discord(1024n);
  const site = { rest: d.api(bob), guild, forum, actor: bob };
  const neighbor = d.create('Unrelated', 'Ignore me', bob);
  const file = join(dir.path, 'token');
  await writeFile(file, 'fixture-worker', { mode: 0o600 });
  const preload = join(import.meta.dir, '../../test/fixtures/forum-restart.ts');
  const invoke = workerProcess(dir.path, { forum, bot: alice, file, preload });
  const remote = join(dir.path, 'discord.json');
  let selected = ''; let processes = 0;
  const trial = await restartTrial(site, alice, harness, async args => {
    const current = d.posts.get(selected || neighbor)!;
    const files = Object.fromEntries([...d.files].map(([id, bytes]) => [id, bytes.toString('base64')]));
    await writeFile(remote, JSON.stringify({ ...current, files, bot: alice, confirm: true, scope: selected ? 'post' : 'identity' }));
    const result = await invoke(args);
    if (!selected) return result;
    const saved = await Bun.file(remote).json();
    assert.deepEqual(saved.messages.slice(0, current.messages.length), JSON.parse(JSON.stringify(current.messages)));
    d.posts.set(selected, { thread: saved.thread, messages: saved.messages });
    processes++;
    return result;
  });
  const result = await conversation(site, trial, post => { selected = post; });
  assert.equal(processes, result.turns + 1);
  assert.equal(d.posts.get(neighbor)?.messages.length, 1);
  assert.deepEqual(d.reads, new Set([selected]));
  console.log(JSON.stringify({ harness, discord: 'simulated', processes, turns: result.turns, messages: result.ids.length,
    restartReplies: 0, unrelatedReads: 0 }));
}

await exercise('codex');
await exercise('claude');
