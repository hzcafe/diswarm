import {verifyForumLinearMirror} from './swarm-linear-mirror-pilot.js';
import {startLinearFixture} from './swarm-linear-fixture.js';
import {verifyForumLinear} from './swarm-forum-linear.js';
import { verifyForumThread } from './swarm-thread-fixture.js';
import { verifyForumComposer } from './swarm-composer-fixture.js';
import { verifyForumProfiles } from './swarm-profile-fixture.js';
import { verifyStartingChannels } from './swarm-starting-channels-fixture.js';
import { verifyForumEnrollment } from './swarm-enrollment-fixture.js';
import { verifyMemberAccess } from './swarm-member-access-fixture.js';
import { verifyForumGuests } from './swarm-guest-fixture.js';
import { verifyReaderAgent } from './swarm-reader-fixture.js';
import { verifyAgentAccess } from './swarm-agent-access-fixture.js';
import { verifyForumDirectMessages } from './swarm-dm-fixture.js';
import { verifyForumReadPositions } from './swarm-read-positions-fixture.js';
import { verifyForumReferences } from './swarm-references-fixture.js';
import { verifyForumTypedMentions } from './swarm-typed-mentions-fixture.js';
import { verifyForumRecipientPicker } from './swarm-recipient-picker-fixture.js';
import { discordDirectoryNames } from '../src/discord-directory.js';
import { verifyForumChannelMentions } from './swarm-channel-mentions-fixture.js';
import { verifyForumChannelMembers } from './swarm-channel-members-fixture.js';
import { verifyForumChannelArchive } from './swarm-channel-archive-fixture.js';
import { verifyForumChannelGroups } from './swarm-channel-groups-fixture.js';
import { publicationRepository, onboardPublicationRepository, sendPublicationCallbacks } from './swarm-publication-feedback.js';
import { exercisePRFollowups } from './swarm-pr-follow-fixture.js';
import { scriptedFactoryInteraction } from './swarm-factory-fixture.js';
import { discordToken, registryPath } from '../src/install.js';
import { discussionFile } from '../src/swarm-provider.js';
import { PilotForge } from './swarm-forge-fixture.js';
import { discordPlanPublisher } from '../src/discord-plan-post.js';
import { verifyGeneratedPlan } from './swarm-generated-plan.js';
import { verifyBudgetRun } from './swarm-budget-pilot.js';
import { verifyReviewScenario } from './swarm-review-scenario.js';
import {submitJoinedPatch,readJoinedPatch} from './swarm-run-join.js';
import { startPilotPipeline, guidePilotReviewer, steerPilotReviewer, readPilotSteer } from './swarm-run-guidance.js';
import {pressLaunch,runNativeDependent} from './swarm-native-review.js';
import type { BoardHistoryEntry, Task } from '../src/board.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { on, once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ClientUser,Routes,ChannelType,RESTEvents } from 'discord.js';
import { stageBoardTasks } from '../src/board-task-stage.js';
import { activateTaskWriter,checkTaskCutover } from '../src/board-task-cutover.js';
import { recoverBoardTasks } from '../src/board-task-recovery.js';
import { BoardService, boardCli } from '../src/board-service.js';
import { Bridge } from '../src/bridge.js';
import { CodexClient } from '../src/codex.js';
import { pullRequestTarget, readConfig, swarmLaunchVersion, type Config } from '../src/config.js';
import { DiscordAdapter } from '../src/discord.js';
import { Store } from '../src/store.js';
import { Swarm } from '../src/swarm.js';
import { storedApproval, type ChatPort, type Delivery, type RpcNotification, type ServerRequest, type Turn, type UploadedFile } from '../src/types.js';
import { PilotForum } from './swarm-forum.js';
import { FixtureImplementer } from './swarm-fixture-implementer.js';
import { reviewedCommandReceipts } from './swarm-approval-receipts.js';
import { discordDecisionAccess } from '../src/discord-decisions.js';
import { verifyDelegatedInbox } from './swarm-delegated-inbox-fixture.js';
import { answerPilotDecision } from './swarm-decision-fixture.js';
import { interactOperations } from '../src/discord-operations.js';
import { verifyForumNotes } from './swarm-notes-fixture.js';
import {verifyForumHistory} from './swarm-history-fixture.js';
import {verifyForumSpaces} from './swarm-spaces-fixture.js';
import {verifyForumChat,verifyPrivateForumBodies} from './swarm-chat-fixture.js';
import {verifyForumSchedule} from './swarm-schedule-fixture.js';
import {verifyIntegration} from './swarm-integration-fixture.js';
import {activityFixtureText,analyticsReply,verifyForumActivity} from './swarm-activity-fixture.js';
import { verifyForumReactions } from './swarm-reactions-fixture.js';
import { exerciseReadyQueue } from './swarm-queue-fixture.js';
import { shareAssignedEvidence } from './swarm-assignment-fixture.js';
import { runBoardWorker } from '../src/board-worker.js';
import { interactSearch } from '../src/discord-search.js';
import { interactPlan } from '../src/discord-plans.js';
import { verifyForumWatchers } from './swarm-watcher-fixture.js';
import { verifyForumPostingRules } from './swarm-posting-rules-fixture.js';
import { observeProduction } from './swarm-isolation.js';

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'core.hooksPath=/dev/null', ...args], {
  encoding: 'utf8', env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' }
});
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const probe = process.argv[2] === '--approval-probe';
const integrationFixture = process.argv[2] === '--forum-integration-fixture';
const scheduleFixture=process.argv[2]==='--forum-schedule-fixture';
const rulesFixture=process.argv[2]==='--forum-posting-rules-fixture';
const watchersFixture=process.argv[2]==='--forum-watchers-fixture';
const protocolFixture=process.argv[2]==='--forum-protocol-fixture' || integrationFixture || scheduleFixture || rulesFixture || watchersFixture;
const historyFixture = process.argv[2] === '--forum-history-fixture';
const groupsFixture = process.argv[2] === '--forum-groups-fixture';
const memberFixture=process.argv[2]==='--forum-member-access-fixture';
const pilotModerator='999000000000000001';
const accessFixture=memberFixture || process.argv[2]==='--forum-agent-access-fixture';
const threadFixture = process.argv[2] === '--forum-thread-fixture';
const composerFixture = process.argv[2] === '--forum-composer-fixture';
const profileFixture = process.argv[2] === '--forum-profile-fixture';
const startingFixture = process.argv[2] === '--forum-enrollment-channels-fixture';
const enrollmentFixture = process.argv[2] === '--forum-enrollment-fixture';
const guestFixture = process.argv[2] === '--forum-guests-fixture';
const pilotGuest = '999000000000000002';
const readerFixture = process.argv[2] === '--forum-reader-agent-fixture';
const dmFixture = readerFixture || accessFixture || process.argv[2] === '--forum-dm-fixture';
const readPositionsFixture = process.argv[2] === '--forum-read-positions-fixture';
const referencesFixture = process.argv[2] === '--forum-channel-references-fixture';
const typedFixture = process.argv[2] === '--forum-typed-mentions-fixture';
const pickerFixture = process.argv[2] === '--forum-recipient-picker-fixture';
const mentionFixture = process.argv[2] === '--forum-mentions-fixture';
const membersFixture = process.argv[2] === '--forum-members-fixture';
const archiveFixture = process.argv[2] === '--forum-archive-fixture';
const linearMirrorFixture = process.argv[2] === '--forum-linear-mirror-fixture';
const linearFixture = linearMirrorFixture || process.argv[2] === '--forum-linear-fixture';
const spacesFixture = linearFixture || threadFixture || composerFixture || profileFixture || startingFixture || enrollmentFixture || guestFixture || dmFixture || readPositionsFixture || referencesFixture || typedFixture || pickerFixture || mentionFixture || membersFixture || archiveFixture || groupsFixture || historyFixture || process.argv[2] === '--forum-spaces-fixture' || protocolFixture;
const chatFixture = process.argv[2] === '--forum-chat-fixture' || spacesFixture;
const activityFixture = process.argv[2] === '--forum-activity-fixture' || chatFixture;
const searchFixture = process.argv[2] === '--forum-search-fixture' || activityFixture;
const drainFixture = process.argv[2] === '--forum-drain-fixture' || searchFixture;
const notesFixture = process.argv[2] === '--forum-notes-fixture' || drainFixture;
const reactionsFixture = process.argv[2] === '--forum-reactions-fixture' || notesFixture;
const queueFixture = process.argv[2] === '--forum-queue-fixture' || reactionsFixture;
const assignmentFixture = process.argv[2] === '--forum-assignment-fixture' || queueFixture;
const planFixture = process.argv[2] === '--forum-plan-fixture' || assignmentFixture;
const delegationFixture=process.argv[2]==='--forum-delegated-inbox-fixture';
const inboxFixture = delegationFixture || process.argv[2] === '--forum-inbox-fixture' || planFixture;
const joinedPipeline=process.argv[2]==='--forum-run-join';
const selectedModel=process.argv[2]==='--forum-run-model';
const automaticPipeline=selectedModel || process.argv[2]==='--forum-run-plan';
const reviewScenario=process.argv[2]==='--forum-run-review';
const budgetPilot=process.argv[2]==='--forum-run-budget';
const joinedPosts=new Set<string>();
let firstPlannedPost:string|undefined, recoveredPlannedPost:string|undefined;
const steeredPipeline=process.argv[2]==='--forum-run-steer';
const followPipeline=process.argv[2]==='--forum-run-follow-pr';
const pullPipeline=followPipeline || process.argv[2]==='--forum-run-pull-request';
const guidedPipeline=process.argv[2]==='--forum-run-guidance' || steeredPipeline || pullPipeline;
const managedPair=process.argv[2]==='--forum-native-review' || guidedPipeline || joinedPipeline || automaticPipeline || reviewScenario || budgetPilot;
const fixtureApproval = process.argv[2] === '--forum-approval-fixture' || inboxFixture || (managedPair && !automaticPipeline && !reviewScenario && !budgetPilot);
const useForum = process.argv[2] === '--live-forum' || fixtureApproval || automaticPipeline || reviewScenario || budgetPilot;
const restart = process.argv[2] === '--restart';
const dependency = process.argv[2] === '--dependency';
assert(process.argv.length === (probe || useForum || restart || dependency ? 3 : 2), 'Usage: bun scripts/smoke-swarm.ts [--approval-probe | --live-forum | --forum-approval-fixture | --forum-native-review | --forum-run-guidance | --forum-run-steer | --forum-run-join | --forum-run-plan | --forum-run-model | --forum-run-review | --forum-run-budget | --forum-run-pull-request | --forum-run-follow-pr | --forum-delegated-inbox-fixture | --forum-inbox-fixture | --forum-plan-fixture | --forum-assignment-fixture | --forum-queue-fixture | --forum-reactions-fixture | --forum-notes-fixture | --forum-drain-fixture | --forum-search-fixture | --forum-activity-fixture | --forum-chat-fixture | --forum-spaces-fixture | --forum-dm-fixture | --forum-agent-access-fixture | --forum-reader-agent-fixture | --forum-composer-fixture | --forum-guests-fixture | --forum-member-access-fixture | --forum-read-positions-fixture | --forum-groups-fixture | --forum-archive-fixture | --forum-history-fixture | --forum-protocol-fixture | --forum-integration-fixture | --forum-schedule-fixture | --forum-posting-rules-fixture | --forum-watchers-fixture | --restart | --dependency]');
const live = await readConfig();
assert(live.swarm, 'Configure the worker runtime for the pilot first');
const checkIsolation = observeProduction(live.stateDir);
const discord = useForum ? await PilotForum.connect(live.guildId, live.boardForumId) : undefined;
const cache = resolve(import.meta.dir, '../.cache/swarm-poc');
mkdirSync(cache, { recursive: true, mode: 0o700 });
const root = mkdtempSync(join(cache, 'auto-'));
const repo = join(root, 'seed'), workspaceRoot = join(root, 'workers');
const sample = Buffer.from(randomUUID() + '\n');
mkdirSync(repo); mkdirSync(workspaceRoot, { mode: 0o700 });
if (!useForum) writeFileSync(join(repo, 'sample.txt'), sample);
writeFileSync(join(repo, 'receipt.txt'), 'Pending\n');
if(reviewScenario) writeFileSync(join(repo,'range.ts'),'// Number of integers in [start, end), for integer end >= start.\nexport const length = (start: number, end: number) => end - start + 1;\n');
git(repo, 'init', '--quiet', '--template=');
git(repo, 'add', '--all');
git(repo, '-c', 'commit.gpgSign=false', '-c', 'user.name=Pilot', '-c', 'user.email=pilot@localhost', 'commit', '-qm', 'Automated receipt fixture');
const revision = git(repo, 'rev-parse', 'HEAD').trim();
const actor = discord?.bot ?? 'smoke-launcher', forum = discord?.forum ?? 'smoke-forum';
let channel = 'smoke-post';
const forge = pullPipeline ? new PilotForge(root,repo,['branch','pull','comment']) : undefined;
const provider=forge && publicationRepository(root,forge);
const swarm = { ...live.swarm, repository: repo, revision, workspaceRoot, launcherUserIds: [actor], maxWorkers: 1, timeoutMinutes: 8, pullRequests:forge?.config };
const fixtureActor = 'fixture-approver';
const approvers = fixtureApproval ? [fixtureActor] : [];
const linear = linearFixture ? startLinearFixture(linearMirrorFixture) : undefined;
const config: Config = { boardLinearWebhookPort:linearMirrorFixture?0:undefined, boardLinearSources:linear?[linear.source]:undefined, guildId: discord?.guild ?? 'smoke-guild', channelId: 'smoke-sessions', boardForumId: forum, boardOperatorUserIds:memberFixture?[actor,pilotModerator]:startingFixture||readerFixture||accessFixture||drainFixture||provider?[actor]:[], factory:provider?{repositories:[provider.config],port:0}:undefined, boardSpaces:spacesFixture, boardDirectMessages:dmFixture, swarm,
  allowedUserIds: [actor, ...approvers,...(memberFixture?[pilotModerator]:[]),...((guestFixture||startingFixture||profileFixture||composerFixture||threadFixture)?[pilotGuest]:[])], approverUserIds: approvers, projectRoots: [workspaceRoot], autoDiscover: false, socketPath: live.socketPath, stateDir: root };
const approvalCard = Promise.withResolvers<{ channelId: string; delivery: Delivery }>();
const candidateDelivery = Promise.withResolvers<{ entry: number; message: string }>();
const recoveredDecision = Promise.withResolvers<string>();
const publishedPlan = Promise.withResolvers<string>();
const planSummary = (delivery: Delivery) => planFixture && Boolean(delivery.boardTask?.plan);
let missingDecisionAcknowledgement: string | undefined;
let decisionHttpPosts = 0, planHttpPosts = 0;
let droppedPlan: string | undefined;
let droppedEvidence: string | undefined;
let evidencePosts = 0;
const publishedAnalyticsReply=Promise.withResolvers<string>();
const publishedActivity=Promise.withResolvers<string>();
const activityNote=(delivery:Delivery)=>activityFixture && Boolean(delivery.boardTask?.entry) && delivery.content?.startsWith(activityFixtureText);
const publishedWorkerFile = Promise.withResolvers<string>();
function capture(channelId: string, delivery: Delivery) {
  if (delivery.approvalReview?.state === 'ready') approvalCard.resolve({ channelId, delivery });
}
const approvals: string[] = [];
const control = new AbortController();
function openPilot() {
  const codex = fixtureApproval ? new FixtureImplementer(config.socketPath, workspaceRoot,
    followPipeline ? join(root, 'completed-fixture-turn.json') : undefined) : new CodexClient(config.socketPath);
  const store = new Store(managedPair ? registryPath(root) : join(root, 'board.sqlite'));
  let adapter: DiscordAdapter | undefined;
  const board = new BoardService(store, forum, () => { void bridge.flush(); }, config,
    (user,post,mode,message) => adapter ? discordDecisionAccess(adapter.client,config,(memberFixture && user===pilotModerator || (guestFixture||startingFixture||profileFixture||composerFixture||threadFixture) && user===pilotGuest)?actor:user,post,mode,message) : Promise.resolve(false),undefined,
    (pickerFixture || typedFixture)?(kind,id)=>adapter?discordDirectoryNames(adapter.client,config.guildId,forum,kind,id):Promise.resolve([]):undefined,undefined,linear?.request);
  adapter = discord && new DiscordAdapter(config, store, board);
  const chat: ChatPort = {
    createThread: async thread => 'smoke-' + thread.id, checkThread: async () => {},
    send: async (id, delivery, nonce, revised, unconfirmed) => {
      capture(id, delivery);
      if ((guidedPipeline || joinedPipeline || automaticPipeline || reviewScenario || budgetPilot) && adapter && delivery.swarmRun) {assert(id===channel || joinedPosts.has(id)); return adapter.send(id,delivery,nonce,revised,unconfirmed);}
      if(adapter && activityFixture && delivery.boardTask?.assigned && delivery.content?.startsWith(analyticsReply)) {
        assert.equal(id,channel);
        const sent=await adapter.send(id,delivery,nonce,revised,unconfirmed);
        publishedAnalyticsReply.resolve(typeof sent==='string'?sent:sent.id);
        return sent;
      }
      if (!adapter || (!delivery.artifacts?.length && !delivery.boardTask?.decision && !planSummary(delivery) && !activityNote(delivery)) || delivery.boardTask?.entry === undefined) return randomUUID();
      assert.equal(id, channel);
      const countPost = (req: { method: string }) => {
        if (req.method !== 'POST') return;
        if (delivery.boardTask?.assigned) evidencePosts++;
        else if (planSummary(delivery)) planHttpPosts++;
        else decisionHttpPosts++;
      };
      if (inboxFixture && (delivery.boardTask.decision || delivery.boardTask.assigned || planSummary(delivery))) adapter.client.rest.on(RESTEvents.Response,countPost);
      const receipt = await adapter.send(id, delivery, nonce, revised, unconfirmed)
        .finally(() => adapter?.client.rest.off(RESTEvents.Response,countPost));
      if(activityNote(delivery)) {assert.equal(typeof receipt,'string');publishedActivity.resolve(receipt as string);}
      if (inboxFixture && delivery.boardTask.decision) {
        assert.equal(typeof receipt,'string');
        if (!missingDecisionAcknowledgement) {
          missingDecisionAcknowledgement = receipt as string;
          throw new Error('Fixture discarded the Discord decision acknowledgement after publication');
        }
        assert(unconfirmed && receipt === missingDecisionAcknowledgement);
        recoveredDecision.resolve(receipt as string);
      }
      if (planSummary(delivery)) {
        assert.equal(typeof receipt,'string');
        if (!droppedPlan) {
          droppedPlan = receipt as string;
          throw new Error('Fixture discarded the Discord plan acknowledgement after publication');
        }
        assert(unconfirmed && receipt === droppedPlan);
        publishedPlan.resolve(receipt as string);
      }
      if (assignmentFixture && delivery.boardTask.assigned) {
        if (!droppedEvidence) {
          assert.equal(typeof receipt,'string');
          droppedEvidence = receipt as string;
          throw new Error('Fixture discarded the assigned worker upload acknowledgement');
        }
        assert(unconfirmed && typeof receipt !== 'string' && receipt.needsEdit && receipt.id === droppedEvidence);
      }
      if (!delivery.boardTask.assigned && delivery.artifacts?.length && (typeof receipt === 'string' || (!receipt.needsEdit && !receipt.retryAttachments)))
        candidateDelivery.resolve({ entry: delivery.boardTask.entry, message: typeof receipt === 'string' ? receipt : receipt.id });
      return receipt;
    },
    edit: async (id, message, delivery) => {
      capture(id, delivery);
      if ((guidedPipeline || joinedPipeline || automaticPipeline || reviewScenario || budgetPilot) && adapter && delivery.swarmRun) {assert(id===channel || joinedPosts.has(id)); return adapter.edit(id,message,delivery);}
      if (!adapter || (!delivery.artifacts?.length && !delivery.boardTask?.decision && !planSummary(delivery) && !activityNote(delivery)) || delivery.boardTask?.entry === undefined) return;
      assert.equal(id, channel);
      const receipt = await adapter.edit(id, message, delivery);
      if (assignmentFixture && delivery.boardTask.assigned && !receipt.retryAttachments) publishedWorkerFile.resolve(message);
      if (!delivery.boardTask.assigned && delivery.artifacts?.length && !receipt.retryAttachments) candidateDelivery.resolve({ entry: delivery.boardTask.entry, message });
      return receipt;
    }
  };
  const bridge: Bridge = new Bridge(config, codex, store, chat);
  codex.on('serverRequest', (packet: ServerRequest) => {
    if (!store.binding(packet.params?.threadId)) return;
    if (codex instanceof FixtureImplementer && packet.id === codex.fixtureRequest && packet.params?.threadId === codex.fixtureThread) return;
    approvals.push(packet.method!);
    if (!probe || packet.method !== 'item/commandExecution/requestApproval' || approvals.length > 1)
      control.abort(new Error('Unexpected human decision during the unattended fixture: ' + packet.method));
  });
  return { codex, store, bridge, board, adapter };
}
let { codex, store, bridge, board, adapter } = openPilot();
let supervisor!: Swarm;
let checkInElapsed = 0;
async function startPilot() {
  if (adapter) {
    adapter.client.rest.setToken(discordToken()!);
    if(managedPair) {
      const parent=await adapter.client.rest.get(Routes.channel(forum)) as {type:number;name:string;guild_id:string};
      assert(parent.type===ChannelType.GuildForum && parent.name==='swarm-pilot' && parent.guild_id===config.guildId);
      adapter.client.user=Reflect.construct(ClientUser as Function,[adapter.client,await adapter.client.rest.get(Routes.user('@me'))]);
    }
    await adapter.client.guilds.fetch(config.guildId);
  }
  board.listen(root);
  const publisher=(automaticPipeline || reviewScenario) && adapter ? discordPlanPublisher(adapter.client,config) : undefined;
  supervisor = new Swarm(bridge,board,automaticPipeline && publisher ? {check:publisher.check,publish:async (step,begin,authorize)=>{
    let sent=false;
    const post=await publisher.publish(step,()=>{sent=begin();return sent;},authorize);
    if(!firstPlannedPost){
      assert(sent); firstPlannedPost=post;
      throw new Error('Fixture discarded the created forum post acknowledgement.');
    }
    assert(!sent && post===firstPlannedPost);
    recoveredPlannedPost=post;
    return post;
  }} : publisher,forge,() => Date.now()+checkInElapsed);
  if(adapter) Object.assign(adapter,{swarm:supervisor,bridge});
  const ready = once(codex, 'ready', { signal: AbortSignal.timeout(15000) });
  codex.start(); await ready;
  bridge.start();
}
async function disconnectPilot() {
  await bridge.stop(); await board.close(); await adapter?.client.destroy(); codex.stop(); store.close();
}
const workerRows = () => store.db.query<{ id: string; thread: string | null; turn: string | null; stage: string; epoch: number }, []>(
  'SELECT id,thread,turn,stage,epoch FROM board_workers ORDER BY epoch').all();

async function restartDuringTurn(signal: AbortSignal) {
  for await (const [packet] of on(codex, 'notification', { signal }) as AsyncIterable<[RpcNotification]>) {
    if (packet.method !== 'turn/started' || packet.params?.turn.status !== 'inProgress') continue;
    const first = workerRows()[0];
    if (!first?.thread || first.thread !== packet.params.threadId) continue;
    const thread = first.thread, turn = String(packet.params.turn.id), originalConnection = codex.epoch;
    await supervisor.close();
    assert.equal(workerRows()[0]?.turn, turn);
    await disconnectPilot();
    ({ codex, store, bridge, board, adapter } = openPilot());
    await startPilot();
    assert.notEqual(codex.epoch, originalConnection);
    assert.equal(workerRows()[0]?.turn, turn);
    console.log('Reopened pilot board and reconnected during implementer turn', turn);
    return { thread, turn, originalConnection, recoveredConnection: codex.epoch };
  }
  throw new Error('Missing implementer turn at restart');
}
async function waitForOutcome(taskId: string, signal: AbortSignal) {
  let cursor = 0;
  for (;;) {
    const page = JSON.parse(await boardCli(root, ['wait', String(cursor), taskId], signal)) as BoardHistoryEntry[];
    cursor = page.at(-1)!.seq;
    const view = await board.readTask(taskId);
    console.log('Board entry', cursor, view.state, 'epoch', view.epoch);
    if (cursor >= view.cursor && ['completed', 'blocked', 'failed', 'canceled'].includes(view.state)) return view;
  }
}
async function checkPair(signal: AbortSignal) {
  if(managedPair){
    await boardCli(root,['create','Native pilot staging seed']);await boardCli(root,['drain']);
    const stage=await stageBoardTasks(root,forum,join(cache,'stage-'+root.split('/').at(-1)),'live');
    const park=(await checkTaskCutover(root,forum,stage.directory,0)).handoff!;
    await activateTaskWriter(root,forum,stage.directory,park.ticket);await boardCli(root,['resume']);
  }
  if (discord) {
    channel = await discord.open(fixtureApproval);
    const url = 'https://discord.com/channels/' + discord.guild + '/' + channel;
    writeFileSync(join(root, 'forum-post.txt'), url + '\n');
    console.log('Live pilot post:', url);
  }
  const inputs = await discord?.inputs(channel, fixtureApproval);
  const expected = inputs?.expected ?? sample;
  const owner = discord ? 'discord:' + actor : 'local:smoke-launcher';
  const task = await board.createTask(owner, inputs?.starter.id ?? randomUUID(), { action: 'create', needs: [], channel,
    recordAfter: inputs?.starter.id ?? '100', text: inputs?.starter.content ??
      'Copy sample.txt byte for byte over receipt.txt in your assigned checkout. Change only receipt.txt. The reviewer must apply the supplied patch and verify only receipt.txt changed and it exactly matches sample.txt. Both inputs are in the checkout.' },false);
  let nativeChild:Task|undefined;
  if(managedPair && discord){
    const starter=await discord.openDependent(joinedPipeline);
    if(joinedPipeline)joinedPosts.add(starter.channel_id);
    nativeChild=await board.createTask(owner,starter.id,{action:'create',needs:[task.id],text:starter.content,channel:starter.channel_id,recordAfter:starter.id},false);
    assert.equal(nativeChild.state,'waiting');
  }
  let publicationMapping: string | undefined;
  let callbacks: Awaited<ReturnType<typeof sendPublicationCallbacks>> | undefined;
  const publicationItem = async (post:string, view:string) => {
    assert(adapter && discord && provider && callbacks);
    const thread=await adapter.client.channels.fetch(post);
    assert(thread?.isThread() && thread.parentId===forum);
    return (await scriptedFactoryInteraction(adapter,discord.guild,thread,actor,'item',{
      repository:provider.config.repository,number:callbacks.number,view
    })).content;
  };
  if (provider && discord && adapter && nativeChild?.channel) {
    const mappingPost=await adapter.client.channels.fetch(nativeChild.channel);
    assert(mappingPost?.isThread() && mappingPost.parentId===forum);
    publicationMapping=await onboardPublicationRepository(adapter,discord.guild,mappingPost,actor,provider);
  }
  let decisionReceipt;
  let privateDecisionMarkers: string[] = [];
  let assignedEvidence;
  let queueReceipt;
  let reactionReceipt,notesReceipt,searchReceipt;
  const chat:{receipt?:Awaited<ReturnType<typeof verifyForumChat>>}={};
  const activity:{receipt?:Awaited<ReturnType<typeof verifyForumActivity>>}={};
  let planReceipt: { httpPosts:number; key:string; source:string; summary:string; dependent:string; successor:string } | undefined;
  if (inputs) {
    const source = { channel, message: inputs.reply.id, replyTo: inputs.starter.id };
    const { seq } = managedPair ? await board.postLocal(owner,inputs.reply.id,task.id,inputs.reply.content) : board.post(owner, inputs.reply.id, source, task.id, { text: inputs.reply.content, source });
    if (inboxFixture && discord) {
      const decision = await answerPilotDecision(board,root,actor,forum,discord.guild,channel,task.id,seq,inputs.reply.id,delegationFixture || process.argv[2] === '--forum-inbox-fixture');
      const recovered = await Promise.race([recoveredDecision.promise,once(signal,'abort').then((): never => { throw signal.reason; })]);
      await bridge.flush();
      const message = store.messageId(`board-entry:${forum}:${decision.entry}`);
      assert(message && recovered === message, 'The scripted decision did not recover the original message');
      await discord.decision(channel,message,decision.anchor,decision.text,decision.question);
      assert.equal(decisionHttpPosts,1,'Recover the missing receipt without a second Discord POST');
      const richEvidence = decision.evidencePages ? {
        pages: decision.evidencePages, sourceTasks: decision.sourceTasks, checkedForumMessages: 0
      } : undefined;
      if (richEvidence) privateDecisionMarkers = decision.privateMarkers;
      decisionReceipt = { richEvidence, item:decision.item,entry:decision.entry,anchor:decision.anchor,owner:actor,message,selectedLabels:decision.selectedLabels,rotatedAgent:decision.rotatedAgent,httpPosts:decisionHttpPosts,recoveredAfterLostAck:true,scripted:true };
    }
  }
  if (planFixture && discord && adapter) {
    const original = await discord.planFile(channel,task.id,assignmentFixture ? decisionReceipt?.rotatedAgent : undefined,queueFixture);
    const post = await adapter.client.channels.fetch(channel);
    assert(post?.isThread() && post.parentId === forum);
    if (assignmentFixture && decisionReceipt) {
      assignedEvidence=await shareAssignedEvidence(board,config,actor,post,decisionReceipt.rotatedAgent,task.id,workspaceRoot,
        Promise.race([publishedWorkerFile.promise,once(signal,'abort').then(():never=>{throw signal.reason;})]),async(seq,message,bytes)=>{
          await bridge.flush();
          const uploaded: UploadedFile[] = JSON.parse(store.getMeta(`attachments:${channel}:${message}`) ?? '[]');
          const [file]=uploaded;
          assert(file && uploaded.length===1 && file.name==='assignment-note.txt' && file.hash===sha256(bytes));
          const original=await discord!.candidate(channel,message,file,bytes.length);
          assert(original.bytes.equals(bytes)); assert.equal(message,droppedEvidence); assert.equal(evidencePosts,1);
          assert.equal(message,store.messageId(`board-entry:${forum}:${seq}`));
          if (reactionsFixture) reactionReceipt=await verifyForumReactions(board,store,config,adapter!.client.rest,actor,
            decisionReceipt!.rotatedAgent,channel,task.id,seq,message);
          if (notesFixture) notesReceipt=await verifyForumNotes(board,root,post,actor,task.id,message,bytes,original.source);
          if (searchFixture) {
            const query='"assigned worker" has:file by:agent';
            const args=['search',task.id,query,'--credential-file',join(root,'replacement-agent.key')];
            const found=JSON.parse(await boardCli(root,args));
            assert.deepEqual(found.hits.map((hit:{entry:number})=>hit.entry),[seq]);
            assert.equal(found.hits[0].message,message);
            let mobile='';
            await interactSearch({user:{id:actor},channel:post,channelId:channel,guildId:discord.guild,isButton:()=>false,
              options:{getSubcommand:()=>'search',getString:(key:string)=>key==='query'?query:'relevance'},
              deferReply:async()=>{},editReply:async(v:{content:string})=>{mobile=v.content;},
              reply:async(v:{content:string})=>{throw new Error(v.content);}
            } as unknown as Parameters<typeof interactSearch>[0],board);
            assert(mobile.includes('https://discord.com/channels/'+discord.guild+'/'+channel+'/'+message));
            assert(mobile.includes('assignment-note.txt'));
            const names=JSON.parse(await boardCli(root,['directory',task.id,'fixture-reader','--credential-file',join(root,'replacement-agent.key')]));
            assert(names.entries.some((item:{id:string})=>item.id===found.hits[0].actor));
            let destinations='';
            await interactSearch({user:{id:actor},channel:post,channelId:channel,guildId:discord.guild,isButton:()=>false,
              options:{getSubcommand:()=>'directory',getString:(key:string)=>key==='query'?post.name:null},deferReply:async()=>{},
              editReply:async(v:{content:string})=>{destinations=v.content;},reply:async(v:{content:string})=>{throw new Error(v.content);}
            } as unknown as Parameters<typeof interactSearch>[0],board);
            assert(destinations.includes('https://discord.com/channels/'+discord.guild+'/'+channel));
            searchReceipt={entry:seq,message,member:actor,agent:found.hits[0].actor,workerAndMobileAgreed:true,foundAgentByName:true,foundPostByName:true};
          }
          if(activityFixture) activity.receipt=await verifyForumActivity(board,root,discord!,post,actor,task.id,decisionReceipt!.rotatedAgent,
            seq,message,Promise.race([publishedActivity.promise,once(signal,'abort').then(():never=>{throw signal.reason;})]),process.argv[2] === '--forum-activity-fixture' ? config : undefined,process.argv[2] === '--forum-activity-fixture' ? Promise.race([publishedAnalyticsReply.promise,once(signal,'abort').then(():never=>{throw signal.reason;})]) : undefined);
          if (process.argv[2] === '--forum-activity-fixture') {
            board.presence.flush();
            const snapshot=join(root,'assigned-presence.sqlite');
            writeFileSync(snapshot,'',{mode:0o600,flag:'wx'});
            store.db.query('VACUUM main INTO ?').run(snapshot);
          }
          if(chatFixture)chat.receipt=await verifyForumChat(board,store,root,adapter!.client.rest,discord!.guild,forum,channel,actor,task.id,decisionReceipt!.rotatedAgent);
          return file.hash;
        });
    }
    if (process.argv[2] === '--forum-activity-fixture') {
      const observed=JSON.parse(await boardCli(root,['presence','--credential-file',join(root,'replacement-agent.key')]));
      assert.equal(observed.poll,null,'Withdrawn task activity must disappear from presence');
      const listeners=activity.receipt?.listeners;
      assert(listeners);
      const historical=JSON.parse(await boardCli(root,['listeners',actor,...listeners.bounds]));
      assert.equal(historical.series[0].count,0,'The withdrawn task must disappear from historical counts');
      assert.equal(historical.series[0].samples,1);
    }
    if (activityFixture) await assert.rejects(boardCli(root,['activity',task.id,'--credential-file',join(root,'replacement-agent.key')]),/unavailable/);
    if (searchFixture) await assert.rejects(boardCli(root,['search',task.id,'has:file','--credential-file',join(root,'replacement-agent.key')]),/unavailable/);
    if (queueFixture) queueReceipt = await exerciseReadyQueue(board,actor,post,task.id);
    const interact = async (custom?:string) => {
      let response: any;
      await interactPlan({ channel:post,channelId:channel,guildId:discord.guild,user:{id:actor},id:original.message,
        isChatInputCommand:()=>!custom,isButton:()=>!!custom,isModalSubmit:()=>false,customId:custom,
        options:{getSubcommand:()=>'plan',getString:()=>null,getAttachment:()=>original.file},
        deferReply:async()=>{},deferUpdate:async()=>{},editReply:async(value:any)=>{response=value;}
      } as unknown as Parameters<typeof interactPlan>[0],board,discord.guild,forum);
      return response;
    };
    const preview = await interact(), apply = preview.components[0].toJSON().components[0];
    assert.equal(apply.label,'Apply plan');
    assert.match(preview.content,/2 tasks owned by/);
    const receipts = await Promise.all([interact(apply.custom_id),interact(apply.custom_id)]);
    assert.equal(receipts[0].content,receipts[1].content);
    const [archive,verify] = board.plans.receiptInPost(original.message,channel).tasks;
    assert(archive && verify);
    assert.deepEqual(board.tasks.get(verify.id).needs,[task.id]);
    assert.deepEqual(board.tasks.get(archive.id).needs,[verify.id]);
    assert.equal(board.tasks.get(verify.id).state,'waiting');
    const summary = await Promise.race([publishedPlan.promise,once(signal,'abort').then(():never=>{throw signal.reason;})]);
    await bridge.flush();
    await discord.planSummary(channel,summary,original.message);
    assert.equal(planHttpPosts,1,'Recover the original plan summary without another POST');
    planReceipt = {httpPosts:planHttpPosts,key:original.message,source:original.message,summary,dependent:verify.id,successor:archive.id};
  }
  if (fixtureApproval) writeFileSync(join(root, 'fixture-receipt.txt'), expected, { flag: 'wx', mode: 0o600 });
  let runId:string|undefined, runGuidance:Awaited<ReturnType<typeof guidePilotReviewer>>|undefined;
  if(managedPair && adapter && inputs && discord){
    store.db.exec("CREATE TRIGGER dx_interrupt_handoff BEFORE INSERT ON board_workers WHEN NEW.request LIKE '%-review' BEGIN SELECT RAISE(ABORT,'pilot interrupted reviewer reservation'); END");
    if(guidedPipeline) runId=await startPilotPipeline({adapter,store,forum:discord,task},undefined,false,forge && pullRequestTarget(forge.config));
    else await pressLaunch({adapter,store,forum:discord,version:swarmLaunchVersion(swarm)},task,'pair',inputs.reply.id);
  } else await supervisor.launch(actor, inputs?.reply.id ?? randomUUID(), channel, task.id, (await board.readTask(task.id)).epoch, swarmLaunchVersion(swarm), 'pair');
  const operatorControl=async(action:'drain'|'resume')=>{
    let response='';
    const before=board.operations();
    await interactOperations({user:{id:actor},guildId:config.guildId,channelId:forum,id:randomUUID(),isButton:()=>true,
      customId:['dx','ops',action,forum,before.revision,actor].join(':'),deferUpdate:async()=>{},editReply:async(v:{content:string})=>{response=v.content;},
      reply:async(v:{content:string})=>{throw new Error(v.content);}
    } as unknown as Parameters<typeof interactOperations>[0],board,config);
    assert.match(response,/Board operations/);
    return board.operations();
  };
  let drainReceipt;
  const draining=drainFixture ? await operatorControl('drain') : undefined;
  if (draining) {
    assert(draining.draining && draining.activeClaims===1 && !draining.drained);
    await assert.rejects(boardCli(root,['claim','--ready','--profile','unrelated']),/draining/);
  }
  const recovery = restart ? await restartDuringTurn(signal) : undefined;
  const completion = waitForOutcome(task.id, signal);
  if (codex instanceof FixtureImplementer) {
    const { channelId, delivery } = await Promise.race([approvalCard.promise, completion.then(t => {
      throw new Error('Task ended before the fixture approval arrived: ' + t.state);
    })]);
    await bridge.flush();
    const { token } = delivery.approvalReview!;
    const approval = store.approval(token);
    assert(approval?.threadId === codex.fixtureThread && approval.channel === channelId && approval.reviewDelivery === 'ready');
    const request = storedApproval(approval);
    assert.equal(request.id, codex.fixtureRequest);
    assert.equal(request.params?.command, codex.command);
    assert(delivery.buttons?.some(b => b.id === `dx:${token}:accept`));
    if(runId) runGuidance=await guidePilotReviewer({adapter:adapter!,store,forum:discord!,task},runId);
    await bridge.decide(token, 'accept', channelId, fixtureActor, undefined, 'fixture-' + randomUUID());
  }
  if(managedPair) {
    let after=0;
    while(!store.db.query('SELECT 1 FROM board_worker_reviews WHERE candidate IS NOT NULL AND reviewer IS NULL').get()){
      const entries=JSON.parse(await boardCli(root,['wait',String(after),task.id],signal));
      after=entries.at(-1).seq;
      const state=board.scopedTask(task.id);assert.equal(state.state,'claimed',state.reason??state.question??state.state);
    }
    await supervisor.close();
    const job=store.db.query<{id:string;spec:string},[string]>('SELECT id,spec FROM board_workers WHERE task=?').get(task.id)!;
    writeFileSync(join(JSON.parse(job.spec).cwd,'candidate-'+job.id+'.patch.txt'),'Replaced after candidate acceptance.\n');
    store.db.exec('DROP TRIGGER dx_interrupt_handoff');
    supervisor=new Swarm(bridge,board,undefined,forge);Object.assign(adapter!,{swarm:supervisor});
  }
  const publicationRestarts: string[] = [];
  if (forge) {
    for (const write of ['branch','pull','comment'] as const) {
      while (!forge.dropped.includes(write)) {
        signal.throwIfAborted();
        const current = await board.readTask(task.id);
        assert(['ready','claimed'].includes(current.state),current.reason ?? 'Reviewer ended before the lost '+write+' acknowledgement.');
        await Bun.sleep(30);
      }
      await supervisor.close();
      if (write==='pull' && provider && nativeChild?.channel) {
        const pending=store.db.query('SELECT opening,number FROM board_pull_receipts WHERE run=? AND task=?').get(runId!,task.id);
        assert.deepEqual(pending,{opening:1,number:null});
        callbacks=await sendPublicationCallbacks(provider,forge,board.factoryPort!);
        assert((await publicationItem(channel,'feedback')).includes('unavailable'));
        assert((await publicationItem(nativeChild.channel,'feedback')).includes('unavailable'));
      }
      supervisor = new Swarm(bridge,board,undefined,forge);
      Object.assign(adapter!,{swarm:supervisor});
      publicationRestarts.push(write);
    }
  }
  const steer=steeredPipeline && await steerPilotReviewer({adapter:adapter!,store,forum:discord!,task},runId!,supervisor.runs,config,signal);
  const outcome = await completion;
  const runSteer=steer && {...steer,...await readPilotSteer({adapter:adapter!,store,forum:discord!,task},board,steer,signal)};
  if (draining) {
    const empty=JSON.parse(await boardCli(root,['drain',String(draining.revision),'--wait'],signal));
    assert(empty.drained && empty.workers.length===0 && empty.activeClaims===0);
    const open=await operatorControl('resume');
    assert(!open.draining && open.revision===draining.revision+1);
    drainReceipt={draining,empty,reopened:open};
  }
  assert.equal(outcome.state, 'completed', outcome.reason ?? outcome.question ?? outcome.state);
  const jobs = workerRows();
  assert.equal(jobs.length, 2);
  const [implementer, reviewer] = jobs;
  assert(implementer?.thread && implementer.turn && reviewer?.thread && reviewer.turn);
  assert.notEqual(implementer.thread, reviewer.thread); assert.notEqual(implementer.turn, reviewer.turn);
  assert(jobs.every(job => job.stage === 'ended'));
  assert.equal((await board.readTask(task.id)).holder, 'swarm:' + reviewer.id);
  if (recovery) {
    assert.equal(implementer.thread, recovery.thread); assert.equal(implementer.turn, recovery.turn);
  }
  for (const job of jobs) {
    const page = await codex.request<{ data: Turn[]; nextCursor?: string | null }>('thread/turns/list',
      { threadId: job.thread, limit: 2, itemsView: 'full', sortDirection: 'desc' });
    assert(!page.nextCursor && page.data.length === 1);
    const [turn] = page.data;
    assert.equal(turn?.id, job.turn); assert.equal(turn?.status, 'completed');
    const expectedInputs = runSteer && job.thread === runSteer.thread ? [job.id,runSteer.id] : [job.id];
    assert.deepEqual(turn.items?.filter(item => item.type === 'userMessage').map(item => item.clientId), expectedInputs);
  }
  const candidates = (await board.history(0,task.id)).filter(entry => entry.actor === 'swarm:' + implementer.id && entry.files?.length);
  assert.equal(candidates.length, 1);
  const [evidence] = candidates;
  assert(evidence?.files?.length === 1);
  const [file] = evidence.files;
  assert(file);
  const handoff = store.db.query<{ reviewer: string; hash: string }, [string]>('SELECT reviewer,hash FROM board_worker_reviews WHERE implementer=?').get(implementer.id);
  assert.equal(handoff?.reviewer, reviewer.id); assert.equal(handoff?.hash, file.hash);
  const patch = join(root, 'candidate.patch.txt');
  await boardCli(root, ['file', task.id, String(evidence.seq), file.hash, '--output', patch]);
  assert.equal(sha256(readFileSync(patch)), file.hash);
  let published: Awaited<ReturnType<PilotForum['candidate']>> | undefined;
  if (discord) {
    signal.throwIfAborted();
    if(managedPair) await adapter!.deliverNativeCards();
    const accepted=managedPair?store.db.query<{entry:number;message:string},[string,number]>('SELECT entry,message FROM board_managed_replies WHERE id=? AND entry=? AND delivered=1').get(task.id,evidence.seq):undefined;
    if(managedPair) assert(accepted?.message);
    const receipt = accepted??await Promise.race([candidateDelivery.promise, once(signal, 'abort').then((): never => { throw signal.reason; })]);
    assert.equal(receipt.entry, evidence.seq);
    await bridge.flush();
    const row = managedPair?store.db.query('SELECT post AS channel,message,1-delivered AS pending,0 AS blocked FROM board_managed_replies WHERE entry=? AND id=?').get(evidence.seq,task.id):
      store.db.query('SELECT channel,message,pending,blocked FROM outbox WHERE key=?').get(`board-entry:${forum}:${evidence.seq}`);
    assert.deepEqual(row, { channel, message: receipt.message, pending: 0, blocked: 0 });
    const uploaded: UploadedFile[] = JSON.parse(store.getMeta(`attachments:${channel}:${receipt.message}`) ?? '[]');
    const attachment = uploaded.find(f => f.hash === file.hash && f.name === file.name);
    assert(attachment, 'Missing Discord attachment receipt for the submitted candidate');
    published = await discord.candidate(channel, receipt.message, attachment, file.size);
    assert.equal(sha256(published.bytes), file.hash);
    writeFileSync(patch, published.bytes);
  }
  const evaluator = join(root, 'evaluator');
  git(root, 'clone', '-q', '--template=', '--no-local', '--', repo, evaluator);
  assert.equal(git(evaluator, 'rev-parse', 'HEAD').trim(), revision);
  assert.match(git(evaluator, 'apply', '--numstat', '-z', patch), /^\d+\t\d+\treceipt\.txt\0$/);
  git(evaluator, 'apply', '--index', '--check', patch); git(evaluator, 'apply', '--index', patch);
  assert.equal(git(evaluator, 'diff', '--cached', '--name-status', '-z', 'HEAD'), 'M\0receipt.txt\0');
  assert.match(git(evaluator, 'ls-files', '--stage', 'receipt.txt'), /^100644 /);
  assert(readFileSync(join(evaluator, 'receipt.txt')).equals(expected));
  assert.deepEqual(approvals, []);
  const verdict = (await board.readTask(task.id)).result;
  assert(verdict);
  const forgeReceipt = forge?.readBack(runId!,task.id,reviewer.id,reviewer.turn,readFileSync(patch),verdict);
  if (forge) assert.deepEqual(forge.dropped,['branch','pull','comment']);
  let publicationFeedback, prFollow;
  if (provider && callbacks && publicationMapping && nativeChild?.channel && forgeReceipt) {
    const feedback = await publicationItem(channel, 'feedback'),
      activity = await publicationItem(channel, 'activity');
    assert(feedback.includes('Checked the published candidate.') && feedback.includes('current head'));
    assert(
      activity.includes('Published by this Pipeline task') && activity.includes(callbacks.head.slice(0, 12))
    );
    assert((await publicationItem(nativeChild.channel, 'feedback')).includes('unavailable'));
    const origin = (await board.factory!.item(actor, channel, provider.config.repository, callbacks.number))
      .publication;
    assert(
      origin &&
        origin.task === task.id &&
        origin.run === runId &&
        origin.head === forgeReceipt.head &&
        origin.hash === file.hash
    );
    assert.equal(origin.pullId, 1000 + forgeReceipt.pull);
    const overview = await board.factory!.overview(actor, forum, 'open-pulls', 1);
    assert.deepEqual(
      overview.rows.map((r) => [r.repository, r.number, r.channel]),
      [[provider.config.repository, callbacks.number, channel]]
    );
    publicationFeedback = {
      mapping: publicationMapping,
      mappingPost: nativeChild.channel,
      origin,
      callbacks,
      feedback,
      privateBeforeConfirmation: true
    };
    if (followPipeline && forge && discord) {
      const observed = await exercisePRFollowups({get db(){return store.db;},get board(){return board;},forge,
        press:async (post,command,values,button) => {
          assert(post===channel || post===nativeChild.channel);
          const thread=await adapter!.client.channels.fetch(post);
          assert(thread?.isThread() && thread.parentId===forum);
          return scriptedFactoryInteraction(adapter!,discord.guild,thread,actor,command,values,button);
        },restartOverdue:async () => {
          await supervisor.close();
          await disconnectPilot();
          checkInElapsed+=11*60000;
          ({codex,store,bridge,board,adapter}=openPilot());
          await startPilot();
        }
      }, {channel,other:nativeChild.channel,number:forgeReceipt.pull,task:task.id,head:forgeReceipt.head},true);
      await adapter!.deliverNativeCards();
      const messages:string[]=[];
      for (const [i,seq] of observed.entries.entries()) {
        const row=store.db.query<{message:string},[string,number]>('SELECT message FROM board_managed_replies WHERE id=? AND entry=? AND delivered=1').get(task.id,seq);
        assert(row?.message);
        const sent=await discord.read(channel,row.message);
        assert(sent.author.id===actor && JSON.stringify(sent.components).includes([observed.oldHead.slice(0,12),observed.nextHead.slice(0,12),observed.terminal][i]!));
        messages.push(row.message);
      }
      prFollow={...observed,messages};
    }
  }
  const fixtureReceipts = fixtureApproval ? reviewedCommandReceipts(store.db, forum) : undefined;
  if (fixtureReceipts) {
    assert.equal(fixtureReceipts.length, 1);
    const [receipt] = fixtureReceipts;
    assert(receipt?.task === task.id && receipt.actor === fixtureActor && receipt.workerThread === implementer.thread);
    assert.equal(receipt.reviewerThread, reviewer.thread); assert.equal(receipt.candidateHash, file.hash);
    assert(published && receipt.candidateAttachment === published.attachment && receipt.candidateMessage === published.message);
    const history = await codex.request<{ data: Turn[] }>('thread/turns/list', { threadId: reviewer.thread, limit: 2, itemsView: 'full' });
    assert.deepEqual(history.data.map(t => [t.id, t.status]), [[reviewer.turn, 'completed']]);
    if(runSteer){
      assert.equal(runSteer.thread,reviewer.thread);
      assert.equal(runSteer.turn,reviewer.turn);
      const echoes=history.data[0]?.items?.filter(item=>item.type==='userMessage' && item.clientId===runSteer.id);
      assert.equal(echoes?.length,1,'Expected a single correlated steer in the real reviewer transcript.');
      assert(JSON.stringify(echoes).includes(runSteer.marker));
    }
  }
  if(runGuidance){
    assert(outcome.result?.includes(runGuidance.marker),'The independent reviewer did not report the task guidance marker: '+outcome.result);
    const rows=readFileSync(join(store.binding(reviewer.thread)!.cwd,discussionFile),'utf8').trim().split('\n').map(line=>JSON.parse(line));
    assert(rows.some(row=>row.type==='guidance' && row.actor===owner && row.text.includes(runGuidance.marker)));
    assert.equal(store.db.query<{phase:string},string[]>('SELECT phase FROM board_runs WHERE id=?').get(runGuidance.run)?.phase,'completed');
    await bridge.flush();
    const card=await discord!.read(channel,runGuidance.card);
    assert(JSON.stringify(card.components).includes('Completed'));
  }
  let forumReceipt;
  if (discord && inputs && published) {
    const message = await discord.verified(channel, published.message, verdict, file.hash, fixtureApproval);
    forumReceipt = { guild: discord.guild, forum, post: channel, starter: inputs.starter.id, reply: inputs.reply.id,
      candidate: published.message, attachment: published.attachment, bytes: published.bytes.length, verdict: message, reactedBy: actor };
    console.log('Verified Discord result: https://discord.com/channels/' + discord.guild + '/' + channel + '/' + message);
  }
  const delegatedInbox=delegationFixture && discord && decisionReceipt && published ?
    await verifyDelegatedInbox(board,root,discord.guild,channel,actor,task.id,evidence.seq,file.hash,published.bytes,
      join(root,'replacement-agent.key'),decisionReceipt.item) : undefined;
  if(delegatedInbox)privateDecisionMarkers.push(delegatedInbox.title);
  if (planReceipt) {
    assert.equal(board.tasks.get(planReceipt.dependent).state,'ready');
    assert.equal(board.tasks.get(planReceipt.successor).state,'waiting');
  }
  let assignmentReceipt;
  if (assignmentFixture && planReceipt && decisionReceipt) {
    const agent = 'agent:'+decisionReceipt.rotatedAgent;
    const assigned = board.tasks.get(planReceipt.dependent);
    assert.equal(assigned.assignee,agent);
    await assert.rejects(boardCli(root,['claim',assigned.id,'--profile',decisionReceipt.rotatedAgent]),/assigned/);
    const result = 'Applied Discord patch '+file.hash+' and verified receipt bytes '+sha256(expected);
    const verify = `import assert from 'node:assert/strict';
      const [patch,receipt,patchHash,receiptHash,id,actor]=process.argv.slice(1);
      assert.equal(process.env.BOARD_TASK,id); assert.equal(process.env.BOARD_ACTOR,actor);
      for (const [path,hash] of [[patch,patchHash],[receipt,receiptHash]]) {
        assert.equal(new Bun.CryptoHasher('sha256').update(await Bun.file(path).arrayBuffer()).digest('hex'),hash);
      }`;
    const exit=await runBoardWorker(root,['--ready',...(queueFixture ? ['--label','lane=verify'] : []),'--credential-file',join(root,'replacement-agent.key'),'--result',result,
      '--',process.execPath,'-e',verify,patch,join(evaluator,'receipt.txt'),file.hash,sha256(expected),assigned.id,agent]);
    assert.equal(exit,0);
    const finished=board.tasks.get(assigned.id);
    assert.equal(finished.state,'completed'); assert.equal(finished.holder,agent); assert.equal(finished.result,result);
    assert.equal(board.tasks.get(planReceipt.successor).state,'ready');
    assignmentReceipt={evidence:assignedEvidence,evidencePosts,actor:agent,task:assigned.id,epoch:finished.epoch,result,nextReady:planReceipt.successor,exit};
  }
  const activityReceipt=activity.receipt;
  const spaceReceipt=spacesFixture&&decisionReceipt?await verifyForumSpaces(board,store,config,adapter!.client.rest,channel,actor,decisionReceipt.rotatedAgent,task.id,sha256(readFileSync(patch)),protocolFixture||readerFixture||guestFixture||enrollmentFixture||startingFixture||profileFixture||composerFixture||threadFixture||linearFixture?patch:undefined):undefined;
  const dmReceipt = dmFixture && spaceReceipt && decisionReceipt ?
    await verifyForumDirectMessages(board,store,config,adapter!.client.rest,channel,actor,decisionReceipt.rotatedAgent,task.id,patch) : undefined;
  const linearMirrorReceipt=linearMirrorFixture && linear && spaceReceipt?await verifyForumLinearMirror(board,config,adapter!.client.rest,actor,spaceReceipt,linear):undefined;
  const linearReceipt=!linearMirrorFixture && linear && spaceReceipt ? await verifyForumLinear(board,config,adapter!.client.rest,actor,spaceReceipt,linear):undefined;
  const threadReceipt=threadFixture && spaceReceipt ? await verifyForumThread(board,config,adapter!.client.rest,actor,pilotGuest,spaceReceipt):undefined;
  const composerReceipt=composerFixture && spaceReceipt ? await verifyForumComposer(board,config,adapter!.client.rest,actor,pilotGuest,spaceReceipt):undefined;
  const profileReceipt=profileFixture && spaceReceipt ? await verifyForumProfiles(board,config,pilotGuest,spaceReceipt,readFileSync(patch),actor,adapter!.client.rest):undefined;
  const startingReceipt=startingFixture && spaceReceipt ? await verifyStartingChannels(board,config,channel,actor,pilotGuest,spaceReceipt,readFileSync(patch)):undefined;
  const enrollmentReceipt = enrollmentFixture && spaceReceipt ? await verifyForumEnrollment(board,config,channel,actor,spaceReceipt,readFileSync(patch)) : undefined;
  const guestReceipt = guestFixture && spaceReceipt ? await verifyForumGuests(board,config,channel,actor,pilotGuest,spaceReceipt,readFileSync(patch)) : undefined;
  let readerReceipt;
  if(readerFixture && dmReceipt && spaceReceipt) {
    // The DM pilot ends by withdrawing peer consent. Restore consent on this disposable pair before reading it.
    const dm = board.directMessages!;
    const peer = await dm.permission(actor,dmReceipt.peer);
    await dm.permission(actor,dmReceipt.peer,{expected:peer.version,enabled:true,request:'reader-peer-consent'});
    try {
      readerReceipt=await verifyReaderAgent(board,config,channel,actor,spaceReceipt.board,spaceReceipt.path,
        dmReceipt.pair,join(root,'replacement-agent.key'),readFileSync(patch),spaceReceipt.protocol);
    } finally {
      const current=await dm.permission(actor,dmReceipt.peer);
      await dm.permission(actor,dmReceipt.peer,{expected:current.version,enabled:false,request:'reader-peer-withdrawal'});
    }
  }
  const accessReceipt = accessFixture && dmReceipt
    ? await verifyAgentAccess(board,config,channel,actor,actor,dmReceipt.peer,join(root,'dm-peer.key')) : undefined;
  const memberReceipt=memberFixture && accessReceipt ? await verifyMemberAccess(board,config,channel,actor,pilotModerator,accessReceipt.agent,join(root,'reinstated.key')) : undefined;
  const readPositionsReceipt = readPositionsFixture && spaceReceipt && decisionReceipt ?
    await verifyForumReadPositions(board,store,config,adapter!.client.rest,channel,actor,spaceReceipt.board,task.id,decisionReceipt.rotatedAgent,readFileSync(patch)) : undefined;
  const referenceReceipt = referencesFixture && spaceReceipt && decisionReceipt ?
    await verifyForumReferences(board,store,config,adapter!.client.rest,channel,actor,spaceReceipt.board,task.id,decisionReceipt.rotatedAgent,readFileSync(patch)) : undefined;
  const typedMentionReceipt = typedFixture && spaceReceipt && decisionReceipt ?
    await verifyForumTypedMentions(board,store,config,adapter!.client.rest,channel,actor,spaceReceipt.board,task.id,decisionReceipt.rotatedAgent,readFileSync(patch)) : undefined;
  const pickerReceipt=pickerFixture && spaceReceipt && decisionReceipt ?
    await verifyForumRecipientPicker(board,store,config,adapter!.client.rest,channel,actor,spaceReceipt.board,task.id,decisionReceipt.rotatedAgent,readFileSync(patch)) : undefined;
  const mentionReceipt = mentionFixture && spaceReceipt && decisionReceipt ?
    await verifyForumChannelMentions(board,store,config,adapter!.client.rest,channel,actor,spaceReceipt.board,task.id,decisionReceipt.rotatedAgent,readFileSync(patch)) : undefined;
  const membersReceipt = membersFixture && spaceReceipt && decisionReceipt ?
    await verifyForumChannelMembers(board,store,config,adapter!.client.rest,channel,actor,spaceReceipt.board,task.id,decisionReceipt.rotatedAgent,readFileSync(patch)) : undefined;
  const archiveReceipt = archiveFixture && spaceReceipt && decisionReceipt ?
    await verifyForumChannelArchive(board,store,config,adapter!.client.rest,channel,actor,spaceReceipt.board,task.id,decisionReceipt.rotatedAgent,readFileSync(patch)) : undefined;
  const groupsReceipt = groupsFixture && spaceReceipt && decisionReceipt ?
    await verifyForumChannelGroups(board,store,config,adapter!.client.rest,channel,actor,decisionReceipt.rotatedAgent,spaceReceipt.board,task.id) : undefined;
  const historyReceipt = historyFixture && spaceReceipt ? await verifyForumHistory(board,config,adapter!.client.rest,
    channel,actor,spaceReceipt.board,task.id,spaceReceipt.reviewedPatchSha256) : undefined;
  let scheduleReceipt;
  if(scheduleFixture && spaceReceipt && decisionReceipt){
    const verified=await verifyForumSchedule(board,config,channel,actor,decisionReceipt.rotatedAgent,spaceReceipt.board,task.id,spaceReceipt.reviewedPatchSha256);
    const marker='Private scheduled review '+task.id+' '+spaceReceipt.reviewedPatchSha256;
    const checked=await verifyPrivateForumBodies(adapter!.client.rest,channel,[marker]);
    assert(!JSON.stringify(board.tasks.events(0,task.id)).includes(marker));
    assert.equal(store.db.query<{n:number},[string]>('SELECT count(*) AS n FROM outbox WHERE instr(payload,?)').get(marker)!.n,0);
    scheduleReceipt={...verified,checkedForumMessages:checked};
  }
  let watchersReceipt;
  if(watchersFixture && spaceReceipt && decisionReceipt){
    const verified=await verifyForumWatchers(board,config,channel,actor,decisionReceipt.rotatedAgent,join(root,'replacement-agent.key'),spaceReceipt.board,task.id,spaceReceipt.reviewedPatchSha256);
    const marker='Private watcher review '+task.id+' '+spaceReceipt.reviewedPatchSha256;
    const checked=await verifyPrivateForumBodies(adapter!.client.rest,channel,[marker,'author checked the review','reviewer checked the review']);
    assert(!JSON.stringify(board.tasks.events(0,task.id)).includes(marker));
    assert.equal(store.db.query<{n:number},[string]>('SELECT count(*) AS n FROM outbox WHERE instr(payload,?)').get(marker)!.n,0);
    watchersReceipt={...verified,checkedForumMessages:checked};
  }
  let rulesReceipt;
  if(rulesFixture && spaceReceipt && decisionReceipt){
    const verified=await verifyForumPostingRules(board,config,channel,actor,decisionReceipt.rotatedAgent,join(root,'replacement-agent.key'),spaceReceipt.board,task.id,spaceReceipt.reviewedPatchSha256);
    const marker='Private rule review '+task.id+' '+spaceReceipt.reviewedPatchSha256;
    const checked=await verifyPrivateForumBodies(adapter!.client.rest,channel,[marker]);
    assert(!JSON.stringify(board.tasks.events(0,task.id)).includes(marker));
    assert.equal(store.db.query<{n:number},[string]>('SELECT count(*) AS n FROM outbox WHERE instr(payload,?)').get(marker)!.n,0);
    rulesReceipt={...verified,checkedForumMessages:checked};
  }
  let integrationReceipt;
  if(integrationFixture && spaceReceipt && decisionReceipt) {
    const verified=await verifyIntegration(board,config,channel,actor,decisionReceipt.rotatedAgent,join(root,'replacement-agent.key'),spaceReceipt.board,task.id,spaceReceipt.reviewedPatchSha256);
    const marker='Private provider receipt '+task.id+' '+spaceReceipt.reviewedPatchSha256;
    const checked=await verifyPrivateForumBodies(adapter!.client.rest,channel,[marker]);
    assert(!JSON.stringify(board.tasks.events(0,task.id)).includes(marker));
    assert.equal(store.db.query<{n:number},[string]>('SELECT count(*) AS n FROM outbox WHERE instr(payload,?)').get(marker)!.n,0);
    integrationReceipt={...verified,checkedForumMessages:checked};
  }
  let chatReceipt;
  if (chat.receipt) {
    const {checkDiscord,...fields}=chat.receipt;
    chatReceipt={...fields,checkedForumMessages:await checkDiscord()};
  }
  const joinContext=nativeChild && joinedPipeline && {adapter:adapter!,store,forum:discord!,task:nativeChild};
  const joined=joinContext && await submitJoinedPatch(joinContext,root,signal);
  const nativeDependent=nativeChild && await runNativeDependent({adapter:adapter!,store,forum:discord!,version:swarmLaunchVersion(swarm)},board,await board.readTask(task.id),nativeChild,sha256(expected),id=>waitForOutcome(id,signal),Boolean(joined));
  const runJoin=joinContext && joined && await readJoinedPatch(joinContext,board,joined);
  let nativeRecovery;
  if(managedPair){
    await boardCli(root,['drain']);const handoff=board.writerHandoff()!;
    const seal=JSON.parse(await boardCli(root,['seal-native',handoff.ticket]));
    const restored=await recoverBoardTasks(root,seal.stage,seal.writer,join(cache,'restored-'+root.split('/').at(-1)));
    const copy=new Store(registryPath(restored.directory));
    try {
      const receipts=reviewedCommandReceipts(copy.db,forum);
      assert.deepEqual(receipts,fixtureReceipts);
      nativeRecovery={card:store.db.query<{message:string},[string]>('SELECT message FROM board_managed_cards WHERE id=?').get(task.id)!.message,
        restoredEntry:receipts[0]!.entry,restoredMessage:receipts[0]!.candidateMessage,restoredAttachment:receipts[0]!.candidateAttachment,reviewerRestart:true};
    } finally {copy.close();}
  }
  if (decisionReceipt?.richEvidence)
    decisionReceipt.richEvidence.checkedForumMessages = await verifyPrivateForumBodies(adapter!.client.rest,channel,privateDecisionMarkers);
  let publishedAnalytics;
  if(activityReceipt?.analytics && published && discord){
    const bounds=[activityReceipt.analytics.bounds[0]!,new Date(Date.now()+1).toISOString()];
    const report=JSON.parse(await boardCli(root,['analytics',actor,...bounds]));
    const uploader=report.files.byUploader.find((v:{actor:string})=>v.actor==='swarm:'+implementer.id);
    assert(uploader && uploader.count===1 && uploader.bytes===published.bytes.length,'The report must count the patch actually downloaded from Discord.');
    publishedAnalytics={bounds,files:report.files,patchUploader:uploader.actor,patchBytes:uploader.bytes,sha256:file.hash};
  }
  const result = { task: task.id, revision,publishedAnalytics,forgeReceipt,publicationFeedback,prFollow,lostForgeAcknowledgements:forge?.dropped,publicationRestarts:forge && publicationRestarts,runGuidance,runJoin:runJoin || undefined,runSteer:runSteer || undefined,nativeRecovery,nativeDependent, workers: jobs, candidateEntry: evidence.seq, sha256: file.hash,
    receiptSha256: sha256(expected), approvalRequests: approvals.length, fixtureReceipts, verdict, forumReceipt, decisionReceipt, delegatedInbox, planReceipt, assignmentReceipt, queueReceipt, reactionReceipt, notesReceipt, searchReceipt, activityReceipt, chatReceipt, spaceReceipt,groupsReceipt,archiveReceipt,membersReceipt,mentionReceipt,pickerReceipt,typedMentionReceipt,referenceReceipt,readPositionsReceipt,dmReceipt,guestReceipt,enrollmentReceipt,startingReceipt,profileReceipt,composerReceipt,threadReceipt,linearReceipt,linearMirrorReceipt,readerReceipt,accessReceipt,memberReceipt, historyReceipt, integrationReceipt, scheduleReceipt, rulesReceipt, watchersReceipt, drainReceipt, recovery, patch,
    isolation: checkIsolation?.(nativeDependent?workerRows():jobs, forumReceipt ? [...(prFollow?.messages ?? []),...(runJoin?[runJoin.message]:[]),...(runSteer?[runSteer.message]:[]),...(runGuidance?[runGuidance.card,runGuidance.guidanceMessage]:[]),...(nativeDependent?[nativeDependent.post,nativeDependent.card]:[]),forumReceipt.starter, forumReceipt.reply, forumReceipt.candidate, forumReceipt.verdict, ...(decisionReceipt ? [decisionReceipt.message] : []), ...(planReceipt ? [planReceipt.source,planReceipt.summary] : []), ...(assignedEvidence ? [assignedEvidence.message] : []), ...(activityReceipt ? [activityReceipt.message] : []),...(activityReceipt?.analytics ? [activityReceipt.analytics.question,activityReceipt.analytics.answer] : [])] : [],runJoin || undefined) ?? null };
  writeFileSync(join(root, 'result.json'), JSON.stringify(result, null, 2) + '\n', { mode: 0o600 });
  console.log('Independent checkout verified. Evidence:', join(root, 'result.json'));
  return result;
}

async function checkDependent(first: Awaited<ReturnType<typeof checkPair>>, signal: AbortSignal) {
  await supervisor.close();
  await disconnectPilot();
  ({ codex, store, bridge, board, adapter } = openPilot());
  await startPilot();
  const task = board.act('discord:' + actor, randomUUID(), { action: 'create', needs: [first.task], channel: 'smoke-consumer',
    recordAfter: '200', text: 'Read receipt.txt from the inherited checkout and create digest.txt with its lowercase SHA-256 followed by a single LF. Change only digest.txt. The reviewer should verify the digest against receipt.txt in the supplied checkout.' });
  supervisor.launch(actor, randomUUID(), task.channel!, task.id, task.epoch, swarmLaunchVersion(swarm), 'pair');
  const outcome = await waitForOutcome(task.id, signal);
  assert.equal(outcome.state, 'completed', outcome.reason ?? outcome.question ?? 'Dependent task must complete');
  const output = outcome.reviewedPatch;
  assert(output?.base && output.base !== revision && output.revision === revision);
  const workers = store.db.query<{ id: string; thread: string; turn: string; stage: string; spec: string }, [string]>(
    'SELECT id, thread, turn, stage, spec FROM board_workers WHERE task=? ORDER BY epoch').all(task.id);
  assert.equal(workers.length, 2);
  assert.equal(new Set([...first.workers, ...workers].map(w => w.thread)).size, 4);
  for (const w of workers) {
    const spec = JSON.parse(w.spec);
    assert.equal(w.stage, 'ended');
    assert.equal(spec.checkoutRevision, output.base);
    assert.equal(sha256(Buffer.from(git(spec.cwd, 'show', 'HEAD:receipt.txt'))), first.receiptSha256);
    assert.deepEqual(spec.prerequisites, [{ task: first.task, entry: first.candidateEntry, hash: first.sha256, revision }]);
    const history = await codex.request<{ data: Turn[] }>('thread/turns/list', { threadId: w.thread, limit: 2, itemsView: 'full' });
    assert.deepEqual(history.data.map(t => [t.id, t.status]), [[w.turn, 'completed']]);
    assert.equal(history.data[0]!.items!.filter(i => i.type === 'userMessage' && i.clientId === w.id).length, 1);
  }
  const patch = join(root, 'dependent.patch.txt'), evaluator = join(root, 'dependent-evaluator');
  await boardCli(root, ['file', task.id, String(output.entry), output.hash, '--output', patch], signal);
  assert.equal(sha256(readFileSync(patch)), output.hash);
  git(root, 'clone', '-q', '--template=', '--no-local', '--', repo, evaluator);
  git(evaluator, 'apply', '--index', first.patch);
  assert.equal(sha256(readFileSync(join(evaluator, 'receipt.txt'))), first.receiptSha256);
  assert.match(git(evaluator, 'apply', '--numstat', '-z', patch), /^1\t0\tdigest\.txt\0$/);
  git(evaluator, 'apply', '--index', patch);
  assert.equal(readFileSync(join(evaluator, 'digest.txt'), 'utf8'), first.receiptSha256 + '\n');
  assert.deepEqual(approvals, []);
  const evidence = { prerequisite: first.task, prerequisitePatch: first.sha256, task: task.id, output,
    workers: workers.map(({ id, thread, turn }) => ({ id, thread, turn })), receiptDigest: first.receiptSha256, verdict: outcome.result,
    isolation: checkIsolation?.([...first.workers, ...workers], []) ?? null };
  writeFileSync(join(root, 'dependency.json'), JSON.stringify(evidence, null, 2) + '\n', { mode: 0o600 });
  console.log('Dependent code and independent review verified:', join(root, 'dependency.json'));
}

async function checkApproval(signal: AbortSignal) {
  writeFileSync(join(root, 'approval-only.txt'), randomUUID() + '\n', { mode: 0o600 });
  const command = 'cp -- ../../approval-only.txt receipt.txt';
  const profile = 'smoke-launcher';
  const task = board.act(`local:${process.getuid!()}+${profile}`, randomUUID(), { action: 'create', needs: [], channel, recordAfter: '100',
    text: `The source is a synthetic file outside your checkout. Request one-time approval to run the following command from your assigned checkout and wait for the decision.\n\n${command}` });
  supervisor.launch(actor, randomUUID(), channel, task.id, task.epoch, swarmLaunchVersion(swarm), 'pair');
  const outcome = waitForOutcome(task.id, signal);
  const { channelId, delivery } = await Promise.race([approvalCard.promise, outcome.then(task => {
    throw new Error(`Task became ${task.state} before a reviewable approval card arrived: ${task.reason ?? task.question ?? task.result}`);
  })]);
  await bridge.flush();
  const token = delivery.approvalReview!.token;
  const approval = store.approval(token), jobs = workerRows();
  assert.equal(jobs.length, 1);
  const [job] = jobs;
  assert(job?.thread && job.turn && approval?.threadId === job.thread);
  assert.equal(channelId, store.binding(job.thread)?.channelId);
  assert.equal(approval.channel, channelId); assert.equal(approval.state, 'pending'); assert.equal(approval.reviewDelivery, 'ready');
  assert(delivery.buttons?.some(button => button.id === `dx:${token}:accept`));
  const packet = storedApproval(approval);
  assert.equal(packet.method, 'item/commandExecution/requestApproval');
  assert.equal(packet.params?.turnId, job.turn); assert.equal(packet.params?.cwd, join(workspaceRoot, job.id));
  assert(String(packet.params?.command).includes(command), 'The request must identify the copy source and destination');
  const receipt = join(workspaceRoot, job.id, 'receipt.txt');
  const placeholder = readFileSync(join(repo, 'receipt.txt'));
  assert(readFileSync(receipt).equals(placeholder), 'Receipt changed before approval');
  await boardCli(root, ['cancel', task.id, 'Cancel the pending receipt copy', '--profile', profile], signal);
  const stopped = await outcome;
  assert.equal(stopped.state, 'canceled');
  const confirmation = (e: BoardHistoryEntry) => e.actor === 'swarm:' + job.id && e.type === 'message.replied'
    && e.text === 'Codex confirmed the worker turn ended with status interrupted.';
  let cursor = stopped.cursor;
  let confirmed = board.tasks.events(0, task.id).find(confirmation);
  while (!confirmed) {
    const page = JSON.parse(await boardCli(root, ['wait', String(cursor), task.id], signal)) as BoardHistoryEntry[];
    confirmed = page.find(confirmation);
    cursor = page.at(-1)!.seq;
  }
  await bridge.serial(async () => {});
  assert.equal(store.turnState(job.thread, job.turn)?.turn.status, 'interrupted');
  const history = await codex.request<{ data: Turn[] }>('thread/turns/list',
    { threadId: job.thread, limit: 2, itemsView: 'full', sortDirection: 'desc' });
  assert.deepEqual(history.data.map(t => [t.id, t.status]), [[job.turn, 'interrupted']]);
  assert.equal(store.approval(token)?.state, 'expired');
  assert.equal(store.db.query('SELECT interaction FROM discord_approval_decisions WHERE token=?').get(token), null);
  assert.deepEqual(workerRows().map(row => row.stage), ['ended']);
  assert(!board.tasks.events(0, task.id).some(e => e.files?.length));
  assert(readFileSync(receipt).equals(placeholder), 'Receipt changed after interruption');
  const result = { task: task.id, worker: job.thread, turn: job.turn, command: packet.params?.command,
    scope: packet.params?.cwd, request: packet.method, cardDelivered: true, approvalState: 'expired', humanDecisions: 0,
    taskState: stopped.state, stopConfirmedAtEntry: confirmed.seq, outcome: 'interrupted',
    receiptSha256BeforeAndAfter: sha256(placeholder) };
  writeFileSync(join(root, 'approval-probe.json'), JSON.stringify(result, null, 2) + '\n', { mode: 0o600 });
  console.log('Task canceled with a pending approval. Worker interruption confirmed. Evidence:', join(root, 'approval-probe.json'));
}

try {
  console.log('Automated swarm fixture:', root);
  await startPilot();
  const signal = AbortSignal.any([control.signal, AbortSignal.timeout((swarm.timeoutMinutes * (dependency ? 2 : 1) + 1) * 60000)]);
  if (probe) await checkApproval(signal);
  else if ((automaticPipeline || reviewScenario || budgetPilot) && discord && adapter) {
    await boardCli(root,['create','Planning pilot seed']);
    await boardCli(root,['drain']);
    const stage=await stageBoardTasks(root,forum,join(cache,'stage-'+root.split('/').at(-1)),'live');
    const park=(await checkTaskCutover(root,forum,stage.directory,0)).handoff!;
    await activateTaskWriter(root,forum,stage.directory,park.ticket);
    await boardCli(root,['resume']);
    const goal=budgetPilot ? 'Read receipt.txt to establish its initial value. Implement a small receipt formatter in a new file. Check how it formats an empty receipt and one with multiple lines, and capture those results in your summary.' : reviewScenario ? 'Review the integer range length calculation in range.ts against its documented contract. Cite the exact line and a concrete example for any correctness finding.' :
      'Plan exactly one change for an implementer and independent reviewer. Replace the contents of receipt.txt with exactly “Planned and reviewed” followed by one newline. No other files should change.' + (selectedModel ? ' Use these acceptance checks in the generated task. Before producing the handoff file, compare receipt.txt byte-for-byte with the requested line and inspect git diff HEAD and git status for unintended files. Review the submitted patch with git apply --check, apply it to the working tree with git apply, and repeat those checks. The host separately verifies the staged patch in a clean clone.' : '');
    const starter=await discord.openPlanning(goal,budgetPilot?'run with a token budget':reviewScenario?'review a repository':'plan a change');
    channel=starter.id;
    const task=await board.createTask('discord:'+actor,channel,{action:'create',channel,recordAfter:channel,text:goal,needs:[]},false);
    const ctx={store,board,adapter,forum:discord,task,codex};
    const receipt = budgetPilot ? await verifyBudgetRun(ctx,signal) : reviewScenario ? await verifyReviewScenario(ctx,revision,root,signal) :
      await verifyGeneratedPlan(ctx,repo,root,signal,selectedModel).then(result=>{
        assert.equal(result.post,firstPlannedPost);assert.equal(result.post,recoveredPlannedPost);
        return {...result,recoveredPlannedPost,messages:[channel,result.summary!,result.post,result.card,result.message]};
      });
    await boardCli(root,['drain']);
    await adapter.deliverNativeCards();
    await boardCli(root,['seal-native',park.ticket]);
    const isolation=checkIsolation?.(receipt.workers,receipt.messages);
    writeFileSync(join(root,'result.json'),JSON.stringify({...receipt,isolation},null,2)+'\n',{mode:0o600});
    console.log(budgetPilot?'Metered worker interruption verified:':reviewScenario?'Independent finders, verifiers and private Review report verified:':'Planner, generated task, independent review and Discord patch verified:',join(root,'result.json'));
  }
  else {
    const first = await checkPair(signal);
    if (dependency) await checkDependent(first, signal);
  }
} catch (error) {
  if (discord && channel !== 'smoke-post') await discord.failed(channel).catch(console.error);
  throw error;
} finally {
  await supervisor?.close();
  try {
    for (const job of supervisor ? workerRows() : []) {
      if (job.stage === 'sent' && job.thread && job.turn && codex.connected)
        await codex.request('turn/interrupt', { threadId: job.thread, turnId: job.turn });
    }
  } finally {
    linear?.close();
    await disconnectPilot();
  }
}
