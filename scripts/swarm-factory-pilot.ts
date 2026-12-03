import { discordToken, registryPath } from '../src/install.js';
import assert from 'node:assert/strict';
import { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, basename } from 'node:path';
import { ChannelType, ClientUser, Routes, type APIChannel, type APIMessage } from 'discord.js';
import { BoardService } from '../src/board-service.js';
import { readConfig, type Config } from '../src/config.js';
import { discordDecisionAccess } from '../src/discord-decisions.js';
import { DiscordAdapter } from '../src/discord.js';
import { Store } from '../src/store.js';
import { PilotForum } from './swarm-forum.js';
import { FixtureRepository, scriptedFactoryInteraction } from './swarm-factory-fixture.js';

const live = await readConfig();
const discord = await PilotForum.connect(live.guildId, live.boardForumId);
const cache = resolve(import.meta.dir, '../.cache/swarm-poc');
mkdirSync(cache, { recursive: true, mode: 0o700 });
const verify = process.argv[2] === '--verify';
assert(
  process.argv.length === (verify ? 4 : 2),
  'Usage: bun scripts/swarm-factory-pilot.ts [--verify PILOT_DIRECTORY]'
);
const root = verify ? realpathSync(process.argv[3]!) : mkdtempSync(join(cache, 'factory-')),
  state = join(root, 'state');
assert(dirname(root) === realpathSync(cache) && /^factory-[A-Za-z0-9]+$/.test(basename(root)));
if (!verify) mkdirSync(state, { mode: 0o700 });
const a = new FixtureRepository(root, 'factory-alpha', 1801, 7101, verify),
  b = new FixtureRepository(root, 'factory-beta', 1802, 7102, verify);
const config: Config = {
  guildId: discord.guild,
  channelId: live.channelId,
  boardForumId: discord.forum,
  stateDir: state,
  allowedUserIds: [discord.bot],
  approverUserIds: [discord.bot],
  boardOperatorUserIds: [discord.bot],
  boardNotes: false,
  projectRoots: [],
  socketPath: join(root, 'unused-codex.sock'),
  autoDiscover: false,
  factory: { port: 0, repositories: [a.config, b.config] }
};
const production = new Database(registryPath(live.stateDir), { readonly: true });
const unrelated = production
  .query<{ thread: string; channel: string; n: number }, []>(
    `SELECT b.threadId thread,b.channelId channel,count(i.id) n FROM bindings b
 JOIN inputs i ON i.threadId=b.threadId GROUP BY b.threadId ORDER BY n DESC,b.threadId LIMIT 1`
  )
  .get();
assert(unrelated);
async function open() {
  const store = new Store(registryPath(state));
  const board: BoardService = new BoardService(
    store,
    discord.forum,
    () => {},
    config,
    (member, channel, mode, message) =>
      discordDecisionAccess(adapter.client, config, member, channel, mode, message)
  );
  const adapter: DiscordAdapter = new DiscordAdapter(config, store, board);
  try {
    adapter.client.rest.setToken(discordToken()!);
    const parent = (await adapter.client.rest.get(Routes.channel(discord.forum))) as APIChannel;
    assert(
      parent.type === ChannelType.GuildForum && parent.guild_id === discord.guild && parent.name === 'swarm-pilot'
    );
    adapter.client.user = Reflect.construct(ClientUser as Function, [
      adapter.client,
      await adapter.client.rest.get(Routes.user('@me'))
    ]);
    await adapter.client.guilds.fetch(discord.guild);
    board.listen(state);
    return {
      store,
      board,
      adapter,
      async close() {
        await adapter.close();
        store.close();
      }
    };
  } catch (error) {
    await adapter.close();
    store.close();
    throw error;
  }
}
let host = await open();
const restart = async () => {
  await host.close();
  host = await open();
};
const configFile = join(root, 'fixture.config.json');
if (verify) assert.deepEqual(await Bun.file(configFile).json(), config);
else writeFileSync(configFile, JSON.stringify(config), { mode: 0o600, flag: 'wx' });
const binary = (process.env.DISWARM_ACCEPTANCE_BINARY ?? process.env.DISCORDEX_ACCEPTANCE_BINARY);
const program = binary ? [resolve(binary)] : [process.execPath, join(import.meta.dir, '../src/cli.ts')];
const cli = (...args: string[]) =>
  Bun.$`${program} board ${args}`
    .env({ ...process.env, DISWARM_CONFIG: configFile })
    .quiet()
    .json();
const shell = async (
  post: string,
  command: string,
  values: Record<string, string | number> = {},
  button?: string,
  request?: string
) => {
  const thread = await host.adapter.client.channels.fetch(post, { force: true });
  assert(
    (thread?.isThread() && thread.parentId === discord.forum && thread.guildId === discord.guild) ||
      (command === 'overview' && thread?.type === ChannelType.GuildForum && thread.id === discord.forum)
  );
  return scriptedFactoryInteraction(
    host.adapter,
    discord.guild,
    thread,
    discord.bot,
    command,
    values,
    button,
    request
  );
};

async function onboard(repo: FixtureRepository) {
  const starter = await discord.openPlanning(
    'Scripted Factory onboarding for disposable repository ' +
      repo.config.repository +
      '. Mapping review and signed provider fixtures run in a private host registry.',
    'review a Factory mapping'
  );

  const created = await shell(
    starter.id,
    'create',
    { text: 'Review inbound mapping for ' + repo.config.repository },
    undefined,
    starter.id
  );
  assert.equal(created.content, 'Accepted');
  const task = host.board.inThread(starter.id)!;
  assert(task && task.recordAfter === starter.id);
  await host.adapter.deliverNativeCards();
  const receipt = host.store.db
    .query<
      { message: string },
      [string, string]
    >('SELECT message FROM board_managed_cards WHERE ticket=? AND id=?')
    .get(host.board.writerHandoff()!.ticket, task.id);
  assert(receipt?.message);
  const card = await discord.read(starter.id, receipt.message);
  assert(JSON.stringify(card.components).includes(task.id));

  const proposed = await shell(starter.id, 'onboard', { repository: repo.config.repository });
  const id = /Proposal `([0-9a-f-]+)`/.exec(proposed.content)?.[1];
  assert(id);
  await restart();
  const status = await shell(starter.id, 'status');
  const show = status.controls.find((c) => c.custom_id.endsWith(id));
  assert(show);
  const preview = await shell(starter.id, '', {}, show.custom_id);
  assert(
    preview.content.includes(repo.config.repository) &&
      preview.content.includes(String(repo.installation)) &&
      preview.content.includes(starter.id)
  );
  const approve = preview.controls.find((c) => c.label === 'Approve mapping');
  assert(approve);
  const decision = await shell(starter.id, '', {}, approve.custom_id);
  assert(decision.content.includes('approved') && decision.content.includes('reviewed by <@' + discord.bot + '>'));
  assert.deepEqual(await shell(starter.id, '', {}, approve.custom_id), decision);
  return {
    channel: starter.id,
    card: card.id,
    task: task.id,
    proposal: id,
    repository: repo.config.repository,
    head: repo.head
  };
}
async function run() {
  await cli('create', 'Seed the isolated native registry', '--request-id', 'factory-seed');
  await cli('drain');
  const stage = await cli('stage-current', join(root, 'stages'));
  const ticket = (await cli('park-source', stage.directory, '0')).handoff.ticket;
  await cli('activate-native', stage.directory, ticket);
  await cli('resume', '--request-id', 'admit-factory');
  const alpha = await onboard(a),
    beta = await onboard(b);
  await Bun.sleep(1050);
  const now = Date.now(),
    issue = a.item(7, now),
    pull = b.item(7, now, 'pull_request');
  const delivery = randomUUID();
  const number = { number: 7 };
  assert.equal(await a.send(host.board.factoryPort!, 'issues', issue, delivery), 204);
  assert.equal(await b.send(host.board.factoryPort!, 'pull_request', pull), 204);
  await restart();
  assert.equal(await a.send(host.board.factoryPort!, 'issues', issue, delivery), 204);
  assert(
    (await shell(alpha.channel, 'item', { repository: a.config.repository, ...number })).content.includes(
      'GitHub user 379'
    )
  );
  assert(
    (await shell(beta.channel, 'item', { repository: b.config.repository, ...number })).content.includes(b.head)
  );
  assert(
    (await shell(alpha.channel, 'item', { repository: b.config.repository, ...number })).content.includes(
      'unavailable'
    )
  );
  assert(
    (await shell(beta.channel, 'item', { repository: a.config.repository, ...number })).content.includes(
      'unavailable'
    )
  );
  assert((await shell(alpha.channel, 'status')).content.includes('1 event on 1 item'));
  assert.equal(
    await a.send(host.board.factoryPort!, 'installation_repositories', a.grant('removed', Date.now())),
    204
  );
}
async function inspect(repo: FixtureRepository) {
  const db = host.store.db;
  const found = db
    .query<
      {
        channel: string;
        card: string;
        task: string;
        proposal: string;
        reviewer: string;
        delivery: string;
        created: number;
        received: number;
        digest: string;
      },
      [string, number]
    >(
      `
    SELECT c.channel,m.message card,c.task,c.id proposal,c.reviewer,d.id delivery,i.created,d.at received,d.digest
    FROM board_factory_changes c JOIN board_managed_cards m ON m.id=c.task JOIN board_factory_items i ON i.mapping=c.id
    JOIN board_factory_deliveries d ON d.mapping=c.id AND d.number=i.number
    WHERE c.forum=? AND c.repo=? AND c.decision='approved' AND i.number=7`
    )
    .all(discord.forum, repo.id);
  assert.equal(found.length, 1);
  const row = found[0]!;
  assert.equal(row.reviewer, discord.bot);
  const original = repo.item(7, row.created, repo === a ? 'issue' : 'pull_request');
  assert.equal(row.digest, createHash('sha256').update(JSON.stringify(original)).digest('hex'));
  const card = await discord.read(row.channel, row.card);
  assert(JSON.stringify(card.components).includes(row.task));
  return { ...row, repository: repo.config.repository, head: repo.head };
}
try {
  if (!verify) await run();
  const alpha = await inspect(a),
    beta = await inspect(b),
    delivery = alpha.delivery,
    number = { number: 7 };
  const postIds = [alpha.channel, beta.channel],
    publicIds = [...postIds, alpha.card, beta.card, beta.delivery];
  assert(
    (await shell(beta.channel, 'item', { repository: b.config.repository, ...number })).content.includes(b.head)
  );
  assert(
    (await shell(alpha.channel, 'item', { repository: b.config.repository, ...number })).content.includes(
      'unavailable'
    )
  );
  assert(
    (await shell(beta.channel, 'item', { repository: a.config.repository, ...number })).content.includes(
      'unavailable'
    )
  );
  assert(
    (await shell(alpha.channel, 'item', { repository: a.config.repository, ...number })).content.includes(
      'unavailable'
    )
  );
  const weekly = Date.now() - beta.received <= 7 * 86400000 ? '1 event on 1 item' : '0 events on 0 items';
  assert((await shell(beta.channel, 'status')).content.includes(weekly));
  const overview = await shell(discord.forum, 'overview', { view: 'open-pulls' });
  assert(
    overview.content.includes('1 repository · 1 open PR') &&
      overview.content.includes(b.config.repository + '#7') &&
      !overview.content.includes(a.config.repository)
  );
  for (const post of postIds) {
    const messages = (await host.adapter.client.rest.get(Routes.channelMessages(post), {
      query: new URLSearchParams({ limit: '100' })
    })) as APIMessage[];
    assert(!JSON.stringify(messages).includes('Aqua sky'));
    assert.equal(messages.filter((m) => m.author.id === discord.bot).length, 2);
  }
  const current = host.board.writerHandoff()!;
  if (current.state === 'native') await cli('drain');
  const sealed = await cli('seal-native', current.ticket);
  assert.equal(await b.send(host.board.factoryPort!, 'issues', b.item(8, Date.now())), 503);
  const repoArg = JSON.stringify(postIds),
    idsArg = JSON.stringify([...publicIds, alpha.proposal, beta.proposal, delivery]);
  const isolation = production
    .query(
      `SELECT (SELECT count(*) FROM bindings WHERE channelId IN (SELECT value FROM json_each(?))) bindings,
    (SELECT count(*) FROM inputs WHERE id IN (SELECT value FROM json_each(?))) inputs,
    (SELECT count(*) FROM approvals WHERE channel IN (SELECT value FROM json_each(?))) approvals`
    )
    .get(repoArg, idsArg, repoArg);
  assert.deepEqual(isolation, { bindings: 0, inputs: 0, approvals: 0 });
  const after = production
    .query<
      { n: number },
      [string, string]
    >(`SELECT count(i.id) n FROM bindings b JOIN inputs i ON b.threadId=i.threadId WHERE b.threadId=? AND b.channelId=? GROUP BY b.threadId`)
    .get(unrelated.thread, unrelated.channel);
  assert(after && after.n >= unrelated.n);
  assert.deepEqual(host.store.db.query('SELECT count(*) n FROM inputs').get(), { n: 0 });
  const scratch = mkdtempSync(join(tmpdir(), 'dx-factory-recover-'));
  let recovery;
  try {
    const restored = await cli('recover-task-delta', state, sealed.stage, sealed.writer, scratch);
    const db = new Store(registryPath(restored.directory));
    const board = new BoardService(
      db,
      discord.forum,
      () => {},
      config,
      (user, post, mode, message) => discordDecisionAccess(host.adapter.client, config, user, post, mode, message)
    );
    try {
      const item = await board.factory!.item(discord.bot, beta.channel, b.config.repository, 7);
      assert.equal(item.item.head, b.head);
      await assert.rejects(board.factory!.item(discord.bot, alpha.channel, a.config.repository, 7), /unavailable/);
      recovery = {
        registrySha256: restored.registrySha256,
        verifiedHead: item.item.head,
        executable: binary ? 'standalone' : 'source CLI'
      };
    } finally {
      await board.close();
      db.close();
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  const report = {
    forum: discord.forum,
    actor: discord.bot,
    policy:
      'Scripted interaction envelopes, live Discord permissions and real public task cards. Disposable signed GitHub provider.',
    alpha,
    beta,
    recovery,
    overview: overview.content,
    duplicateDelivery: delivery,
    receiptCounts: { alpha: 1, beta: 1 },
    revoked: alpha.channel,
    seal: sealed,
    production: isolation,
    unrelated: { before: unrelated.n, after: after.n },
    at: new Date().toISOString()
  };
  writeFileSync(join(root, verify ? 'verification.json' : 'result.json'), JSON.stringify(report, null, 2) + '\n', {
    mode: 0o600
  });
  console.log(
    JSON.stringify({
      directory: root,
      alpha: alpha.channel,
      beta: beta.channel,
      production: isolation,
      unrelated: report.unrelated
    })
  );
} finally {
  await host.close();
  production.close();
}
