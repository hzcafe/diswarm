import assert from 'node:assert/strict';
import { randomBytes, randomInt } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Harness } from '../../src/forum-native.js';
import { alice, bob, other } from '../../test/fixtures/forum.js';
import { briefFixture } from '../../test/fixtures/forum-brief.js';
import { swatch } from '../../test/fixtures/forum-images.js';
import { restartBrief } from './forum-process.js';

async function exercise(author: Harness, reviewer: Harness) {
  const project = process.argv.includes('--project') ? 'sample' : undefined;
  using d = briefFixture(project);
  if (project) assert(!d.messages[0]!.content.includes(d.base));
  const colors = ['red', 'blue', 'yellow', 'black', 'white'];
  const color = colors[randomInt(colors.length)]!;
  const code = randomBytes(5).toString('hex');
  const brief = [
    'Replace the entire contents of receipt.txt with one line, followed by exactly one newline.',
    'Write the color of the attached solid square in lowercase (' + colors.join(', ') + '),',
    'then a hyphen, then this exact verification code: ' + code + '. Do not include the period.'
  ].join(' ');
  d.messages[0]!.attachments = [
    d.attachment('instructions.md', Buffer.from(brief)),
    d.attachment('square.png', await swatch(color))
  ];
  const neighbor = d.create('Unrelated', 'Ignore', other);
  const message = await restartBrief(d, d.post, [author, ...d.author, '--images'], [reviewer, ...d.reviewer, '--images']);
  const approved = await d.run(bob, 'show', d.post);
  assert.equal(approved.state, 'done');
  assert.equal(approved.project, project);
  assert.equal(approved.commit, d.base);
  if (project) assert(approved.messages[1]!.text.includes('in ' + project + ' at ' + d.base));
  assert.equal(approved.approved?.message, message);
  const dependent = await d.code(d.post);
  const result = await d.checkout(alice, dependent);
  assert.equal(readFileSync(join(result.cwd, 'receipt.txt'), 'utf8'), color + '-' + code + '\n');
  assert.deepEqual(result.prerequisites, [{ task: d.post, message, sha256: approved.approved.hash }]);
  assert.equal(d.reads.has(neighbor), false);
  assert.equal(d.posts.get(neighbor)!.messages.length, 1);
  console.log(JSON.stringify({ discord: 'simulated', author, reviewer, color, project, inputs: 2, processes: 5, interruptedWrites: 2,
    replayWrites: 0, dependentMatched: true, unrelatedReads: 0 }));
}

await exercise('codex', 'claude');
await exercise('claude', 'codex');
