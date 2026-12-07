import assert from 'node:assert/strict';
import { issueForge } from './swarm-forge-fixture.js';
import { exercisePRFollowups } from './swarm-pr-follow-fixture.js';
import { sendPublicationCallbacks } from './swarm-publication-feedback.js';
import { publicationOrigins } from '../src/factory-publications.js';
import type { FactoryChange } from '../src/factory.js';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { Database } from 'bun:sqlite';
import { ChannelType, ClientUser, Routes, type APIChannel } from 'discord.js';
import { boardCli, BoardService } from '../src/board-service.js';
import { stageBoardTasks } from '../src/board-task-stage.js';
import { activateTaskWriter, checkTaskCutover } from '../src/board-task-cutover.js';
import { Bridge } from '../src/bridge.js';
import { CodexClient } from '../src/codex.js';
import { readConfig, type Config } from '../src/config.js';
import { DiscordAdapter } from '../src/discord.js';
import { discordDecisionAccess } from '../src/discord-decisions.js';
import { discordPlanPublisher } from '../src/discord-plan-post.js';
import { discordToken, registryPath } from '../src/install.js';
import { Store } from '../src/store.js';
import { FactoryIssueReports } from '../src/factory-triage.js';
import { Swarm } from '../src/swarm.js';
import type { ChatPort, Turn, UploadedFile } from '../src/types.js';
import { FixtureRepository, scriptedFactoryInteraction } from './swarm-factory-fixture.js';
import { PilotForum } from './swarm-forum.js';
import { observeProduction } from './swarm-isolation.js';

import {readRevisionPilot} from './swarm-revision-pilot.js';
import {exerciseWorkflowRetry,verifyWorkflowRetry} from './swarm-ci-retry-pilot.js';
import { checkCommand, seedWeek, verifyWeekPilot } from './swarm-issue-regression.js';

const live = await readConfig();
assert(live.swarm);
const pilot = await PilotForum.connect(live.guildId, live.boardForumId);
assert.equal(pilot.forum, '1575691560027422740');
const isolation = observeProduction(live.stateDir);
assert(isolation);
const cache = resolve(import.meta.dir, '../.cache/swarm-poc');
mkdirSync(cache, { recursive: true, mode: 0o700 });
if (process.argv[2]==='--verify-revision') {
  assert.equal(process.argv.length,4);
  const dir=realpathSync(process.argv[3]!);
  assert(dirname(dir)===realpathSync(cache) && /^triage-[a-zA-Z0-9]+$/.test(basename(dir)));
  const db=new Database(registryPath(dir),{readonly:true});
  try {
    const rows=db.query<import('../src/pr-revisions.js').RevisionRequest,[]>("SELECT * FROM board_pr_revisions WHERE state='published'").all();
    assert.equal(rows.length,1);
    const r=rows[0]!, source=new FixtureRepository(dir,'issue-source',2101,3101,true);
    const forge=issueForge(dir,source,7);
    const native=!!db.query("SELECT 1 FROM sqlite_master WHERE name='board_managed_cards'").get() &&
      !!db.query('SELECT 1 FROM board_managed_cards WHERE id=?').get(r.task);
    const result=await readRevisionPilot(db,pilot,forge,r,native);
    const original=db.query<{id:string;thread:string},[string]>('SELECT id,thread FROM board_workers WHERE task=?').all(r.originTask);
    const proof={...result,isolation:isolation([...original,...result.jobs],[result.originMessage,...result.messages,r.post!,r.channel])};
    console.log(JSON.stringify(proof));
  }finally{db.close();}
  process.exit(0);
}
if (process.argv[2] === '--verify') {
  assert.equal(process.argv.length, 4);
  const sealed = realpathSync(process.argv[3]!);
  assert(dirname(sealed) === realpathSync(cache) && /^triage-[a-zA-Z0-9]+$/.test(basename(sealed)));
  const proof = await Bun.file(join(sealed, 'evidence.json')).json();
  const db = new Database(registryPath(sealed), { readonly: true });
  try {
    if (proof.implementation) {
      const verified = await verifyWeekPilot(db, sealed, pilot, proof);
      let revision, ciRetry;
      if (proof.pull) {
        const source = new FixtureRepository(sealed, 'issue-source', 2101, 3101, true);
        const forge = issueForge(sealed, source, 7);
        const reviewer = verified.jobs[2]!;
        const state = db.query<{json:string},[string,string]>('SELECT json FROM turn_cards WHERE threadId=? AND turnId=?').get(reviewer.thread, reviewer.turn);
        const turn: Turn = JSON.parse(state!.json).turn;
        const final = turn.items?.findLast(item => item.type === 'agentMessage' && item.phase !== 'commentary');
        assert(final && JSON.parse(final.text).summary.trim() === proof.pull.summary);
        const candidate = await pilot.candidate(proof.post, proof.candidate.message, proof.candidate.file, proof.candidate.size);
        const result = forge.readBack('issue-' + proof.task, proof.task, reviewer.id, reviewer.turn, candidate.bytes, proof.pull.summary,
          'diswarm', proof.follow ? proof.pull.provider.head : undefined);
        assert.deepEqual(result, proof.pull.provider);
        const notice = await pilot.read(proof.post, proof.pull.message);
        assert(notice.author.id === pilot.bot && JSON.stringify(notice.components).includes(proof.pull.link));
        const approval = db.query<{state:string;detail:string},[string]>('SELECT state,detail FROM board_issue_pull_approvals WHERE task=?').get(proof.task);
        assert(approval?.state === 'sent' && approval.detail === proof.pull.link);
        const mapping = db.query<FactoryChange,[string]>('SELECT c.* FROM board_factory_changes c JOIN board_issue_pull_origins o ON o.mapping=c.id WHERE o.task=?').get(proof.task);
        const [route] = publicationOrigins(db, pilot.forum, [mapping!], forge.config, result.pull);
        assert(route && route.task === proof.task && route.channel === proof.post && route.hash === verified.sha256 &&
          route.head === result.head && route.head === proof.pull.callback.head);
        if (proof.ciRetry) {
          ciRetry=await verifyWorkflowRetry(db,pilot,forge,proof.task,proof.post,proof.writer==='native',proof.ciRetry);
          assert.deepEqual(ciRetry,proof.ciRetry);
        }
        if (proof.revisionResult) {
          const row=db.query<import('../src/pr-revisions.js').RevisionRequest,[string]>('SELECT * FROM board_pr_revisions WHERE id=?').get(proof.revisionResult.id);
          assert(row);
          revision=await readRevisionPilot(db,pilot,forge,row,proof.writer==='native');
          // Older pilot receipts recorded only the patch message. Still verify their publishing-task note on Discord.
          assert.deepEqual(revision,{originMessage:revision.originMessage,...proof.revisionResult});
        }
        if (proof.follow) {
          const saved = db.query<{state:string;due:number;last:string},[string]>('SELECT state,due,last FROM board_pr_follows WHERE task=?').get(proof.task);
          assert(saved?.state === proof.follow.terminal && saved?.due === 0);
          assert.equal(JSON.parse(saved.last).head,forge.git('rev-parse',result.branch));
          assert.equal(proof.follow.messages.length,3);
          for (const [i, message] of proof.follow.messages.entries()) {
            const entry = await pilot.read(proof.post,message);
            assert(entry.author.id === pilot.bot && JSON.stringify(entry.components).includes([proof.follow.oldHead.slice(0,12),proof.follow.nextHead.slice(0,12),proof.follow.terminal][i]));
          }
        }
      }
      console.log(
        JSON.stringify({
          ...verified,
          prCheckIns: proof.follow, revision, ciRetry,
          isolation: isolation([...verified.jobs,...(revision?.jobs ?? [])], [...(ciRetry?[ciRetry.message]:[]),...(revision?[revision.originMessage,...revision.messages]:[]),...proof.sessions, proof.message, proof.candidate.message, ...(proof.pull ? [proof.pull.message] : []), ...(proof.follow?.messages ?? [])])
        })
      );
    } else {
      const job = db
        .query<
          { id: string; channel: string; thread: string; turn: string; spec: string },
          [string]
        >("SELECT id,channel,thread,turn,spec FROM board_workers WHERE task=? AND stage='ended'")
        .get(proof.task);
      assert(
        job &&
          job.thread === proof.worker.thread &&
          job.turn === proof.worker.turn &&
          job.id === proof.worker.id &&
          job.channel === proof.post &&
          job.thread &&
          job.turn
      );
      const spec = JSON.parse(job.spec);
      const report = new FactoryIssueReports(db).current(spec.triage.mapping, spec.triage.number);
      assert(report?.digest === spec.triage.report && report?.updated === spec.triage.updated);
      assert(spec.readOnly && spec.revision === proof.revision && spec.revision !== proof.unrelatedRevision);
      const answer = await pilot.read(proof.post, proof.message);
      assert(answer.author.id === pilot.bot);
      for (const value of ['issue-source fixture', 'README.md:1', spec.revision])
        assert(JSON.stringify(answer.components).includes(value));
      console.log(
        JSON.stringify({
          post: proof.post,
          message: answer.id,
          revision: spec.revision,
          isolation: isolation([job], [proof.setup, proof.post, proof.message])
        })
      );
    }
  } finally {
    db.close();
  }
  process.exit(0);
}
const resume = process.argv[2] === '--resume-native';
const armed=process.argv[2]==='--revise-armed-native-pr';
const revise = armed || ['--revise-pr','--revise-native-pr'].includes(process.argv[2] ?? '');
const follow = revise || ['--follow-pr','--follow-native-pr'].includes(process.argv[2] ?? '');
const retryCI = ['--retry-ci','--retry-native-ci'].includes(process.argv[2] ?? '');
const publish = retryCI || follow || ['--bug-pr', '--bug-native-pr'].includes(process.argv[2] ?? '');
const native = armed || resume || ['--bug-native','--bug-native-pr','--follow-native-pr','--revise-native-pr','--retry-native-ci'].includes(process.argv[2] ?? '');
const bug = publish || native || process.argv[2] === '--bug';
assert.equal(
  process.argv.length,
  resume ? 4 : bug ? 3 : 2,
  'Use --bug, --bug-native, --bug-pr, --bug-native-pr, --follow-pr, --follow-native-pr or --verify PILOT_DIRECTORY.'
);
const root = resume ? realpathSync(process.argv[3]!) : mkdtempSync(join(cache, 'triage-'));
assert(dirname(root) === realpathSync(cache) && /^triage-[a-zA-Z0-9]+$/.test(basename(root)));
let source = new FixtureRepository(root, 'issue-source', 2101, 3101, resume);
if (bug && !resume) {
  seedWeek(source.directory, revise);
  source = new FixtureRepository(root, 'issue-source', 2101, 3101, true);
}
const other = new FixtureRepository(root, 'unrelated', 2102, 3102, resume);
source.config.triageCheckout = { repository: source.directory, revision: source.head };
const forge = publish ? issueForge(root, source, 7, ['pull', 'comment']) : undefined;
const cfg: Config = {
  ...live,
  stateDir: root,
  projectRoots: [root],
  autoDiscover: false,
  allowedUserIds: [pilot.bot],
  boardOperatorUserIds: [pilot.bot],
  approverUserIds: [],
  factory: { port: 0, repositories: [source.config] },
  channelId: pilot.forum,
  swarm: {
    ...live.swarm,
    workspaceRoot: join(root, 'workers'),
    repository: other.directory,
    revision: other.head,
    maxWorkers: 1,
    launcherUserIds: [pilot.bot],
    timeoutMinutes: 5,
    pullRequests: forge?.config
  }
};
const store = new Store(registryPath(root));
const codex = new CodexClient(live.socketPath);
const allowed = new Set<string>();
const board = new BoardService(
  store,
  pilot.forum,
  () => {},
  cfg,
  (actor, channel, mode, message) => discordDecisionAccess(adapter.client, cfg, actor, channel, mode, message)
);
const adapter: DiscordAdapter = new DiscordAdapter(cfg, store, board);
const revisionPublisher=discordPlanPublisher(adapter.client,cfg);
const posts = revise ? {check:revisionPublisher.check,publish:async (...args:Parameters<typeof revisionPublisher.publish>)=>{
  const id=await revisionPublisher.publish(...args);
  allowed.add(id);
  return id;
}} : undefined;
const chat: ChatPort = {
  async createThread(thread) {
    assert(store.db.query('SELECT 1 FROM board_workers WHERE thread=?').get(thread.id));
    const session = await pilot.openPlanning(
      'Worker session for the disposable Factory issue.',
      'triage a GitHub issue'
    );
    allowed.add(session.id);
    return session.id;
  },
  async checkThread(id) {
    assert(allowed.has(id));
    await adapter.checkThread(id);
  },
  send(channel, ...args) {
    assert(allowed.has(channel));
    return adapter.send(channel, ...args);
  },
  edit(channel, ...args) {
    assert(allowed.has(channel));
    return adapter.edit(channel, ...args);
  }
};
const bridge = new Bridge(cfg, codex, store, chat, () => {});
let supervisor: Swarm | undefined;
const invoke = async (post: string, command: string, values = {}, button?: string, request?: string) => {
  assert(allowed.has(post));
  const thread = await adapter.client.channels.fetch(post);
  assert(thread?.isThread() && thread.parentId === pilot.forum && thread.guildId === pilot.guild);
  return scriptedFactoryInteraction(
    adapter,
    pilot.guild,
    thread,
    pilot.bot,
    command,
    values,
    button,
    request
  );
};
async function deliveredButton(task: string, post: string, label: string) {
  if (native) await adapter.deliverNativeCards();
  else await bridge.flush();
  const message = native
    ? store.db
        .query<{ message: string }, [string]>('SELECT message FROM board_managed_cards WHERE id=?')
        .get(task)?.message
    : store.db
        .query<{ message: string }, [string]>('SELECT message FROM outbox WHERE key=? AND pending=0')
        .get('board:' + pilot.forum + ':' + task + ':' + post)?.message;
  assert(message, 'Expected a delivered task card for ' + label);
  const actual = await pilot.read(post, message);
  const local = board.taskCard(board.inThread(post)!, native, false).buttons?.find((b) => b.label === label);
  assert(
    local && JSON.stringify(actual.components).includes(local.id),
    'The delivered card is missing ' + label
  );
  return local.id;
}
try {
  adapter.client.rest.setToken(discordToken()!);
  const parent = (await adapter.client.rest.get(Routes.channel(pilot.forum))) as APIChannel;
  assert(parent.type === ChannelType.GuildForum && parent.name === 'swarm-pilot');
  adapter.client.user = Reflect.construct(ClientUser as Function, [
    adapter.client,
    await adapter.client.rest.get(Routes.user('@me'))
  ]);
  await adapter.client.guilds.fetch(pilot.guild);
  board.listen(root);
  const previous = resume
    ? store.db
        .query<
          { id: string; channel: string },
          [number, string]
        >("SELECT id,channel FROM board_factory_changes WHERE repo=? AND forum=? AND action='onboard' AND decision='approved'")
        .get(source.id, pilot.forum)
    : null;
  if (resume) {
    assert(previous && board.writerHandoff()?.state === 'native');
    const adopted = board.factory!.posts.destination(previous.id, 7);
    assert(adopted);
    const recovered = store.db
      .query<
        { channelId: string },
        []
      >('SELECT b.channelId FROM bindings b JOIN board_workers w ON w.thread=b.threadId')
      .all();
    for (const id of [previous.channel, adopted.post, ...recovered.map((row) => row.channelId)]) {
      const post = await adapter.client.channels.fetch(id);
      assert(post?.isThread() && post.ownerId === pilot.bot && post.parentId === pilot.forum);
      allowed.add(id);
    }
  }
  supervisor = new Swarm(bridge, board, posts, forge);
  Object.assign(adapter, { bridge, swarm: supervisor });
  const ready = once(codex, 'ready', { signal: AbortSignal.timeout(15000) });
  codex.start();
  await ready;
  if (native && !resume) {
    await boardCli(root, ['create', 'Seed the disposable writer']);
    await boardCli(root, ['drain']);
    const stage = await stageBoardTasks(root, pilot.forum, root + '-stage', 'live');
    const handoff = (await checkTaskCutover(root, pilot.forum, stage.directory, 0)).handoff!;
    await activateTaskWriter(root, pilot.forum, stage.directory, handoff.ticket);
    await boardCli(root, ['resume']);
  }
  bridge.start();
  const setup = previous
    ? { id: previous.channel }
    : await pilot.openPlanning(
        'Scripted mapping approval for a disposable issue and real read-only Codex triage.',
        'review a Factory mapping'
      );
  allowed.add(setup.id);
  let mapping = previous?.id;
  if (!mapping) {
    assert.equal((await invoke(setup.id, 'create', {}, undefined, setup.id)).content, 'Accepted');
    const proposal = await invoke(setup.id, 'onboard', {
      repository: source.config.repository,
      destination: 'triage'
    });
    mapping = /Proposal `([0-9a-f-]+)`/.exec(proposal.content)?.[1];
    assert(mapping && proposal.content.includes(source.head));
    assert((await invoke(setup.id, '', {}, 'dx:factory:accept:' + mapping)).content.includes('approved'));
    const issue = source.item(7, Date.now() + 2000);
    const report = {
      ...(issue.issue as Record<string, unknown>),
      title: bug ? 'Week view omits Sunday' : 'Question about the fixture README',
      body: bug
        ? 'The seven-day calendar shows only Monday through Saturday. Opening the week view should display Monday through Sunday in order.'
        : 'What exact two words does line 1 of README.md contain? Quote the two words in the answer.'
    };
    if (forge?.issue) Object.assign(forge.issue, {title: report.title, body: report.body});
    assert.equal(
      await source.send(board.factoryPort!, 'issues', {
        ...issue,
        issue: report
      }),
      204
    );
    const publish = discordPlanPublisher(adapter.client, cfg).publish;
    await board.factory!.posts.deliver(async (...args) => {
      const post = await publish(...args);
      allowed.add(post);
      return post;
    });
  }
  const subject = board.factory!.posts.destination(mapping, 7);
  assert(subject);
  if (!resume) {
    const preview = await invoke(
      subject.post,
      '',
      {},
      await deliveredButton(subject.task, subject.post, 'Triage issue')
    );
    assert(preview.controls[0] && preview.content.includes(source.head));
    const launched = await invoke(subject.post, '', {}, preview.controls[0].custom_id);
    assert(launched.content.includes('Started read-only'), launched.content);
  }
  const deadline = Date.now() + 310000;
  while (
    Date.now() < deadline &&
    store.db
      .query(
        "SELECT 1 FROM board_workers WHERE task=? AND json_extract(spec,'$.triage.work') IS NULL AND stage<>'ended'"
      )
      .get(subject.task)
  )
    await Bun.sleep(500);
  const task = board.inThread(subject.post)!;
  if (bug) {
    let draftId = store.db
      .query<
        { work: string },
        [string]
      >("SELECT json_extract(spec,'$.triage.work') work FROM board_workers WHERE task=? AND json_extract(spec,'$.triage.work') IS NOT NULL LIMIT 1")
      .get(task.id)?.work;
    if (!draftId) {
      if (task.state === 'blocked')
        await invoke(subject.post, '', {}, await deliveredButton(subject.task, subject.post, 'Unblock'));
      assert.equal(board.inThread(subject.post)?.state, 'ready');
      const button = await deliveredButton(subject.task, subject.post, 'Implement with review');
      const form = await invoke(subject.post, '', {}, button);
      assert.equal(form.modalId, button);
      const review = await invoke(
        subject.post,
        'issue-form',
        {
          scope:
            'Show seven day names from Monday through Sunday in order. Change only week.json. The checked-in test must be used unchanged.',
          check: checkCommand
        },
        form.modalId
      );
      assert(review.controls[0] && review.content.includes(checkCommand), review.content);
      const accepted = await invoke(subject.post, '', {}, review.controls[0].custom_id);
      assert(accepted.content.includes('Accepted implementation'), accepted.content);
      draftId = review.controls[0].custom_id.split(':')[3]!;
    }
    const until = Date.now() + 320000;
    while (Date.now() < until && ['claimed', 'ready'].includes(board.inThread(subject.post)!.state))
      await Bun.sleep(500);
    const completed = board.inThread(subject.post)!;
    assert.equal(
      completed.state,
      'completed',
      completed.reason ?? completed.question ?? 'Expected independent review.'
    );
    await bridge.flush();
    const patch = completed.reviewedPatch!;
    assert(patch?.hash);
    const receipt = (key: string) =>
      store.db
        .query<{ message: string }, [string]>('SELECT message FROM outbox WHERE key=? AND pending=0')
        .get(key)?.message;
    if (native) await adapter.deliverNativeCards();
    const candidateMessage = native
      ? store.db
          .query<
            { message: string },
            [string, number]
          >('SELECT message FROM board_managed_replies WHERE delivered=1 AND id=? AND entry=?')
          .get(task.id, patch.entry)?.message
      : receipt('board-entry:' + pilot.forum + ':' + patch.entry);
    const message = native
      ? store.db
          .query<{ message: string }, [string]>('SELECT message FROM board_managed_cards WHERE id=?')
          .get(task.id)?.message
      : receipt('board:' + pilot.forum + ':' + task.id + ':' + subject.post);
    assert(message && candidateMessage);
    const uploads: UploadedFile[] = JSON.parse(
      store.getMeta('attachments:' + subject.post + ':' + candidateMessage) ?? '[]'
    );
    const file = uploads.find((f) => f.hash === patch.hash);
    assert(file);
    const evidence = (await board.history(0, task.id)).find((e) => e.seq === patch.entry)?.files?.[0];
    assert(evidence?.hash === patch.hash);
    const proof = {
      setup: setup.id,
      task: task.id,
      post: subject.post,
      message,
      implementation: draftId,
      revision: source.head,
      sessions: [...allowed],
      candidate: { file, size: evidence.size, message: candidateMessage }
    };
    const verified = await verifyWeekPilot(store.db, root, pilot, proof);
    let pull, watched, ciRetry, revisionResult: Awaited<ReturnType<typeof readRevisionPilot>> | undefined;
    if (forge) {
      const preview = await invoke(subject.post, '', {}, await deliveredButton(task.id, subject.post, 'Reviewed pull request'));
      const confirm = preview.controls.find(c => c.label === 'Confirm draft PR');
      assert(confirm && preview.content.includes(verified.sha256), preview.content);
      const response = await invoke(subject.post, '', {}, confirm.custom_id);
      assert(response.content.includes('pending') && forge.dropped.includes('pull'), response.content);
      // The first supervisor exits after GitHub accepts the draft. A new one must finish from the saved approval alone.
      await supervisor.close();
      supervisor = new Swarm(bridge, board, posts, forge);
      Object.assign(adapter, {swarm: supervisor});
      const approval = () => store.db.query<{state:string; detail:string},[string]>('SELECT state,detail FROM board_issue_pull_approvals WHERE task=?').get(task.id);
      const until = Date.now() + 130000;
      while (approval()?.state === 'pending' && Date.now() < until) await Bun.sleep(300);
      const result = approval();
      assert(result?.state === 'sent', result?.detail ?? 'Missing issue publication approval');
      const link = result.detail;
      const candidate = await pilot.candidate(subject.post, candidateMessage, file, evidence.size);
      const reviewer = verified.jobs[2]!;
      const provider = forge.readBack('issue-' + task.id, task.id, reviewer.id, reviewer.turn, candidate.bytes, completed.result!);
      assert(forge.snapshot().pulls[0]!.body.includes('Refs ' + source.config.repository + '#7'));
      assert.deepEqual(forge.dropped, ['pull', 'comment']);
      const callback = await sendPublicationCallbacks(source, forge, board.factoryPort!);
      const values = { repository: source.config.repository, number: provider.pull, view: 'feedback' };
      assert((await invoke(subject.post, 'item', values)).content.includes('Checked the published candidate'));
      assert(!(await invoke(setup.id, 'item', values)).content.includes('Checked the published candidate'));
      const notes = (await board.history(0, task.id)).filter(entry => entry.text?.includes(link));
      assert.equal(notes.length, 1);
      await bridge.flush();
      if (native) await adapter.deliverNativeCards();
      const message = native ? store.db.query<{message:string},[string,number]>('SELECT message FROM board_managed_replies WHERE delivered=1 AND id=? AND entry=?').get(task.id, notes[0]!.seq)?.message :
        receipt('board-entry:' + pilot.forum + ':' + notes[0]!.seq);
      assert(message && JSON.stringify((await pilot.read(subject.post, message)).components).includes(link));
      pull = {provider, link, message, callback, summary: completed.result, lost: forge.dropped};
      if (retryCI) {
        const retry=await exerciseWorkflowRetry(invoke,board,forge,store.db,async()=>{
          await supervisor!.close();
          supervisor=new Swarm(bridge,board,posts,forge,()=>Date.now()+11*60000);
          Object.assign(adapter,{swarm:supervisor});
        },{post:subject.post,other:setup.id,number:provider.pull,task:task.id},native,source);
        await bridge.flush();
        if(native) await adapter.deliverNativeCards();
        ciRetry=await verifyWorkflowRetry(store.db,pilot,forge,task.id,subject.post,native,retry);
        const panel=await invoke(subject.post,'follow-pr',{number:provider.pull});
        const stop=panel.controls.find(c=>c.label==='Stop check-ins');
        assert(stop,panel.content);
        await invoke(subject.post,'',{},stop.custom_id);
      }
      if (follow) {
        let revisionId='';
        const authorizeRevision=async()=>{

            const preview=await invoke(subject.post,'revise-pr',{number:provider.pull,scope:'Fix weekend.json so its weekend view shows both Sat and Sun, in order. Change only weekend.json. The acceptance check is already present in this PR.',check:'python3 -I check_weekend.py'});
            const start=preview.controls.find(c=>c.label===(armed?'Arm paired revision':'Start paired revision'));
            assert(start,preview.content);
            assert((await invoke(setup.id,'',{},start.custom_id)).content.includes('unavailable'));
            const accepted=await invoke(subject.post,'',{},start.custom_id);
            assert(['waiting','preparing','posting'].some(state=>accepted.content.includes(state)),accepted.content);
            revisionId=start.custom_id.split(':')[3]!;
        };
        const result = await exercisePRFollowups({db:store.db,board,forge,press:invoke,
          arm:armed?authorizeRevision:undefined,
          revise:revise ? async () => {
            if(!armed) await authorizeRevision();
            const id=revisionId;
            const until=Date.now()+8*60000;
            while (Date.now()<until) {
              if(native) await adapter.deliverNativeCards(); else await bridge.flush();
              const row=supervisor!.revisions!.get(id)!;
              if(row.state==='published') break;
              assert(!['denied','failed'].includes(row.state),row.detail);
              await Bun.sleep(600);
            }
            const r=supervisor!.revisions!.get(id)!;
            assert.equal(r.state,'published',r.detail);
            if(native) await adapter.deliverNativeCards(); else await bridge.flush();
            revisionResult=await readRevisionPilot(store.db,pilot,forge!,r,native);
            return r.nextHead!;
          }:undefined,
          restartOverdue:async () => {
            await supervisor!.close();
            supervisor = new Swarm(bridge,board,posts,forge,() => Date.now()+11*60000);
            Object.assign(adapter,{swarm:supervisor});
          }
        }, {channel:subject.post,other:setup.id,task:task.id,number:provider.pull,head:provider.head},native);
        await bridge.flush();
        if (native) await adapter.deliverNativeCards();
        const messages: string[] = [];
        for (const [i,seq] of result.entries.entries()) {
          const id: string | undefined = native ? store.db.query<{message:string},[string,number]>('SELECT message FROM board_managed_replies WHERE delivered=1 AND id=? AND entry=?').get(task.id,seq)?.message :
            receipt('board-entry:'+pilot.forum+':'+seq);
          assert(id);
          const sent = await pilot.read(subject.post,id);
          assert(sent.author.id === pilot.bot && JSON.stringify(sent.components).includes([result.oldHead.slice(0,12), result.nextHead.slice(0,12), result.terminal][i]!));
          messages.push(id);
        }
        watched = {...result,messages};
      }
    }
    const saved = {
      ...proof,
      ...verified,
      ...(pull && {pull}),
      ...(watched && {follow:watched}), ...(revisionResult && {revisionResult}), ...(ciRetry && {ciRetry}),
      writer: native ? 'native' : 'source',
      approval: 'scripted',
      isolation: isolation([...verified.jobs,...(revisionResult?.jobs ?? [])], [...(ciRetry?[ciRetry.message]:[]),...(revisionResult?[revisionResult.originMessage,...revisionResult.messages]:[]),...allowed, message, candidateMessage, ...(pull ? [pull.message] : []), ...(watched?.messages ?? [])])
    };
    await Bun.write(join(root, 'evidence.json'), JSON.stringify(saved, null, 2));
    console.log(root, JSON.stringify(saved));
  } else {
    assert.equal(
      task.state,
      'completed',
      task.reason ?? task.question ?? 'Expected a completed triage task.'
    );
    assert(
      task.result?.includes('issue-source fixture') &&
        task.result.includes('README.md:1') &&
        task.result.includes(source.head),
      task.result!
    );
    await bridge.flush();
    const message = store.db
      .query<{ message: string }, [string]>('SELECT message FROM outbox WHERE key=? AND pending=0')
      .get('board:' + pilot.forum + ':' + task.id + ':' + subject.post);
    assert(message?.message);
    const readBack = await pilot.read(subject.post, message.message);
    assert(
      JSON.stringify(readBack).includes('issue-source fixture') &&
        JSON.stringify(readBack).includes('README.md:1')
    );
    const job = store.db
      .query<
        { id: string; thread: string; turn: string },
        [string]
      >("SELECT id,thread,turn FROM board_workers WHERE task=? AND stage='ended'")
      .get(task.id);
    assert(job?.thread && job.turn);
    const proof = {
      setup: setup.id,
      post: subject.post,
      message: readBack.id,
      task: task.id,
      worker: job,
      revision: source.head,
      unrelatedRevision: other.head,
      result: task.result,
      approval: 'scripted',
      isolation: isolation([job], [...allowed, readBack.id])
    };
    await Bun.write(join(root, 'evidence.json'), JSON.stringify(proof, null, 2));
    console.log(root, JSON.stringify(proof));
  }
} finally {
  await supervisor?.close();
  await bridge.stop();
  codex.stop();
  await adapter.close();
  store.close();
}
