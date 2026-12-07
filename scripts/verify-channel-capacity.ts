// Exercise both directions of the msgboard transfer at the message and attachment limits.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { ZipFile } from 'yazl';
import { BoardService } from '../src/board-service.js';
import { Store } from '../src/store.js';
import { registryPath } from '../src/install.js';
import { readBundle } from '../src/msgboard-bundle.js';

const binary = process.argv[2] ? resolve(process.argv[2]) : undefined;
const alice = '100000000000000000',
  forum = '200000000000000000';
const dir = await mkdtemp(join(tmpdir(), 'diswarm-transfer-limit-'));
const store = new Store(registryPath(dir));
const board = new BoardService(
  store,
  forum,
  () => {},
  { projectRoots: [], boardSpaces: true, boardOperatorUserIds: [alice] },
  async (user) => user === alice
);
const key = join(dir, 'operator.key'),
  input = join(dir, 'source.zip'),
  output = join(dir, 'export.zip');
const configPath = join(dir, 'config.json');
async function cli(...args: string[]) {
  const cmd = binary ? [binary] : [process.execPath, join(import.meta.dir, '../src/cli.ts')];
  const child = Bun.spawn([...cmd, 'board', ...args], {
    env: { PATH: '/usr/bin:/bin', DISWARM_CONFIG: configPath },
    stdout: 'pipe',
    stderr: 'pipe'
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited
  ]);
  if (code) throw Error(err.trim());
  return JSON.parse(out);
}
try {
  await writeFile(
    configPath,
    JSON.stringify({
      stateDir: dir,
      channelId: alice,
      allowedUserIds: [alice],
      approverUserIds: [alice],
      guildId: alice,
      boardForumId: forum,
      boardSpaces: true,
      boardOperatorUserIds: [alice]
    })
  );
  board.listen(dir);
  const count = 10000,
    bytes = Buffer.alloc(50 * 1024 ** 2, 97);
  const sha = createHash('sha256').update(bytes).digest('hex');
  const messages = Array.from({ length: count }, (_, i) => ({
    id: i + 1,
    seq: i + 1,
    sender_id: 1,
    body: 'archived message ' + (i + 1),
    created_at: count - i,
    reply_to: i || null,
    attachments: i + 1 === count ? ['att_capacity'] : []
  }));
  const zip = new ZipFile();
  zip.addBuffer(
    Buffer.from(
      JSON.stringify({
        format: 'msgboard-channel',
        version: 1,
        source: {
          board_id: '1'.repeat(32),
          board_url: 'https://source.invalid',
          channel_name: 'capacity',
          channel_id: 1
        },
        principals: [{ id: 1, external_id: 'artist', identity_type: 'user' }],
        messages,
        reactions: [],
        attachments: [
          { id: 'att_capacity', filename: 'large.bin', uploader_id: 1, size: bytes.length, sha256: sha, created_at: 1 }
        ]
      })
    ),
    'manifest.json'
  );
  zip.addBuffer(bytes, 'blobs/' + sha);
  const writing = pipeline(zip.outputStream, createWriteStream(input, { flags: 'wx', mode: 0o600 }));
  zip.end();
  await writing;

  const owner = { member: alice },
    name = 'capacity',
    channel = 'archive',
    spaces = board.spaces!;
  const { digest } = await cli('prepare-history', input);
  await spaces.create(owner, name);
  await spaces.channel(owner, name, channel, false, 'create');
  const { agent } = await cli('pair', alice, 'operator', '--credential-file', key);
  await spaces.grant(owner, name, '*', 'agent:' + agent, 'manager', 'manage');
  const command = (verb: string, ...args: string[]) =>
    cli('space', verb, name, channel, ...args, '--credential-file', key);
  const preview = await command('preview-history', digest);
  await command('import-history', digest, preview.expected);
  const reviewed = await command('preview-export');
  assert.equal(reviewed.counts.messages, count);
  assert.equal(reviewed.counts.bytes, bytes.length);
  const result = await command('export-history', reviewed.expected, '--output', output);
  const restored = await cli('prepare-history', output);
  const manifest = await readBundle(dir, forum, restored.digest);
  assert.equal(manifest.attachments[0]?.sha256, sha);
  assert.deepEqual(
    manifest.messages.map((m) => [m.id, m.reply_to, m.created_at]),
    messages.map((m) => [m.id, m.reply_to, m.created_at])
  );
  if (process.env.DISWARM_MSGBOARD_PYTHON && process.env.DISWARM_MSGBOARD_CHECKOUT) {
    const check = Bun.spawn(
      [
        process.env.DISWARM_MSGBOARD_PYTHON,
        join(import.meta.dir, 'verify-msgboard-export.py'),
        process.env.DISWARM_MSGBOARD_CHECKOUT,
        output
      ],
      { stdout: 'inherit', stderr: 'inherit' }
    );
    assert.equal(await check.exited, 0);
  }
  await spaces.post(owner, name, channel, 'one more live message', 'over-limit');
  await assert.rejects(command('preview-export'), /10,000 messages/);
  console.log(
    JSON.stringify({
      messages: count,
      attachmentBytes: bytes.length,
      attachmentSha256: sha,
      zipSha256: result.sha256,
      overLimitRefused: true
    })
  );
} finally {
  await board.close();
  store.close();
  await rm(dir, { recursive: true, force: true });
}
