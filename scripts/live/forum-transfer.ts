import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Database } from 'bun:sqlite';
import { ChannelType, REST, Routes, type APIChannel } from 'discord.js';
import { readConfig } from '../../src/config.js';
import { sha256Hex } from '../../src/digest.js';
import { ForumAgent } from '../../src/forum-agent.js';
import { getMessage, messageVersion, postReceipt, type Transport } from '../../src/forum-api.js';
import { forumCommand } from '../../src/forum-cli.js';
import { discordId } from '../../src/forum-task.js';
import { discordToken, registryPath } from '../../src/install.js';
import { temporaryDirectory } from '../../src/temporary-directory.js';

type Trial = { forum: string; actor: string; post: string; dir: string };
const text = 'Scripted forum transfer check.\n';

export async function transferTrial(rest: Transport, { forum, actor, post, dir }: Trial) {
  const allowed = new Set<string>([Routes.user('@me'), Routes.currentApplication(), Routes.channel(forum),
    Routes.channel(post), Routes.channelMessages(post), Routes.channelMessage(post, post)]);
  let sent = ''; let attempts = 0;
  const transport: Transport = {
    get(path, options) {
      assert(allowed.has(path), 'Transfer read outside its own post');
      return rest.get(path, options);
    },
    async post(path, options) {
      assert.equal(path, Routes.channelMessages(post));
      assert.equal(++attempts, 1, 'A retry attempted a second upload');
      sent = postReceipt.parse(await rest.post(path, options)).id;
      allowed.add(Routes.channelMessage(post, sent));
      throw new Error('Scripted response loss after Discord accepted the upload');
    }
  };
  const worker = await ForumAgent.connect(transport, forum);
  assert.equal(worker.me, actor);
  const start = await worker.inspect(post);
  assert(start.owner === actor && start.state === 'discussion' && start.messages.length === 1);
  const path = join(dir, 'checks.txt'); const output = join(dir, 'copy.txt');
  const sha256 = sha256Hex(text);
  writeFileSync(path, text, { flag: 'wx', mode: 0o600 });
  const args = ['post', post, 'Scripted file receipt', '--file', path, '--request', 'receipt-test'];
  const receipt = await forumCommand(worker, args);
  const reader = await ForumAgent.connect(transport, forum);
  assert.equal(reader.me, actor);
  assert.deepEqual(await forumCommand(reader, args), receipt);
  writeFileSync(path, text.replace('check', 'other'));
  await assert.rejects(forumCommand(reader, args), /digest mismatch/);
  assert.equal(attempts, 1);
  const message = await getMessage(transport, post, sent);
  const [file] = message.attachments;
  assert(file && file.filename === 'checks.txt' && message.author.id === actor && message.author.bot);
  const copy = await forumCommand(reader, ['file', post, sent, file.id, '--output', output, '--sha256', sha256,
    '--version', messageVersion(message)]);
  assert.deepEqual(copy, { path: output, bytes: Buffer.byteLength(text), sha256 });
  assert.equal(readFileSync(output, 'utf8'), text);
  const view = await reader.inspect(post);
  assert.deepEqual(view.messages.map(m => m.id), [post, sent]);
  assert.equal(view.state, 'discussion');
  return { post, message: sent, attachment: file.id, sha256, bytes: file.size, writesAfterStarter: attempts,
    lostResponse: true, retryMatched: true, conflictDenied: true, unrelatedReads: 0 };
}

function routing(state: string, post: string, messages: string[]) {
  const db = new Database(registryPath(state), { readonly: true });
  try {
    const counts = db.query(`SELECT
      (SELECT count(*) FROM bindings WHERE channelId=?1) AS bindings,
      (SELECT count(*) FROM approvals WHERE channel=?1) AS approvals,
      (SELECT count(*) FROM outbox WHERE channel=?1) AS deliveries,
      (SELECT count(*) FROM inputs WHERE id IN (SELECT value FROM json_each(?2))) AS inputs`).get(post, JSON.stringify(messages));
    assert.deepEqual(counts, { bindings: 0, approvals: 0, deliveries: 0, inputs: 0 });
    return counts;
  } finally { db.close(); }
}

export async function archivedTrial(post: string, title: string) {
  const forum = discordId(process.env.DISWARM_PILOT_FORUM_ID);
  const config = await readConfig(); const token = discordToken();
  assert(token && forum === config.boardForumId);
  const rest = new REST({ retries: 0 }).setToken(token);
  const parent = await rest.get(Routes.channel(forum)) as APIChannel;
  assert(parent.type === ChannelType.GuildForum && parent.name === 'swarm-pilot' && parent.guild_id === config.guildId);
  const agent = await ForumAgent.connect({ get: rest.get.bind(rest), async post() { throw new Error('Read-only check'); } }, forum);
  const { thread, messages } = await agent.discussion(post);
  assert(thread.thread_metadata?.archived && thread.name === title && thread.owner_id === agent.me);
  assert(messages.every(m => m.author.id === agent.me && m.author.bot && !m.webhook_id && !m.edited_timestamp));
  const production = routing(config.stateDir, post, messages.map(m => m.id));
  return { agent, forum, thread, messages, production };
}

async function readBack(post: string) {
  const { agent, forum, messages, production } = await archivedTrial(post, 'Scripted file transfer check');
  const message = messages[1];
  assert(message && messages.length === 2);
  const file = message.attachments[0];
  assert(file && file.filename === 'checks.txt' && message.attachments.length === 1);
  await using dir = await temporaryDirectory(join(tmpdir(), 'diswarm-readback-'));
  const path = join(dir.path, 'copy.txt'); const sha256 = sha256Hex(text);
  const copy = await forumCommand(agent, ['file', post, message.id, file.id, '--output', path, '--sha256', sha256,
    '--version', messageVersion(message)]);
  assert.deepEqual(copy, { path, bytes: Buffer.byteLength(text), sha256 });
  assert.equal(readFileSync(path, 'utf8'), text);
  return { checkedAt: new Date(), forum, post, archived: true, message: message.id, attachment: file.id,
    bytes: file.size, sha256, production };
}

if (import.meta.main) console.log(JSON.stringify(await readBack(discordId(process.argv[2]))));
