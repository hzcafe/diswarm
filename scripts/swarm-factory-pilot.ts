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
import { discordPlanPublisher } from '../src/discord-plan-post.js';
import { Store } from '../src/store.js';
import { PilotForum } from './swarm-forum.js';
import { FixtureRepository, scriptedFactoryInteraction } from './swarm-factory-fixture.js';
import { ReplyProviderFixture } from './swarm-reply-provider.js';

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
const replyProvider = !verify || await Bun.file(join(root,'reply-provider.json')).exists()
  ? new ReplyProviderFixture(root,[a,b]) : undefined;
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
      discordDecisionAccess(adapter.client, config, member, channel, mode, message),
    undefined, undefined, replyProvider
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

  const proposed = await shell(starter.id, 'onboard', {
    repository: repo.config.repository,
    destination: 'posts'
  });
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
  assert(preview.content.includes('Everyone who can read the forum'));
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
  const policy=await shell(beta.channel,'deployment-access',{repository:b.config.repository,access:'enable'});
  assert(policy.controls[0] && policy.content.includes('environment'));
  assert((await shell(beta.channel,'',{},policy.controls[0].custom_id)).content.includes('Confirmed'));
  await Bun.sleep(1050);
  const now = Date.now(),
    issue = a.item(7, now),
    pull = b.item(7, now, 'pull_request');
  const delivery = randomUUID();
  const number = { number: 7 };
  assert.equal(await a.send(host.board.factoryPort!, 'issues', issue, delivery), 204);
  assert.equal(await b.send(host.board.factoryPort!, 'pull_request', pull), 204);
  let sent: string | undefined;
  const publisher = discordPlanPublisher(host.adapter.client, config);
  await host.board.factory!.posts.deliver(async (step, begin, authorize) => {
    const post = await publisher.publish(step, begin, authorize);
    if (step.origin !== beta.channel) return post;
    sent = post;
    throw Error('Fixture dropped the Discord creation receipt after verifying the starter.');
  });
  assert(sent);
  const pending = host.store.db
    .query<
      { attempted: number; post: string | null; retryAt: number },
      [string]
    >('SELECT attempted,post,retryAt FROM board_factory_posts WHERE mapping=? AND number=7')
    .get(beta.proposal);
  assert(pending?.attempted === 1 && pending.post === null);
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
  const readCI = async () =>
    (await shell(beta.channel, 'item', { repository: b.config.repository, ...number, view: 'ci' })).content;
  const failed = b.workflow([7], now + 1000);
  assert.equal(await b.send(host.board.factoryPort!, 'workflow_run', failed), 204);
  assert((await readCI()).includes('failure · [Run 501'));
  const next = b.successor(),
    sync = structuredClone(pull);
  Object.assign(sync, { action: 'synchronize', before: b.head, after: next });
  Object.assign(sync.pull_request as object, {
    head: { repo: b.identity(), sha: next },
    updated_at: new Date(now + 2000).toISOString()
  });
  assert.equal(await b.send(host.board.factoryPort!, 'pull_request', sync), 204);
  failed.workflow_run.run_attempt++;
  assert.equal(await b.send(host.board.factoryPort!, 'workflow_run', failed), 204);
  assert((await readCI()).includes('No CI results'));
  const passed = b.workflow([7], now + 3000, next);
  Object.assign(passed.workflow_run, { id: 502, conclusion: 'success', run_number: 2 });
  assert.equal(await b.send(host.board.factoryPort!, 'workflow_run', passed), 204);
  await restart();
  assert.equal(await b.send(host.board.factoryPort!, 'workflow_run', passed), 204);
  assert((await readCI()).includes('success · [Run 502'));
  const readFeedback = async () =>
    (await shell(beta.channel, 'item', { repository: b.config.repository, ...number, view: 'feedback' }))
      .content;
  const review = b.review(7, now);
  assert.equal(await b.send(host.board.factoryPort!, 'pull_request_review', review), 204);
  assert((await readFeedback()).includes('different head'));
  const deployment = b.comment(7, now);
  assert.equal(await b.send(host.board.factoryPort!, 'issue_comment', deployment), 204);
  assert((await readFeedback()).includes('preview · Building'));
  const ready = structuredClone(deployment);
  ready.action = 'edited';
  ready.comment.body = ready.comment.body.replaceAll('Building', 'Ready').replaceAll('building', 'ready');
  assert.equal(
    await b.send(host.board.factoryPort!, 'issue_comment', {
      ...ready,
      changes: { body: { from: deployment.comment.body } }
    }),
    204
  );
  const dismissed = structuredClone(review);
  dismissed.action = 'dismissed';
  dismissed.review.state = 'dismissed';
  dismissed.sender = { id: 558, login: 'moderator' };
  assert.equal(await b.send(host.board.factoryPort!, 'pull_request_review', dismissed), 204);
  await restart();
  assert.equal(await b.send(host.board.factoryPort!, 'pull_request_review', review), 204);
  assert.equal(await b.send(host.board.factoryPort!, 'issue_comment', deployment), 204);
  const delay = Math.max(0, pending.retryAt - Date.now());
  if (delay) await Bun.sleep(delay);
  await host.adapter.deliverFactoryPosts();
  const adopted = host.board.factory!.posts.destination(beta.proposal, 7);
  assert(adopted && adopted.post === sent);
  await host.adapter.deliverNativeCards();
  await host.adapter.deliverFactoryPosts();
  const importedIssue = host.board.factory!.posts.destination(alpha.proposal, 7);
  assert(importedIssue && importedIssue.post !== adopted.post);
  const alphaPage = await shell(importedIssue.post, 'item', { repository: a.config.repository, number: 7 });
  assert(alphaPage.content.includes(a.config.repository + '#7'));
  assert(
    (
      await shell(importedIssue.post, 'item', { repository: b.config.repository, number: 7 })
    ).content.includes('unavailable')
  );
  assert(
    (
      await shell(adopted.post, 'item', { repository: b.config.repository, number: 7, view: 'feedback' })
    ).content.includes('preview · Ready')
  );
  const currentFeedback = await readFeedback();
  assert(
    currentFeedback.includes('preview · Ready') && currentFeedback.includes('Dismissed by GitHub user 558')
  );
  assert(!currentFeedback.includes('Building') && !currentFeedback.includes('[approved]'));
  const oldDeploy=b.deployment(7,now,b.head,41,81,'failure');
  const {workflow_run,...statusOnly}=oldDeploy;
  assert.equal(await b.send(host.board.factoryPort!,'deployment_status',statusOnly),204);
  const deps=()=>shell(adopted.post,'item',{repository:b.config.repository,number:7,view:'deployments'});
  assert((await deps()).content.includes('No linked deployment events'));
  await restart();
  const {deployment_status,...created}=oldDeploy;
  assert.equal(await b.send(host.board.factoryPort!,'deployment',created),204);
  const latest=b.deployment(7,now+3000,next,42,82,'success');
  assert.equal(await b.send(host.board.factoryPort!,'deployment_status',latest),204);
  assert.equal(await b.send(host.board.factoryPort!,'deployment_status',statusOnly),204);
  const timeline=await deps();
  assert(timeline.content.includes('failure') && timeline.content.includes('different revision') &&
    timeline.content.includes('success') && timeline.content.includes('current PR head'));
  // Exercise the member flow in each adopted subject using the real Discord audience.
  const inline=b.inline(7,now);
  inline.comment.created_at=inline.comment.updated_at=new Date(now).toISOString();
  assert.equal(await b.send(host.board.factoryPort!,'pull_request_review_comment',inline),204);
  for(const [repo,post] of [[a,importedIssue.post],[b,adopted.post]] as const) {
    const options={repository:repo.config.repository,number:7};
    const permission=await shell(post,'reply-access',{...options,author:discord.bot,access:'allow'});
    assert(permission.controls[0],permission.content);
    assert((await shell(post,'',{},permission.controls[0].custom_id)).content.includes('Confirmed'));
    for(const selected of repo===a?[null]:[null,701]) {
      const draft=await shell(post,'reply',{...options,...(selected && {inline:selected}),text:'Reply pilot '+repo.name+(selected?' inline':' timeline')});
      const send=draft.controls[0];
      assert(send,draft.content);
      replyProvider!.loseResponse=!!selected;
      const sent=await shell(post,'',{},send.custom_id);
      if(!selected) {assert(sent.content.includes('Delivered'),sent.content);continue;}
      assert(sent.content.includes('Awaiting GitHub confirmation'),sent.content);
      await restart();
      const id=send.custom_id.split(':').at(-1)!;
      const saved=await shell(post,'receipt',{id});
      assert(saved.controls[0]);
      const checked=await shell(post,'',{},saved.controls[0].custom_id);
      assert(checked.content.includes('#discussion_r2000'),checked.content);
      const echo=structuredClone(inline), remote=replyProvider!.sent.at(-1)!.comment;
      Object.assign(echo.comment,{body:remote.body,id:remote.id,user:{id:7801,login:'fixture-reply[bot]'}});
      echo.sender=echo.comment.user;
      assert.equal(await b.send(host.board.factoryPort!,'pull_request_review_comment',echo),204);
      assert.equal(host.store.db.query('SELECT 1 FROM board_factory_feedback WHERE mapping=? AND objectId=?').get(beta.proposal,remote.id),null);
    }
  }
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
        currentHead: string | null;
      },
      [string, number]
    >(
      `
    SELECT c.channel,m.message card,c.task,c.id proposal,c.reviewer,d.id delivery,i.created,d.at received,d.digest,i.head currentHead
    FROM board_factory_changes c JOIN board_managed_cards m ON m.id=c.task JOIN board_factory_items i ON i.mapping=c.id
    JOIN board_factory_deliveries d ON d.mapping=c.id AND d.number=i.number
    JOIN board_factory_actions a ON a.forum=d.forum AND a.repo=d.repo AND a.delivery=d.id AND a.action='opened'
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
  // Older sealed pilots contain the original import rehearsal only.
  const previous = verify ? await Bun.file(join(root, 'result.json')).json() : undefined;
  const withCI = !verify || !!previous.ci;
  const withFeedback = !verify || !!previous.feedback;
  const withDeployments = !verify || !!previous.deployments;
  const itemPost = host.board.factory!.posts.destination(beta.proposal, 7);
  const issuePost = host.board.factory!.posts.destination(alpha.proposal, 7);
  const withControls = !verify || !!previous.itemControls;
  let itemControls;
  if (!verify || previous.itemPost) {
    assert(itemPost && itemPost.post !== beta.channel);
    const starter = await discord.read(itemPost.post, itemPost.post);
    assert(
      starter.content.includes('https://github.com/' + b.config.repository + '/pull/7') &&
        starter.content.includes(beta.proposal)
    );
    if (withControls) {
      assert(issuePost);
      const issueStarter = await discord.read(issuePost.post, issuePost.post);
      assert(issueStarter.content.includes('https://github.com/' + a.config.repository + '/issues/7'));
      assert(
        (
          await shell(issuePost.post, 'item', { repository: a.config.repository, number: 7 })
        ).content.includes('unavailable')
      );
      const control = 'dx:factory:subject:' + beta.proposal + ':activity:1';
      assert(JSON.stringify(starter.components).includes(control));
      const detail = await shell(itemPost.post, '', {}, control);
      const reviews = detail.controls.find((b) => b.label === 'Reviews and comments');
      assert(reviews);
      const page = await shell(itemPost.post, '', {}, reviews.custom_id);
      assert(
        page.content.includes('preview · Ready') && page.content.includes('Dismissed by GitHub user 558')
      );
      assert((await shell(issuePost.post, '', {}, reviews.custom_id)).content.includes('unavailable'));
      itemControls = { starter: control, feedback: reviews.custom_id };
      if (verify) {
        assert.deepEqual(issuePost, previous.issuePost);
        assert.deepEqual(itemControls, previous.itemControls);
      }
    }
    if (verify) assert.deepEqual(itemPost, previous.itemPost);
    for (const destination of issuePost ? [issuePost, itemPost] : [itemPost]) {
      const card = host.store.db
        .query<{ message: string }, [string]>('SELECT message FROM board_managed_cards WHERE id=?')
        .get(destination.task);
      assert(
        card &&
          JSON.stringify((await discord.read(destination.post, card.message)).components).includes(
            destination.task
          )
      );
      publicIds.push(destination.post, destination.task, card.message);
      const messages = (await host.adapter.client.rest.get(Routes.channelMessages(destination.post), {
        query: new URLSearchParams({ limit: '100' })
      })) as APIMessage[];
      const own = messages.filter((m) => m.author.id === discord.bot);
      assert.deepEqual(own.map((m) => m.id).sort(), [destination.post, card.message].sort());
      assert(
        !JSON.stringify(own).includes('fixture-reviewer') && !JSON.stringify(own).includes('preview · Ready')
      );
    }
  }
  assert(beta.currentHead);
  const ci = withCI
    ? (await shell(beta.channel, 'item', { repository: b.config.repository, ...number, view: 'ci' })).content
    : undefined;
  if (withCI) {
    assert.notEqual(beta.currentHead, b.head);
    assert(ci?.includes('success · [Run 502') && !ci.includes('Run 501'));
  }
  const feedback = withFeedback
    ? (await shell(beta.channel, 'item', { repository: b.config.repository, ...number, view: 'feedback' }))
        .content
    : undefined;
  if (withFeedback) {
    assert(feedback);
    assert(feedback?.includes('preview · Ready') && feedback.includes('Dismissed by GitHub user 558'));
    assert(!feedback.includes('[approved]') && !feedback.includes('Building'));
    assert(
      (
        await shell(alpha.channel, 'item', { repository: b.config.repository, ...number, view: 'feedback' })
      ).content.includes('unavailable')
    );
  }
  assert(
    (await shell(beta.channel, 'item', { repository: b.config.repository, ...number })).content.includes(beta.currentHead)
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
  const accepted = host.store.db
    .query<{ at: number }, [string]>('SELECT at FROM board_factory_deliveries WHERE mapping=?')
    .all(beta.proposal);
  assert.equal(accepted.length, withDeployments ? 13 : replyProvider ? 10 : withFeedback ? 9 : withCI ? 5 : 1);
  const replies=replyProvider && host.store.db.query<{id:string;repository:string;channel:string;parent:number|null;remote:number;delivered:number},[]>(
    'SELECT id,repository,channel,parent,remote,delivered FROM board_factory_replies ORDER BY rowid').all();
  if(replyProvider && replies) {
    assert.deepEqual(replyProvider.sent.map(x=>[x.repo,x.path]),[
      [a.config.repository,'/issues/7/comments'],[b.config.repository,'/issues/7/comments'],[b.config.repository,'/pulls/7/comments/700/replies']]);
    assert.deepEqual(replies.map(x=>[x.repository,x.channel,x.parent,x.remote,x.delivered]),[
      [a.config.repository,issuePost!.post,null,2000,1],[b.config.repository,itemPost!.post,null,2000,1],[b.config.repository,itemPost!.post,700,2000,1]]);
    if(verify) assert.deepEqual(replies,previous.replies);
  }
  const cutoff = Date.now() - 7 * 86400000,
    count = accepted.filter((r) => r.at >= cutoff).length;
  const weekly =
    count === 0 ? '0 events on 0 items' : count + (count === 1 ? ' event' : ' events') + ' on 1 item';
  assert((await shell(beta.channel, 'status')).content.includes(weekly));
  const overview = await shell(discord.forum, 'overview', { view: 'open-pulls' });
  assert(
    overview.content.includes('1 repository · 1 open PR') &&
      overview.content.includes(b.config.repository + '#7') &&
      !overview.content.includes(a.config.repository)
  );
  if(itemPost) assert(overview.content.includes('<#'+itemPost.post+'>'));
  let deployments;
  if(withDeployments) {
    assert(itemPost);
    const starter=await shell(itemPost.post,'',{},'dx:factory:subject:'+beta.proposal+':activity:1');
    const control=starter.controls.find(c=>c.label==='Deployments');
    assert(control);
    deployments=(await shell(itemPost.post,'',{},control.custom_id)).content;
    assert(deployments.includes('failure') && deployments.includes('different revision') && deployments.includes('deployment 42'));
    assert((await shell(alpha.channel,'',{},control.custom_id)).content.includes('unavailable'));
    if(verify) assert.equal(previous.deployments,deployments);
  }
  for (const post of postIds) {
    const messages = (await host.adapter.client.rest.get(Routes.channelMessages(post), {
      query: new URLSearchParams({ limit: '100' })
    })) as APIMessage[];
    assert(!JSON.stringify(messages).includes('Aqua sky'));
    assert(!JSON.stringify(messages).includes('fixture-reviewer'));
    assert(!JSON.stringify(messages).includes('preview · Ready'));
    assert.equal(messages.filter((m) => m.author.id === discord.bot).length, 2);
  }
  const current = host.board.writerHandoff()!;
  if (current.state === 'native') await cli('drain');
  const sealed = await cli('seal-native', current.ticket);
  assert.equal(await b.send(host.board.factoryPort!, 'issues', b.item(8, Date.now())), 503);
  const repoArg = JSON.stringify([...postIds,...(itemPost?[itemPost.post]:[]),...(issuePost?[issuePost.post]:[])]),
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
      (user, post, mode, message) => discordDecisionAccess(host.adapter.client, config, user, post, mode, message),
      undefined,undefined,replyProvider
    );
    try {
      if(replies) {
        const r=replies.at(-1)!;
        assert.equal((await board.factory!.replies.receipt(discord.bot,r.channel,r.id)).delivered,1);
        await assert.rejects(board.factory!.replies.receipt(discord.bot,alpha.channel,r.id),/unavailable/);
      }
      const item = await board.factory!.item(discord.bot, beta.channel, b.config.repository, 7, 1, 'feedback');
      assert.equal(item.item.head, beta.currentHead);
      if (itemPost) {
        const recoveredPost = board.factory!.posts.destination(beta.proposal, 7);
        assert.deepEqual(recoveredPost, itemPost);
        const detail = await board.factory!.item(
          discord.bot,
          itemPost.post,
          b.config.repository,
          7,
          1,
          'feedback'
        );
        assert.deepEqual(detail.feedback, item.feedback);
      }
      if (withCI) {
        if(withDeployments) {
          const d=await board.factory!.item(discord.bot,itemPost!.post,b.config.repository,7,1,'deployments');
          assert.deepEqual(d.deployments.map(x=>[x.deploymentId,x.state,x.sha]),[
            [42,'success',beta.currentHead],[41,'failure',b.head],[41,'requested',b.head]]);
        }
        assert.equal(item.workflows.length, 1);
        assert.equal(item.workflows[0]?.runId, 502);
        assert.equal(item.workflows[0]?.conclusion, 'success');
      }
      let inline, environment;
      if (withFeedback) {
        assert.equal(item.feedback.length, 2);
        assert(
          item.feedback.some((row) => row.objectId === 901 && row.state === 'dismissed' && row.sender === 558)
        );
        assert(item.feedback.some((row) => row.objectId === 701 && row.excerpt === 'preview · Ready'));
        board.listen(restored.directory);
        if(withDeployments) {
          const follow=b.deployment(7,Date.now()+1000,beta.currentHead!,43,83);
          assert.equal(await b.send(board.factoryPort!,'deployment_status',follow),204);
          const source=await host.adapter.client.channels.fetch(itemPost!.post);
          assert(source?.isThread() && source.parentId===discord.forum);
          const privateDetail=await scriptedFactoryInteraction(new DiscordAdapter(config,db,board),discord.guild,
            source,discord.bot,'item',{repository:b.config.repository,number:7,view:'deployments'});
          environment=privateDetail.controls.find(c=>c.label==='Environment · status 83')?.url;
          assert.equal(environment,follow.deployment_status.environment_url);
        }
        const codeComment = b.inline(7, beta.created);
        assert.equal(await b.send(board.factoryPort!, 'pull_request_review_comment', codeComment), 204);
        const detail = await board.factory!.item(
          discord.bot,
          beta.channel,
          b.config.repository,
          7,
          1,
          'feedback'
        );
        const row = detail.feedback.find((row) => row.kind === 'inline');
        assert(
          row &&
            row.path === 'src/receipts.ts' &&
            row.line === 12 &&
            row.parent === 700 &&
            row.head === b.head
        );
        inline = { id: row.objectId, head: row.head, path: row.path, line: row.line, parent: row.parent };
      }
      if (withControls) {
        assert(issuePost && itemPost);
        assert.deepEqual(board.factory!.posts.destination(alpha.proposal,7),issuePost);
        await assert.rejects(board.factory!.postItem(discord.bot,issuePost.post,alpha.proposal,1,'activity'),/unavailable/);
        // Exercise a first-arriving full review in the restored registry without publishing another guild post.
        const review=b.review(9,Date.now());
        review.review.id=909;
        assert.equal(await b.send(board.factoryPort!,'pull_request_review',review),204);
        const first=await board.factory!.item(discord.bot,beta.channel,b.config.repository,9,1,'feedback');
        assert.equal(first.item.kind,'pull');
        assert.equal(first.feedback[0]?.objectId,909);
        assert.equal(first.actions.length,0);
        assert.equal(board.factory!.posts.counts(beta.proposal).waiting,1);
        assert.equal(host.board.factory!.posts.counts(beta.proposal).waiting,0);
      }
      await assert.rejects(board.factory!.item(discord.bot, alpha.channel, a.config.repository, 7), /unavailable/);
      recovery = {
        registrySha256: restored.registrySha256,
        verifiedHead: item.item.head, environment,
        ...(withControls ? { reviewFirst:{number:9,reviewId:909,newPostRequests:1},issuePost, itemPost } : {}),
        inline,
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
    ci,
    feedback,
    deployments,
    replies,
    itemPost,issuePost,itemControls,
    duplicateDelivery: delivery,
    receiptCounts: { alpha: 1, beta: accepted.length },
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
