import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { temporaryDirectory } from '../../src/temporary-directory.js';
import { alice, bob, discord, forum, other, owner } from '../../test/fixtures/forum.js';

const holds = process.argv.includes('--holds');
const revision = holds ? 'b72c9c43751291dc2522ea159727da7c04979c72' : '52771846895c01ffc205969f216859bee2d80e3c';
const root = resolve(import.meta.dir, '../..');

async function loadPrevious(dir: string) {
  const input = execFileSync('git', ['--no-replace-objects', 'archive', revision, 'src'], { cwd: root, maxBuffer: 16 * 1024 * 1024 });
  execFileSync('tar', ['-xf', '-'], { cwd: dir, input });
  await symlink(join(root, 'node_modules'), join(dir, 'node_modules'));
  const module: typeof import('../../src/forum-agent.js') = await import(join(dir, 'src/forum-agent.ts'));
  return module.ForumAgent;
}

async function compare(legacy: Awaited<ReturnType<typeof loadPrevious>>, creator: string) {
  const d = discord();
  const post = d.create('Release', '!task <@' + bob + '>\nOnly after the decision.', creator);
  const gate = d.create('Decision', '!task', other);
  const member = creator === owner;
  if (member) d.send(post, owner, '!needs <#' + gate + '>');
  else await d.run(alice, 'needs', post, '--needs', gate, '--version', post);
  const old = await legacy.connect(d.api(bob), forum, d.now);
  const read = () => d.run(bob, 'show', post);
  const current = (await read()).state;
  const previous = (await old.inspect(post)).state;
  assert.equal(current, 'waiting');
  assert.equal(previous, 'ready');
  assert.equal((await old.change(post, '!claim')).state, 'claimed');
  const observed = await read();
  assert.equal(observed.state, 'waiting');
  assert.equal(observed.messages.at(-1)?.applied, false);
  if (member) d.send(post, owner, '!cancel Retiring this post');
  else await d.run(alice, 'cancel', post, 'Retiring this post');
  assert.equal((await read()).state, 'cancelled');
  const oldAfterCancel = (await old.inspect(post)).state;
  assert.equal(oldAfterCancel, member ? 'cancelled' : 'claimed');
  if (!member) {
    const oldCreator = await legacy.connect(d.api(alice), forum, d.now);
    await oldCreator.change(post, '!cancel Retiring this post');
  }
  assert.equal((await read()).state, 'cancelled');
  assert.equal((await old.inspect(post)).state, 'cancelled');
  return { creator: member ? 'member' : 'bot', current, previous, oldAfterCancel, bothCancelled: true };
}

async function compareHold(legacy: Awaited<ReturnType<typeof loadPrevious>>, kind: 'hold' | 'assign') {
  const d = discord();
  const post = d.create('Release', '!task');
  if (kind === 'hold') d.send(post, owner, '!hold Wait for a build');
  else {
    await d.run(alice, 'claim', post);
    await d.run(alice, 'block', post, 'Which preview?');
    d.send(post, owner, '!assign <@' + bob + '>');
  }
  const old = await legacy.connect(d.api(bob), forum, d.now);
  const read = () => d.run(bob, 'show', post);
  const current = (await read()).state;
  const previous = (await old.inspect(post)).state;
  assert.equal(current, 'blocked');
  assert.equal(previous, 'ready');
  const legacyClaim = (await old.change(post, '!claim')).state;
  assert.equal(legacyClaim, 'claimed');
  const observed = await read();
  assert.equal(observed.state, 'blocked');
  assert.equal(observed.messages.at(-1)?.applied, false);
  d.send(post, owner, '!cancel Retiring this post');
  assert.equal((await read()).state, 'cancelled');
  assert.equal((await old.inspect(post)).state, 'cancelled');
  return { kind, current, previous, legacyClaim, bothCancelled: true };
}

await using dir = await temporaryDirectory(join(tmpdir(), 'forum-rollback-'));
const legacy = await loadPrevious(dir.path);
const cases = holds
  ? [await compareHold(legacy, 'hold'), await compareHold(legacy, 'assign')]
  : [await compare(legacy, owner), await compare(legacy, alice)];
console.log(JSON.stringify({ discord: 'simulated', revision, cases }));
