import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { sha256Hex } from '../../src/digest.js';
import { forumCommand } from '../../src/forum-cli.js';
import { reviewFixture } from '../../test/fixtures/forum-review.js';
import { briefFixture } from '../../test/fixtures/forum-brief.js';
import { context } from '../../src/forum-chat.js';
import { ForumAgent } from '../../src/forum-agent.js';
import { discussion } from '../../src/forum-text.js';
import { temporaryDirectory } from '../../src/temporary-directory.js';
import { alice, bob, carol, discord, forum, inboxBot, other, owner, publisher } from '../../test/fixtures/forum.js';
import { phone } from '../../test/fixtures/forum-phone.js';

const pause = process.argv.includes('--pause');
const idle = process.argv.includes('--idle');
const questions = process.argv.includes('--discussion');
const replacement = process.argv.includes('--replacement');
const team = process.argv.includes('--team');
const management = process.argv.includes('--management');
const followUps = process.argv.includes('--follow-ups');
const joining = process.argv.includes('--join');
const metered = process.argv.includes('--usage');
const timedPlan = process.argv.includes('--deadline');
const guidedPlan = process.argv.includes('--guidance');
const roleService = process.argv.includes('--service');
const drafting = process.argv.includes('--drafting');
const panelStop = process.argv.includes('--panel-stop');
const previousPanel = '33f5e17cea525b81f034f1fd84d6523899f18140';
const mixed = process.argv.includes('--mixed');
const writing = process.argv.includes('--writing');
const assembly = process.argv.includes('--assembly');
const reporting = process.argv.includes('--reporting');
const publishing = process.argv.includes('--publishing');
const stopping = process.argv.includes('--stopping');
const decisions = process.argv.includes('--decisions');
const format = process.argv.includes('--format');
const mobilePlan = process.argv.includes('--phone-plan');
const scoped = process.argv.includes('--scope');
const notes = process.argv.includes('--notes');
const delegate = process.argv.includes('--delegate');
const plan = process.argv.includes('--plan');
const create = process.argv.includes('--create');
const tasks = process.argv.includes('--tasks');
const holds = process.argv.includes('--holds');
const adoption = process.argv.includes('--adoption');
const revision = pause ? '3fc05d699e19c19cdb620ab7eec4fac64b95409f' : idle ? '186ada708a0bfbde02f760542d4dfd4502fc96a1' : questions ? '5d4a3110eb1e76989d0c551004359a163e4cbc1d' : replacement ? 'f19d8d01a99127b665f3429cbcda1f89175f108d' : team ? '211f829fda0bd7c9117c6317f972ff78021999b9' : management ? '708ef268dd600d67c60dbbbb7633f4693e7aba0c' : followUps ? '8625a67512385a3b1dd2cefc8d45c7d48892f28f' : joining ? '3403854bb155d7b8620e4bd9766fc04aa26f24f8' : metered ? '358c779159e75a3aa814eb53ec5ae41b60dc6bfc' : timedPlan ? '4bbb90b38feffabc550875de7b9e6c2a026d3413' : guidedPlan ? '3a60fc2cdca69eae3bec7c3adcedf12cca64e890' : roleService ? '5715277263c9194c2b7d5841a3d3266ec245b9e1' : drafting ? 'd5fe688a607287165237b0ad548517731b01ea38' : panelStop ? previousPanel : mixed ? 'f6f030463a85873b7b49a5127d5149307ee22849' : writing ? '78d357b566865d4cfa97ac51f846e7df586d0247' : assembly ? 'fc317e9112b8f55e887c7fd26bb76c7ec2e05c52' : reporting ? '2d4dfa8f7d8d4d68191353ad4d0cf2ffae791efa' : publishing ? '2d800fafce054027a4b7f77aa5fc247dd7e53c1d' : stopping ? 'f1b91428663e2d6f64b58dec992179d5c95bf7e6' : decisions ? 'eef0b255aa7f7399fe0de6dcefd585116db78d03' : format ? 'b4ed3e3e37e590d24a786e2ab4a68b7aa6292813' : mobilePlan ? '680fc2a304d226fffc41872862c078474a9e7ef9' : scoped ? '25162400ed3756173c4a4228ece2ead673783964' : notes ? 'be7fffb4936de0de6e30f6cf80d43458aa4cff91' : delegate ? '14f762f556b9b166012210cddf7af92969ba035b' : plan ? 'aa7aee2fba8ca86f7749597b7dbf04bf988a023f' : create ? '41b00a986a2b6767d7522c2fbe1063b9a2a79303' : tasks ? '4302815cfeaf2ca274d4fab40dbe08503888c0c5' : adoption ? 'c5bf69b3cee217fbadb2092a62b8a533d3fc4b5f' : holds ? 'b72c9c43751291dc2522ea159727da7c04979c72' : '52771846895c01ffc205969f216859bee2d80e3c';
const root = resolve(import.meta.dir, '../..');

async function loadPrevious(dir: string, version = revision) {
  const fixtures = replacement || mobilePlan || drafting || version === previousPanel ? ['test/fixtures/forum-phone.ts','test/fixtures/forum.ts'] : [];
  const input = execFileSync('git', ['--no-replace-objects', 'archive', version, 'src', ...fixtures], { cwd: root, maxBuffer: 16 * 1024 * 1024 });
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

async function compareAdoption(legacy: Awaited<ReturnType<typeof loadPrevious>>, dir: string) {
  const prior: typeof import('../../src/forum-text.js') = await import(join(dir, 'src/forum-text.ts'));
  const d = discord();
  const post = d.create('Conversion', 'Make it aqua');
  d.send(post, owner, 'Draft only');
  const task = d.send(post, owner, '!task', { message_reference: { message_id: post } });
  const old = await legacy.connect(d.api(alice), forum, d.now);
  const current = await d.open(alice);
  const before = prior.discussion(await old.snapshot()(post)).map(m => m.id);
  const after = discussion(await current.snapshot()(post)).map(m => m.id);
  assert.deepEqual(before, [task.id]);
  assert.deepEqual(after, [post, task.id]);
  d.posts.get(post)!.messages[0]!.edited_timestamp = 'changed';
  const currentState = (await current.inspect(post)).state;
  const priorState = (await old.inspect(post)).state;
  assert.equal(currentState, 'discussion');
  assert.equal(priorState, 'ready');
  d.send(post, owner, '!cancel Retired');
  assert.equal((await old.inspect(post)).state, 'cancelled');
  assert.equal((await current.inspect(post)).state, 'discussion');
  return { oldIncludedStarter: false, currentIncludedStarter: true, afterEdit: { currentState, priorState }, oldAfterCancel: 'cancelled' };
}

async function compareResume(legacy: Awaited<ReturnType<typeof loadPrevious>>, claim: boolean) {
  const d = discord();
  const via = ' via <@' + inboxBot + '>';
  const post = d.create('Release', '!task' + via);
  const hold = d.send(post, owner, '!hold' + via + '\nLater');
  const old = await legacy.connect(d.api(bob), forum, d.now);
  const read = () => d.run(bob, 'show', post);
  assert.equal((await old.inspect(post)).state, 'blocked');
  await using ui = phone(d, { bot: inboxBot, allowAnswers: true });
  const preview = await ui.interact((await ui.interact('tasks')).press('Resume 1'));
  await ui.interact(preview.press('Confirm resume'));
  if (claim) await d.run(alice, 'claim', post);
  const previous = (await old.inspect(post)).state;
  const current = (await read()).state;
  assert.equal(previous, 'blocked');
  assert.equal(current, claim ? 'claimed' : 'ready');
  if (claim) d.send(post, owner, '!cancel Retire');
  else d.send(post, owner, '!resume', { message_reference: { message_id: hold.id } });
  const recovered = (await read()).state;
  assert.equal(recovered, claim ? 'cancelled' : 'ready');
  assert.equal((await old.inspect(post)).state, recovered);
  return { previous, current, recovered };
}

async function compareCreation(legacy: Awaited<ReturnType<typeof loadPrevious>>, dir: string) {
  const prior: typeof import('../../src/forum-chat.js') = await import(join(dir, 'src/forum-chat.ts'));
  const d = discord();
  const rest = d.api(alice); const send = rest.post;
  rest.post = async (...args) => {
    if (d.posts.size) throw new Error('Interrupted after creating the draft');
    return send(...args);
  };
  const args = ['Build', 'Update the receipt', { request: 'build', for: bob }] as const;
  const creator = await ForumAgent.connect(rest, forum, d.now);
  await assert.rejects(creator.create(...args), /Interrupted/);
  const [post] = d.posts.keys();
  assert(post);
  const old = await legacy.connect(d.api(bob), forum, d.now);
  const audience = { actors: new Set([alice]), me: bob, bot: true };
  const draft = await old.discussion(post);
  assert.equal((await old.inspect(post)).state, 'discussion');
  assert(prior.context(draft, audience));
  assert.equal(context(draft, audience), undefined);
  const active = await (await d.open(alice)).create(...args);
  assert.equal(active.id, post);
  assert.equal((await old.inspect(post)).state, 'ready');
  assert.equal(prior.context(await old.discussion(post), audience), undefined);
  await old.change(post, '!claim');
  const done = await old.change(post, '!done Delivered');
  const replay = await (await d.open(alice)).create(...args);
  assert.equal(replay.revision, done.revision);
  assert.equal(replay.state, 'done');
  assert.equal(replay.messages.length, 4);
  return { oldDraftChat: true, currentDraftChat: false, oldAfterActivation: 'ready', replay: replay.state, messages: 4 };
}

async function comparePlan(legacy: Awaited<ReturnType<typeof loadPrevious>>) {
  const d = discord(); const rest = d.api(inboxBot);
  await using files = await temporaryDirectory(join(process.cwd(), 'rollback-plan-'));
  const path = join(files.path, 'plan.json');
  await Bun.write(path, JSON.stringify([{ key: 'a', text: 'First', for: alice }, { text: 'Second', for: bob, needs: ['a'] }]));
  const send = rest.post;
  let writes = 0;
  rest.post = (...args) => {
    if (++writes === 8) throw new Error('Stopped before release');
    return send(...args);
  };
  const publish = async () => (await ForumAgent.connect(rest, forum, d.now)).plan(path, { request: 'trial' });
  await assert.rejects(publish(), /Stopped before release/);
  const [gate, first, second] = d.posts.keys();
  assert(gate && first && second);
  const worker = await legacy.connect(d.api(alice), forum, d.now);
  assert.equal((await worker.inspect(first)).state, 'waiting');
  await assert.rejects(worker.change(first, '!claim'), /unavailable/);
  const receipt = await publish();
  await worker.change(first, '!claim');
  await worker.change(first, '!done Verified');
  const old = await legacy.connect(d.api(bob), forum, d.now);
  const next = await old.inspect(second);
  assert(next.state === 'ready' && next.prerequisiteResults?.[1]?.result === 'Verified');
  await old.change(second, '!claim');
  await old.change(second, '!done Checked');
  assert.deepEqual(await publish(), receipt);
  assert.equal(writes, 9);
  return { beforeRelease: 'waiting', earlyClaimDenied: true, oldWorkersCompleted: 2, recoveredResult: 'Verified', replayWrites: 0 };
}

async function compareDelegation(legacy: Awaited<ReturnType<typeof loadPrevious>>) {
  const d = discord();
  const old = await legacy.connect(d.api(alice), forum, d.now);
  const flags = ['--for', alice, '--inbox', owner, '--via', inboxBot];
  const direct = await d.run(publisher, 'create', 'Receipt', 'Pick a color', ...flags);
  const keyed = await d.run(publisher, 'create', 'Review', 'Verify the choice', '--request', 'review', ...flags);
  for (const post of [direct.id, keyed.id]) {
    const count = d.posts.get(post)!.messages.length;
    assert.equal((await old.inspect(post)).state, 'discussion');
    await assert.rejects(old.change(post, '!claim'));
    assert.equal(d.posts.get(post)!.messages.length, count);
    await d.run(alice, 'claim', post);
    assert.equal((await d.run(alice, 'done', post, 'Checked')).state, 'done');
  }
  const member = d.create('Follow-up', '!task via <@' + inboxBot + '>');
  await old.change(member, '!claim');
  await old.change(member, '!block Which color?');
  await using ui = phone(d, { bot: inboxBot, allowAnswers: true });
  const modal = await ui.interact((await ui.interact()).press('Answer 1'));
  const preview = await ui.interact(modal.modal, owner, true, 'Teal');
  await ui.interact(preview.press('Post answer'));
  assert.equal((await old.inspect(member)).state, 'claimed');
  return { oldState: 'discussion', oldClaimsDenied: 2, currentCompleted: 2, legacyMemberAnswer: true };
}

async function compareNotes(legacy: Awaited<ReturnType<typeof loadPrevious>>, dir: string) {
  const prior: typeof import('../../src/forum-brief.js') = await import(join(dir, 'src/forum-brief.ts'));
  const { taskBrief } = await import('../../src/forum-brief.js');
  const d = discord(); const post = d.create('Release', '!task');
  const old = await legacy.connect(d.api(alice), forum, d.now);
  await old.change(post, '!claim');
  const note = d.send(post, owner, '!notes\nShared plan', { message_reference: { message_id: post } });
  const before = await old.snapshot()(post);
  const now = await (await d.open(bob)).snapshot()(post);
  assert.deepEqual(before.task, now.task);
  assert.deepEqual((await prior.taskBrief(before)).history.map(m => m.id), [post, note.id]);
  assert.deepEqual((await taskBrief(now)).history.map(m => m.id), [post]);
  await old.change(post, '!done Checked');
  const completed = await d.run(bob, 'show', post);
  assert(completed.state === 'done' && completed.notesVersion === note.id);
  return { taskStateMatched: true, previousIncludedNotesInBrief: true, currentIncludedNotesInBrief: false, completed: true };
}

async function compareScope(legacy: Awaited<ReturnType<typeof loadPrevious>>) {
  const d = discord();
  await using files = await temporaryDirectory(join(process.cwd(), 'rollback-plan-'));
  const path = join(files.path, 'plan.json');
  await Bun.write(path, JSON.stringify(Array.from({ length:101 }, (_, i) => ({ text:'Task ' + i }))));
  const current = await d.open(publisher);
  const options = { request:'long' };
  const receipt = await current.plan(path, options);
  assert('plan' in receipt && receipt.tasks[0]);
  const worker = await legacy.connect(d.api(alice), forum, d.now);
  const post = receipt.tasks[0].id;
  assert.equal((await worker.inspect(post)).state, 'ready');
  await worker.change(post, '!claim');
  await worker.change(post, '!done Checked');
  const rest = d.api(publisher);
  rest.post = async () => { throw new Error('Unexpected replay write'); };
  const previous = await legacy.connect(rest, forum, d.now);
  assert.deepEqual(await previous.plan(path, options), receipt);
  const { planStatus } = await import('../../src/forum-plan-scope.js');
  const { counts } = await planStatus(current, receipt.plan);
  assert.deepEqual(counts, { done:1, ready:100 });
  return { counts, previousPublisherMatched:true, oldWorkerCompleted:true, replayWrites:0 };
}

async function comparePhonePlan(legacy: Awaited<ReturnType<typeof loadPrevious>>, dir: string) {
  const previous: typeof import('../../test/fixtures/forum-phone.js') = await import(join(dir,'test/fixtures/forum-phone.ts'));
  const d = discord();
  await using files = await temporaryDirectory(join(process.cwd(),'rollback-phone-'));
  const path = join(files.path,'plan.json');
  await Bun.write(path,JSON.stringify([{text:'Review the patch'}]));
  const creator = await legacy.connect(d.api(publisher), forum, d.now);
  const release = await creator.plan(path,{ request:'rollback' });
  assert('plan' in release && release.tasks[0]);
  const post = release.tasks[0].id;
  const before = JSON.stringify([...d.posts.values()]);
  await using client = phone(d, { channelId:post });
  const view = await client.interact('plan');
  assert(view.content.includes('Review the patch'));
  await using old = previous.phone(d);
  const stale = await old.interact(view.press('Refresh'), owner,true,{ channelId:post });
  assert(!stale.content.includes('Review the patch') && !stale.buttons.length);
  assert.equal(JSON.stringify([...d.posts.values()]),before);
  const worker = await legacy.connect(d.api(alice),forum,d.now);
  await worker.change(post,'!claim');
  await worker.change(post,'!done Verified');
  const refreshed = await client.interact(view.press('Refresh'));
  assert(refreshed.content.includes('1/1 done'));
  return { previousPlanOpened:true, oldButtonDenied:true, viewWrites:0, previousWorkerCompleted:true };
}

async function compareFormat(legacy: Awaited<ReturnType<typeof loadPrevious>>, dir: string) {
  const old: typeof import('../../src/forum-cli.js') = await import(join(dir, 'src/forum-cli.ts'));
  using d = briefFixture();
  const author = ['work', 'codex', ...d.author];
  const reviewer = ['review', 'claude', ...d.reviewer];
  const run = async (actor: string, args: string[], reply: string) => {
    let calls = 0;
    const agent = await d.open(actor);
    await assert.rejects(forumCommand(agent, [...args, '--retry-format'], async () => { calls++; return reply; }), /Invalid work|Ambiguous review/);
    assert.equal(calls, 2);
    return legacy.connect(d.api(actor), forum, d.now);
  };
  const worker = await run(alice, author, '{"files":[');
  const held = await worker.inspect(d.post);
  assert(held.lease);
  await old.forumCommand(worker, author, async () => JSON.stringify({ files: [{ path: 'receipt.txt', text: 'teal' }] }));
  const previous = await run(bob, reviewer, 'APPROVE');
  const candidate = (await previous.inspect(d.post)).review;
  assert(candidate);
  await old.forumCommand(previous, reviewer, async () => 'APPROVE\nChecked the patch');
  const final = await d.run(alice, 'show', d.post);
  assert.equal(final.approved?.hash, candidate.hash);
  assert.equal(d.messages[1]!.id, held.lease.id);
  assert.deepEqual(d.messages.map(m => m.content.split(' ')[0]), ['!task', '!claim', '!submit', '!accept']);
  return { exhaustedRetries:2, previousAuthorResumed:true, previousReviewerResumed:true, sameHash:true, duplicateControls:0 };
}

const unexpectedInference = async ():Promise<string> => { throw new Error('Unexpected inference'); };

async function compareDecisions(legacy: Awaited<ReturnType<typeof loadPrevious>>, dir: string) {
  const old: typeof import('../../src/forum-cli.js') = await import(join(dir, 'src/forum-cli.ts'));
  const d = reviewFixture();
  try {
    const file = join(d.dir,'plan.json');
    await Bun.write(file, JSON.stringify([{ text:'A' }, { text:'B' }]));
    const creator = await legacy.connect(d.api(publisher),forum,d.now);
    const published = await creator.plan(file,{ request:'tasks', base:d.base });
    assert('plan' in published);
    const scope = ['--ready','--from',publisher,'--base',d.base,'--plan',published.plan,'--limit','2'];
    await forumCommand(await d.open(alice),['work','codex',...scope,...d.repo,'--reviewer',bob,'--path','receipt.txt','--request','tasks'],
      async () => JSON.stringify({ files:[{ path:'receipt.txt',text:'teal' }] }));
    const base = ['review','claude','--by',alice,'--repo',d.second];
    const current = [...base,...scope,'--after',published.release];
    const before = await legacy.connect(d.api(bob),forum,d.now);
    await assert.rejects(old.forumCommand(before,current,unexpectedInference),/diswarm agent/);
    const reviewer = await d.open(bob);
    await forumCommand(reviewer,current,async () => 'APPROVE\nTeal checked.');
    const saved = JSON.stringify([...d.posts.values()]);
    const ids = [];
    for (const {id} of published.tasks) {
      const task = await before.inspect(id);
      assert(task.approved && task.adoption);
      const prior = [...base,'--ready','--from',publisher,'--base',d.base,'--post',id,'--limit','1','--after',task.adoption.message];
      await old.forumCommand(before,prior,unexpectedInference);
      ids.push(task.revision);
    }
    assert.deepEqual(await forumCommand(reviewer,current,unexpectedInference),{ used:2, decisions:ids, reason:'limit', receipts:[] });
    assert.equal(JSON.stringify([...d.posts.values()]),saved);
    return { previousPlan:true, previousFlagRejected:true, previousPostCheckpoints:ids.length, recovered:ids.length, replayWrites:0 };
  } finally { d.cleanup(); }
}

async function compareMixed(legacy: Awaited<ReturnType<typeof loadPrevious>>, dir: string) {
  const old: typeof import('../../src/forum-cli.js') = await import(join(dir,'src/forum-cli.ts'));
  const d = reviewFixture();
  try {
    const prior = await legacy.connect(d.api(publisher),forum,d.now);
    const reader = await legacy.connect(d.api(alice),forum,d.now);
    const current = await d.open(publisher);
    const file = join(d.dir,'plan.json');
    const steps = [{ key:'choose', text:'Choose' },{ text:'Build', needs:['choose'] }];
    const options = { base:d.base, operator:owner, request:'ordinary' };
    await Bun.write(file,JSON.stringify(steps));
    const normal = await prior.plan(file,options);
    assert.deepEqual(await current.plan(file,options),normal);
    await Bun.write(file,JSON.stringify([{ ...steps[0], kind:'text' },steps[1]]));
    const request = { ...options, request:'mixed' };
    await assert.rejects(prior.plan(file,request),/kind/);
    const mixedPlan = await current.plan(file,request);
    assert('plan' in mixedPlan);
    const first = mixedPlan.tasks[0]!.id;
    const before = JSON.stringify([...d.posts]);
    await assert.rejects(old.forumCommand(reader,['plan',mixedPlan.plan]),/released plan/);
    await assert.rejects(old.forumCommand(reader,['work','codex','--text','--ready','--request','legacy',
      '--plan',mixedPlan.plan,'--from',publisher],unexpectedInference),/released plan/);
    assert.equal((await reader.inspect(first)).state,'waiting');
    await assert.rejects(old.forumCommand(reader,['claim',first]),/unavailable/);
    assert.deepEqual(await current.plan(file,request),mixedPlan);
    assert.equal(JSON.stringify([...d.posts]),before);
    await d.run(publisher,'stop-plan',mixedPlan.plan,mixedPlan.release);
    const status = await forumCommand(await d.open(alice),['plan',mixedPlan.plan]) as { cancelled:number };
    assert.equal(status.cancelled,2);
    return { previousPlainPlanReplay:true, previousMixedPublisherDenied:true, previousScopedPickupDenied:true,
      previousGovernedClaimDenied:true, replayWrites:0, upgradedCancellations:status.cancelled };
  } finally { d.cleanup(); }
}

const writingArgs = (post:string) => ['work','codex','--text','--ready','--post',post,'--request','answer','--limit','1','--from',owner];

async function compareWriting(legacy: Awaited<ReturnType<typeof loadPrevious>>, dir: string) {
  const old: typeof import('../../src/forum-cli.js') = await import(join(dir,'src/forum-cli.ts'));
  const d = reviewFixture();
  try {
    const prior = await legacy.connect(d.api(bob),forum,d.now);
    const id = d.create('Text','!task');
    const child = d.create('Next','!task after <#' + id + '>');
    const answer = 'Aqua '.repeat(450) + 'last line';
    const worker = await d.open(alice);
    await forumCommand(worker,writingArgs(id),async () => answer);
    const before = JSON.stringify([...d.posts]);
    const view = await prior.inspect(id);
    assert.equal(view.state,'done');
    assert(view.result && !view.result.includes('last line'));
    const file = view.messages.find(m => m.id === view.revision)?.files[0];
    assert(file && file.name === 'reply.md');
    const digest = sha256Hex(answer);
    const output = join(d.output,'legacy.md');
    await old.forumCommand(prior,['file',id,view.revision,file.id,'--output',output,'--sha256',digest]);
    assert.equal(await Bun.file(output).text(),answer);
    assert.equal((await prior.inspect(child)).prerequisiteResults?.[0]?.result,view.result);
    await assert.rejects(old.forumCommand(prior,writingArgs(child),unexpectedInference),/Unknown option '--text'/);
    assert.deepEqual(await forumCommand(worker,writingArgs(id),unexpectedInference),{ receipts:[],used:1,reason:'limit' });
    assert.equal(JSON.stringify([...d.posts]),before);
    await forumCommand(await d.open(bob),writingArgs(child),async (_,prompt) => {
      assert.equal(JSON.parse(prompt.split('\n').at(-1)!).prerequisiteResults[0].result,answer);
      return 'Confirmed last line.';
    });
    assert.equal((await prior.inspect(child)).result,'Confirmed last line.');
    return { previousState:view.state, previousDownload:digest, previousDependentPreviewOnly:true,
      previousTextOptionDenied:true, replayWrites:0, upgradedDependentReadFull:true };
  } finally { d.cleanup(); }
}

function publisherOptions(source: string) {
  return { channelId:source, bot:inboxBot, allowAnswers:true, forumQuestionOwners:{ [publisher]:owner }, forumPlanPublishers:[publisher] };
}

async function earlierRequest(d: ReturnType<typeof discord>, source: string) {
  await using prior = await temporaryDirectory(join(tmpdir(),'old-panel-'));
  await loadPrevious(prior.path,previousPanel);
  const old: typeof import('../../test/fixtures/forum-phone.js') = await import(join(prior.path,'test/fixtures/forum-phone.ts'));
  await using ui = old.phone(d,publisherOptions(source));
  await ui.interact((await ui.interact('plan')).press('Confirm publication'));
}

const panelRoute = (id:string) => ['publish','--post',id,'--from',owner,'--via',inboxBot];

async function addTask(d:ReturnType<typeof discord>, ui:ReturnType<typeof phone>, post:string) {
  const modal = await ui.interact((await ui.interact('plan')).press('Add task'));
  assert(modal.modal);
  const preview = await ui.interact(modal.modal,owner,true,{fields:{kind:'text',brief:'Another task'}});
  await ui.interact(preview.press('Confirm task'));
  const current = await forumCommand(await d.open(publisher),['serve',...panelRoute(post),'--once']) as {events:Array<{task:string}>};
  const id = current.events[0]?.task;
  assert(id);
  return id;
}

async function compareGuidance(legacy: Awaited<ReturnType<typeof loadPrevious>>, dir:string, guidance=true) {
  const old: typeof import('../../src/forum-cli.js') = await import(join(dir,'src/forum-cli.ts'));
  const d = discord();
  const original = await legacy.connect(d.api(publisher),forum,d.now);
  const worker = await legacy.connect(d.api(alice),forum,d.now);
  const limit = timedPlan ? ' for 5m' : '';
  const options = [guidance && 'guidance',metered && 'usage',followUps && 'follow-ups',management && 'controls'].filter(Boolean);
  const header = '!plan <@' + publisher + '>' + limit + (options.length ? ' with '+options.join(' and ') : '') + (team ? ' workers <@'+bob+'>' : '');
  const post = d.create('Plan',header + '\n[{"text":"Choose"}]');
  await using ui = phone(d,publisherOptions(post));
  await ui.interact((await ui.interact('plan')).press('Confirm publication'));
  assert.deepEqual(await old.forumCommand(original,panelRoute(post)),{ published:false });
  const { plan:gate, release } = await forumCommandForPublisher(d,post);
  const task = [...d.posts.values()].find(p=>p.thread.name==='Choose')!.thread.id;
  if (management) {
    const menu = await ui.interact((await ui.interact('plan')).press('Manage 1'));
    const dialog = await ui.interact(menu.press('Hold'));
    assert(dialog.modal);
    const card = await ui.interact(dialog.modal,owner,true,'Wait for an operator');
    assert((await ui.interact(card.press('Confirm change'))).content.includes('View receipt'));
    assert.equal((await d.run(alice,'show',task)).state,'blocked');
  }
  if (team) {
    const snapshot = JSON.stringify([...d.posts]);
    await assert.rejects(d.run(alice,'claim',task));
    assert.equal(JSON.stringify([...d.posts]),snapshot);
  }
  const added = followUps ? await addTask(d,ui,post) : undefined;
  if (guidance) {
    const dialog = await ui.interact((await ui.interact('plan')).press('Guide 1'));
    assert(dialog.modal);
    const preview = await ui.interact(dialog.modal,owner,true,'Use blue.');
    await ui.interact(preview.press('Post guidance'));
  }
  const before = JSON.stringify([...d.posts]);
  const ready = ['work','codex','--text','--ready','--from',publisher,'--request','serve','--limit','1'];
  assert.deepEqual(await old.forumCommand(worker,ready,unexpectedInference),{ receipts:[],used:0,reason:'idle' });
  await assert.rejects(old.forumCommand(worker,[...ready,'--plan',gate],unexpectedInference));
  await assert.rejects(old.forumCommand(worker,['claim',task]));
  if (added) await assert.rejects(old.forumCommand(worker,['claim',added]));
  assert.equal(JSON.stringify([...d.posts]),before);
  if (timedPlan) d.advance(300000);
  else await d.run(publisher,'stop-plan',gate,release);
  const report = await forumCommand(await d.open(publisher),['report',...panelRoute(post).slice(1)]) as {phase:string};
  assert.equal(report.phase,timedPlan ? 'timedOut' : 'stopped');
  assert.equal((await d.run(alice,'show',task)).state,'cancelled');
  const plain = d.create('Plan','!plan <@' + publisher + '>\n[{"text":"Ordinary"}]');
  await using compatible = phone(d,publisherOptions(plain));
  await compatible.interact((await compatible.interact('plan')).press('Confirm publication'));
  const saved = await forumCommandForPublisher(d,plain);
  assert.deepEqual(await old.forumCommand(original,panelRoute(plain)),saved);
  const one = await old.forumCommand(worker,[...ready,'--plan',saved.plan],async () => 'Ordinary reply') as { used:number };
  assert.equal(one.used,1);
  assert.equal((await d.run(alice,'show',[...d.posts.values()].find(p=>p.thread.name==='Ordinary')!.thread.id)).state,'done');
  return { previousPublisherSkipped:true, previousDirectAndPlanClaimsDenied:true, previousUnscopedClaims:0, guidedWritesByLegacy:0,
    ...team && {guidance,team:true}, ...management && {guidance,hold:true}, ...added && {previousFollowUpDenied:true}, ...timedPlan ? { guidance,expiredAndReported:true } : { stoppedByNewPublisher:true }, ordinaryPlansInteroperable:true };
}

async function compareReplacement(legacy: Awaited<ReturnType<typeof loadPrevious>>, dir:string) {
  const old: typeof import('../../src/forum-cli.js') = await import(join(dir,'src/forum-cli.ts'));
  const prior: typeof import('../../test/fixtures/forum-phone.js') = await import(join(dir,'test/fixtures/forum-phone.ts'));
  const d = reviewFixture();
  try {
    const from = await legacy.connect(d.api(publisher),forum,d.now);
    const worker = await legacy.connect(d.api(alice),forum,d.now);
    const original = await legacy.connect(d.api(bob),forum,d.now);
    const header = '!plan <@'+publisher+'> at '+d.base+' with controls workers '+alice+' reviewers '+bob+' '+carol;
    const proposal = ()=>d.create('Plan',header+'\n[{"text":"Change receipt"}]');
    const submit = async (id:string)=>{
      await d.run(alice,'claim',id);
      const {cwd} = await d.checkout(alice,id);
      const {review} = await d.submit(id,d.patch(cwd,'receipt.txt','Aqua\n'));
      assert(review);
      return review;
    };
    const task = async (gate:string)=>(await d.run(alice,'plan',gate)).tasks[0]!.id;
    const post = proposal();
    await using ui = phone(d,publisherOptions(post));
    await ui.interact((await ui.interact('plan')).press('Confirm publication'));
    assert.deepEqual(await old.forumCommand(from,panelRoute(post)),{published:false});
    const release = await forumCommandForPublisher(d,post);
    const id = await task(release.plan);
    await assert.rejects(old.forumCommand(worker,['claim',id]));
    const patch = await submit(id);
    const menu = await ui.interact((await ui.interact('plan')).press('Manage 1'));
    const picker = await ui.interact(menu.press('Change reviewer'));
    const card = await ui.interact(picker.press('Reviewer 1'));
    assert((await ui.interact(card.press('Confirm change'))).content.includes('View receipt'));
    const before = JSON.stringify([...d.posts]);
    await assert.rejects(old.forumCommand(original,['accept',id,patch.message,...d.repo]),/stale/);
    await assert.rejects(old.forumCommand(original,['review','codex',id,patch.message,...d.repo],unexpectedInference),/stale/);
    const ready = ['review','codex','--ready','--from',publisher,'--by',alice,'--base',d.base,...d.repo];
    await assert.rejects(old.forumCommand(original,ready,unexpectedInference),/No matching review/);
    assert.equal(JSON.stringify([...d.posts]),before);
    await d.run(carol,'accept',id,(await d.run(carol,'show',id)).revision,'--repo',d.second);
    assert.equal((await d.run(alice,'show',id)).approved?.hash,patch.hash);

    const priorPost = proposal();
    await using previous = prior.phone(d,publisherOptions(priorPost));
    await previous.interact((await previous.interact('plan')).press('Confirm publication'));
    const oldRelease = await old.forumCommand(from,panelRoute(priorPost));
    const replayed = await forumCommandForPublisher(d,priorPost);
    assert.deepEqual(replayed,oldRelease);
    const earlier = await task(replayed.plan);
    const saved = await submit(earlier);
    await using updated = phone(d,publisherOptions(priorPost));
    const controls = await updated.interact((await updated.interact('plan')).press('Manage 1'));
    const labels = controls.buttons.map(b=>b.label);
    assert(labels.includes('Assign') && !labels.includes('Change reviewer'));
    await old.forumCommand(original,['accept',earlier,saved.message,'--repo',d.second]);
    assert.equal((await d.run(alice,'show',earlier)).approved?.hash,saved.hash);
    return {previousConfirmationReplayed:true,previousReviewerRetained:true,priorGrantExpanded:false,
      newRelease:{priorPublisherSkipped:true,priorClaimDenied:true,priorAcceptDenied:true,priorReviewDenied:true,
        priorQueueSkipped:true,priorReviewWrites:0,replacementApprovedSamePatch:true}};
  } finally { d.cleanup(); }
}

async function comparePause(legacy:Awaited<ReturnType<typeof loadPrevious>>,dir:string) {
  const old:typeof import('../../src/forum-cli.js') = await import(join(dir,'src/forum-cli.ts'));
  const {proposal} = await import('../../test/fixtures/forum-idle.js');
  const d = discord();
  const worker = await legacy.connect(d.api(alice),forum,d.now);
  const {post,plan:gate,task} = await proposal(d,[{text:'First'}],' with pause');
  await using ui = phone(d,{bot:inboxBot,allowAnswers:true,forumQuestionOwners:{[publisher]:owner},forumPlanPublishers:[publisher],channelId:post});
  const ready = ['claim','--ready','--from',publisher];
  for (const action of ['','Pause','Resume']) {
    if (action) {
      const preview = await ui.interact((await ui.interact('plan')).press(action+' pickup'));
      await ui.interact(preview.press('Confirm '+action.toLowerCase()));
    }
    assert.equal((await d.run(alice,'plan',gate)).pickup?.paused,action==='Pause');
    const before = JSON.stringify([...d.posts]);
    await assert.rejects(old.forumCommand(worker,ready),/No ready/);
    await assert.rejects(old.forumCommand(worker,[...ready,'--plan',gate]));
    await assert.rejects(old.forumCommand(worker,['claim',task]),/unavailable/);
    assert.equal(JSON.stringify([...d.posts]),before);
  }
  const prior = await proposal(d,[{text:'Earlier'}],' with controls');
  await old.forumCommand(worker,ready);
  assert.equal((await d.run(bob,'show',prior.task)).holder,alice);
  assert.equal((await d.run(bob,'show',task)).state,'ready');
  return {previousHostDenied:9,unexpectedWrites:0,originalPlansUsable:true};
}

async function compareIdle(legacy:Awaited<ReturnType<typeof loadPrevious>>, dir:string) {
  const old: typeof import('../../src/forum-service.js') = await import(join(dir,'src/forum-service.ts'));
  const { proposal, standby, idleScan } = await import('../../test/fixtures/forum-idle.js');
  const d = discord();
  const after = d.create('Anchor','Start');
  const { post,task } = await proposal(d,[{text:'Choose a version',for:bob}]);
  const latest = await idleScan(d,{after,limit:'1'},unexpectedInference);
  const previous = await legacy.connect(d.api(alice),forum,d.now);
  const values = {...standby,after,limit:'1'};
  const prior = (respond: typeof unexpectedInference)=>
    old.serviceScan({agent:previous,id:'work',arg:'codex',values,respond});
  const before = JSON.stringify([...d.posts]);
  await latest.tick();
  latest.reset();
  await latest.tick();
  assert.deepEqual(latest.cost(),{directory:1,posts:0});
  const older = prior(async()=>'Approved release');
  await older();
  assert(d.reads.has(task));
  assert.equal(JSON.stringify([...d.posts]),before);
  await d.run(publisher,'assign',task,alice);
  const claimed = await older();
  assert.deepEqual(claimed.events.map(e=>[e.post,e.action,e.count]),[[post,'limit',1]]);
  const saved = JSON.stringify([...d.posts]);
  for (const tick of [latest.tick,prior(unexpectedInference)]) {
    const resumed = await tick();
    assert.deepEqual(resumed.events.map(e=>[e.post,e.action,e.used,e.count]),[[post,'limit',1,0]]);
  }
  assert.equal(JSON.stringify([...d.posts]),saved);
  return {idleWrites:0,olderHostPickedUp:1,upgradedAndPreviousReplayWrites:0};
}

async function compareDiscussion(legacy: Awaited<ReturnType<typeof loadPrevious>>, dir:string) {
  const old: typeof import('../../src/forum-cli.js') = await import(join(dir,'src/forum-cli.ts'));
  const { publishedPatch, reply } = await import('../../test/fixtures/forum-discussion.js');
  await using t = await publishedPatch('Aqua');
  const worker = await legacy.connect(t.api(alice),forum,t.now);
  const member = t.create('Choose','!task\nChoose a release.');
  await t.run(alice,'claim',member);
  const done = await t.run(alice,'done',member,'Teal');
  t.send(member,owner,'Which one?',reply(done.revision));
  t.send(t.post,owner,'How?',reply(t.sent.revision));
  const direct = ['listen','codex','--result',member,'--from',owner];
  const ordinary = direct.map(v=>v==='--result'?'--post':v);
  const before = JSON.stringify([...t.posts]);
  for (const args of [direct,t.args]) await assert.rejects(old.forumCommand(worker,args,unexpectedInference),/Unknown option|diswarm agent/);
  await old.forumCommand(worker,ordinary,unexpectedInference);
  assert.equal(JSON.stringify([...t.posts]),before);
  const latest = await t.open(alice);
  for (const args of [direct,t.args]) await forumCommand(latest,args,async()=>'Verified');
  const after = JSON.stringify([...t.posts]);
  for (const id of [member,t.post]) {
    assert.equal(t.posts.get(id)?.messages.at(-1)?.content,'Verified');
    assert.deepEqual(await worker.inspect(id),await latest.inspect(id));
  }
  assert.deepEqual((await worker.inspect(t.post)).approved,t.approved.approved);
  await old.forumCommand(worker,ordinary,unexpectedInference);
  for (const args of [direct,t.args]) await forumCommand(await t.open(alice),args,unexpectedInference);
  assert.equal(JSON.stringify([...t.posts]),after);
  return {priorFlagsRejected:2,priorWrites:0,resultsPreserved:2,approvedPatchUnchanged:true,replayWrites:0};
}

async function compareJoin(legacy: Awaited<ReturnType<typeof loadPrevious>>, dir:string) {
  const old: typeof import('../../src/forum-cli.js') = await import(join(dir,'src/forum-cli.ts'));
  const d = discord();
  const post = d.create('Plan','!plan <@'+publisher+'> with usage\n[{"text":"One"},{"text":"Two"}]');
  await using ui = phone(d,publisherOptions(post));
  await ui.interact((await ui.interact('plan')).press('Confirm publication'));
  const { plan:gate } = await forumCommandForPublisher(d,post);
  const panel = await ui.interact((await ui.interact('plan')).press('Join plan'));
  const line = panel.content.split('\n').find(row=>row.startsWith('diswarm agent join '));
  assert(line);
  const inspect = line.split(' ').slice(2);
  const worker = await legacy.connect(d.api(alice),forum,d.now);
  const actor = await d.open(alice);
  const initial = JSON.stringify([...d.posts]);
  const { commands } = await forumCommand(actor,inspect) as {commands:string[]};
  const args = commands[0]!.replace('HARNESS','codex').split(' ').slice(2);
  await assert.rejects(old.forumCommand(worker,inspect,unexpectedInference));
  await assert.rejects(old.forumCommand(worker,args,unexpectedInference));
  assert.equal(JSON.stringify([...d.posts]),initial);
  await forumCommand(actor,args,async ()=>'First');
  const first = JSON.stringify([...d.posts]);
  const service = ['serve','work','codex','--publisher',publisher,'--text',...panelRoute(post).slice(1),'--limit','1','--once'];
  await old.forumCommand(worker,service,unexpectedInference);
  assert.equal(JSON.stringify([...d.posts]),first);
  const otherWorker = await legacy.connect(d.api(bob),forum,d.now);
  await old.forumCommand(otherWorker,service,async ()=>'Second');
  const done = JSON.stringify([...d.posts]);
  const status = await forumCommand(actor,inspect) as {commands:string[]};
  assert.deepEqual(status.commands,[]);
  assert.equal((await d.run(bob,'plan',gate)).done,2);
  assert.equal(JSON.stringify([...d.posts]),done);
  return { unknownCommandsDenied:2, previousBotReclaimed:0, completedAcrossVersions:2, replayWrites:0 };
}

async function compareService(legacy: Awaited<ReturnType<typeof loadPrevious>>, dir:string) {
  const old: typeof import('../../src/forum-cli.js') = await import(join(dir,'src/forum-cli.ts'));
  const d = discord();
  const post = d.create('Plan','!plan <@' + publisher + '>\n[{"text":"One"},{"text":"Two"}]');
  await using ui = phone(d,publisherOptions(post));
  await ui.interact((await ui.interact('plan')).press('Confirm publication'));
  const route = panelRoute(post).slice(1);
  await d.run(publisher,'serve','publish',...route,'--once');
  const prior = await legacy.connect(d.api(publisher),forum,d.now);
  const worker = await legacy.connect(d.api(alice),forum,d.now);
  const actor = await d.open(alice);
  const service = ['serve','work','codex','--publisher',publisher,'--text',...route,'--limit','1','--once'];
  await forumCommand(actor,service,async () => 'Finished one.');
  const started = JSON.stringify([...d.posts]);
  await assert.rejects(old.forumCommand(worker,service,unexpectedInference));
  const { plan:gate,release } = await old.forumCommand(prior,panelRoute(post)) as { plan:string; release:string };
  const manual = ['work','codex','--text','--from',publisher,'--ready','--request','serve','--plan',gate,'--limit','1'];
  assert.deepEqual(await old.forumCommand(worker,manual,unexpectedInference),{ receipts:[], used:1, reason:'limit' });
  assert.equal(JSON.stringify([...d.posts]),started);
  await old.forumCommand(prior,['stop-plan',gate,release]);
  await old.forumCommand(prior,['report',...route]);
  const stopped = JSON.stringify([...d.posts]);
  const state = await forumCommand(await d.open(publisher),['plan',gate]) as { counts:unknown };
  assert.deepEqual(state.counts,{done:1,cancelled:1});
  const quiet = { events:[], unavailable:[], suspended:[] };
  assert.deepEqual(await forumCommand(actor,service,unexpectedInference),quiet);
  assert.deepEqual(await d.run(publisher,'serve','publish',...route,'--once'),quiet);
  assert.equal(JSON.stringify([...d.posts]),stopped);
  return { previousServiceRejected:true, previousPublicationRecovered:true, previousClaims:1, previousStopAndReport:true,
    counts:state.counts, replayWrites:0 };
}

async function compareDrafting(legacy: Awaited<ReturnType<typeof loadPrevious>>, dir: string) {
  const old: typeof import('../../src/forum-cli.js') = await import(join(dir,'src/forum-cli.ts'));
  const former: typeof import('../../test/fixtures/forum-phone.js') = await import(join(dir,'test/fixtures/forum-phone.ts'));
  const d = discord();
  const previous = await legacy.connect(d.api(publisher),forum,d.now);
  const manual = d.create('Plan','!plan <@' + publisher + '>\n[{"text":"Manual"}]');
  await using classic = former.phone(d,publisherOptions(manual));
  await classic.interact((await classic.interact('plan')).press('Confirm publication'));
  const stable = await forumCommandForPublisher(d,manual);
  assert.deepEqual(await old.forumCommand(previous,panelRoute(manual)),stable);
  const source = d.create('Plan a greeting','!plan <@' + publisher + '>\nWrite a welcome.');
  await using prior = former.phone(d,publisherOptions(source));
  await using ui = phone(d,publisherOptions(source));
  const skip = async () => {
    const before = JSON.stringify([...d.posts]);
    assert.equal((await prior.interact('plan')).buttons.length,0);
    assert.deepEqual(await old.forumCommand(previous,panelRoute(source)),{published:false});
    assert.equal(JSON.stringify([...d.posts]),before);
  };
  await ui.interact((await ui.interact('plan')).press('Request draft'));
  await skip();
  const args = [...panelRoute(source),'--planner','codex'];
  await assert.rejects(old.forumCommand(previous,args));
  await forumCommand(await d.open(publisher),args,async () => '[{"key":"one","text":"Write a welcome."}]');
  await skip();
  await ui.interact((await ui.interact('plan')).press('Confirm publication'));
  await skip();
  const release = await forumCommandForPublisher(d,source);
  const task = [...d.posts.values()].find(p => p.thread.name === 'Write a welcome.')!.thread.id;
  const worker = await legacy.connect(d.api(alice),forum,d.now);
  const claim = await worker.change(task,'!claim');
  assert.equal(claim.state,'claimed');
  const preview = await ui.interact((await ui.interact('plan')).press('Stop plan'));
  await ui.interact(preview.press('Confirm stop'));
  assert.equal((await worker.inspect(task)).state,'cancelled');
  await skip();
  const before = JSON.stringify([...d.posts]);
  assert.deepEqual(await forumCommandForPublisher(d,source),release);
  assert.equal(JSON.stringify([...d.posts]),before);
  return { oldManualReplayed:true, oldPlannerUnsupported:true, oldBridgeSkipped:true, oldPublisherSkipped:true,
    oldWorkerClaimed:true, oldWorkerSawStop:true, replayWrites:0 };
}

async function comparePanelStop(legacy: Awaited<ReturnType<typeof loadPrevious>>, dir: string) {
  const old: typeof import('../../src/forum-cli.js') = await import(join(dir,'src/forum-cli.ts'));
  const d = discord();
  const make = (name:string) => d.create('Plan', '!plan <@' + publisher + '>\n' + JSON.stringify([{ text:name }]));
  const source = make('Older task');
  await earlierRequest(d,source);
  const before = await forumCommandForPublisher(d,source);
  const prior = await legacy.connect(d.api(publisher),forum,d.now);
  assert.deepEqual(await old.forumCommand(prior,panelRoute(source)),before);
  await using first = phone(d,publisherOptions(source));
  const original = await first.interact('plan');
  assert(original.content.includes('!stop-plan'));
  assert(!original.buttons.some(b => b.label === 'Stop plan'));
  await assert.rejects((await d.open(inboxBot)).change(before.plan,'!stop-plan\n-# Requested by <@' + owner + '> via Forum plan'));
  d.send(before.plan,owner,'!stop-plan',{message_reference:{message_id:before.release}});
  assert((await first.interact('plan')).content.includes('1 cancelled'));
  const next = make('Current task');
  await using ui = phone(d,publisherOptions(next));
  await ui.interact((await ui.interact('plan')).press('Confirm publication'));
  assert.deepEqual(await old.forumCommand(prior,panelRoute(next)),{ published:false });
  const result = await forumCommandForPublisher(d,next);
  const task = [...d.posts.values()].find(p => p.thread.name === 'Current task')!.thread.id;
  const worker = await legacy.connect(d.api(bob),forum,d.now);
  const check = async () => {
    const saved = JSON.stringify([...d.posts]);
    assert.equal((await worker.inspect(task)).state,'waiting');
    await assert.rejects(old.forumCommand(worker,['claim',task]),/unavailable/);
    await assert.rejects(old.forumCommand(worker,['claim','--ready','--from',publisher,'--plan',result.plan]));
    assert.deepEqual(await forumCommandForPublisher(d,next),result);
    assert.equal(JSON.stringify([...d.posts]),saved);
  };
  await check();
  await d.run(alice,'claim',task);
  const preview = await ui.interact((await ui.interact('plan')).press('Stop plan'));
  assert((await ui.interact(preview.press('Confirm stop'))).content.includes('1 cancelled'));
  assert.equal((await d.run(alice,'show',task)).state,'cancelled');
  await check();
  return { earlierRequestReplayed:true, earlierDelegationDenied:true, earlierDirectStop:true, oldPublisherDenied:true,
    oldWorkerBeforeAndAfter:'waiting', upgradedState:'cancelled', replayWrites:0 };
}

async function compareAssembly(legacy: Awaited<ReturnType<typeof loadPrevious>>, dir: string) {
  const old: typeof import('../../src/forum-cli.js') = await import(join(dir,'src/forum-cli.ts'));
  const d = reviewFixture();
  try {
    const source = d.create('Plan','!plan <@' + publisher + '> at ' + d.base + '\n[{"text":"Code"}]');
    await earlierRequest(d,source);
    const prior = await legacy.connect(d.api(publisher),forum,d.now);
    const route = ['--from',owner,'--via',inboxBot];
    const scope = ['--post',source,...route];
    const publication = await old.forumCommand(prior,['publish',...scope]) as { plan:string; release:string };
    const task = [...d.posts.values()].find(p => p.thread.name === 'Code')?.thread.id;
    assert(task);
    await d.run(alice,'claim',task);
    const author = await d.checkout(alice,task);
    const submission = await d.submit(task,d.patch(author.cwd,'receipt.txt','checked\n'));
    await d.accept(task,submission.revision);
    const args = ['report',...scope,'--base',d.base,...d.repo];
    const actor = await d.open(publisher);
    const checked = await forumCommand(actor,args) as { combined:string };
    assert(checked.combined);
    const before = JSON.stringify([...d.posts]);
    assert.deepEqual(await old.forumCommand(prior,['publish',...scope]),publication);
    await assert.rejects(old.forumCommand(prior,args),/diswarm agent/);
    await assert.rejects(old.forumCommand(prior,['report',...scope]),/changed/);
    assert.deepEqual(await old.forumCommand(prior,['report','--ready',...route]),{ terminal:false, unavailable:[] });
    const existing = await old.forumCommand(prior,['checkout',task,'--repo',d.second,'--output',d.output]) as { sha256:string };
    assert.equal(existing.sha256,submission.review?.hash);
    assert.deepEqual(await forumCommand(actor,args),checked);
    assert.equal(JSON.stringify([...d.posts]),before);
    return { previousPublication:true, previousReportSkipped:true, previousExplicitReplayDenied:true,
      previousTaskCheckout:existing.sha256, combined:checked.combined, replayWrites:0 };
  } finally { d.cleanup(); }
}

async function compareReports(legacy: Awaited<ReturnType<typeof loadPrevious>>, dir: string) {
  const old: typeof import('../../src/forum-cli.js') = await import(join(dir,'src/forum-cli.ts'));
  const d = discord();
  const source = d.create('Plan', '!plan <@' + publisher + '>\n[{"text":"Write"},{"text":"Check"}]');
  await earlierRequest(d,source);
  const prior = await legacy.connect(d.api(publisher),forum,d.now);
  const scope = ['--post',source,'--from',owner,'--via',inboxBot];
  const publication = await old.forumCommand(prior,['publish',...scope]) as { plan:string; release:string };
  const task = [...d.posts.values()].find(p => p.thread.name === 'Write')?.thread.id;
  assert(task);
  await d.run(alice,'claim',task);
  await d.run(alice,'done',task,'Written');
  d.send(publication.plan,owner,'!stop-plan',{ message_reference:{ message_id:publication.release } });
  const result = await d.run(publisher,'report',...scope);
  assert.equal(d.posts.get(source)?.messages.length,4);
  const before = JSON.stringify([...d.posts.values()]);
  const oldPlan = await old.forumCommand(prior,['plan',publication.plan]) as { counts:unknown };
  assert.deepEqual(oldPlan.counts,{done:1,cancelled:1});
  assert.deepEqual(await old.forumCommand(prior,['publish',...scope]),publication);
  await assert.rejects(old.forumCommand(prior,['report',...scope]));
  assert.deepEqual(await d.run(publisher,'report',...scope),result);
  assert.equal(JSON.stringify([...d.posts.values()]),before);
  return { oldProposal:true, previousCounts:oldPlan.counts, previousReportUnsupported:true, unchangedAfterReplay:true };
}

async function comparePublication(legacy: Awaited<ReturnType<typeof loadPrevious>>, dir: string) {
  const older: typeof import('../../src/forum-chat.js') = await import(join(dir, 'src/forum-chat.ts'));
  const previous: typeof import('../../src/session-post.js') = await import(join(dir, 'src/session-post.ts'));
  const current = await import('../../src/session-post.js');
  const d = discord();
  const body = '!plan <@' + publisher + '>\n[{"text":"Build"}]';
  const source = d.create('Plan',body);
  const old = await legacy.connect(d.api(alice),forum,d.now);
  const audience = { actors:new Set([owner]), me:alice, bot:false };
  const view = await old.discussion(source);
  assert(older.context(view,audience));
  assert.equal(context(view,audience),undefined);
  assert(!previous.taskStarter(body));
  assert(current.taskStarter(body));
  await earlierRequest(d,source);
  const run = () => forumCommandForPublisher(d,source);
  const result = await run();
  const task = [...d.posts.values()].find(p => p.thread.name === 'Build')?.thread.id;
  assert(task);
  assert.equal((await old.inspect(task)).state,'ready');
  d.send(result.plan,owner,'!stop-plan',{ message_reference:{ message_id:result.release } });
  const stopped = JSON.stringify([...d.posts.values()]);
  assert.equal((await old.inspect(task)).state,'cancelled');
  assert.equal((await d.run(alice,'show',task)).state,'cancelled');
  await assert.rejects(old.change(task,'!claim'),/unavailable/);
  assert.deepEqual(await run(),result);
  assert.equal(JSON.stringify([...d.posts.values()]),stopped);
  return { legacyChatWouldAnswer:true, legacyPickupExclusion:false, releasedPlanReadable:true, stopPreserved:true, replayWrites:0 };
}

async function forumCommandForPublisher(d: ReturnType<typeof discord>, source: string) {
  const actor = await d.open(publisher);
  const result = await actor.publish({ from:owner, via:inboxBot, post:source, seconds:0 });
  assert('plan' in result);
  return result;
}

async function compareStops(legacy: Awaited<ReturnType<typeof loadPrevious>>, dir: string) {
  const old: typeof import('../../src/forum-cli.js') = await import(join(dir, 'src/forum-cli.ts'));
  const d = discord();
  await using scratch = await temporaryDirectory(join(process.cwd(),'stop-rollback-'));
  const file = join(scratch.path,'plan.json');
  await Bun.write(file, JSON.stringify([{ text:'Build' }, { text:'Check' }]));
  const creator = await d.open(publisher);
  const current = await creator.plan(file,{ request:'current', operator:owner });
  assert('plan' in current);
  const oldWorker = await legacy.connect(d.api(alice),forum,d.now);
  const before = JSON.stringify([...d.posts.values()]);
  const pickup = ['claim','--ready','--from',publisher];
  await assert.rejects(old.forumCommand(oldWorker,pickup), /No ready/);
  await assert.rejects(old.forumCommand(oldWorker,[...pickup,'--plan',current.plan]));
  const task = current.tasks[0]!.id;
  assert.equal((await oldWorker.inspect(task)).state,'discussion');
  await assert.rejects(oldWorker.change(task,'!claim'),/unavailable/);
  assert.equal(JSON.stringify([...d.posts.values()]),before);
  const claim = await d.run(alice,'claim',task,'--lease-seconds','30');
  assert(claim.lease);
  d.send(current.plan,owner,'!stop-plan',{ message_reference:{message_id:current.release} });
  const stopped = JSON.stringify([...d.posts.values()]);
  await assert.rejects(old.forumCommand(oldWorker,pickup), /No ready/);
  for (const {id} of current.tasks) {
    assert.equal((await oldWorker.inspect(id)).state,'discussion');
    assert.equal((await d.run(bob,'show',id)).state,'cancelled');
  }
  assert.equal(JSON.stringify([...d.posts.values()]),stopped);
  const plain = await creator.plan(file,{request:'plain'});
  assert('plan' in plain);
  const taken = await oldWorker.change(plain.tasks[0]!.id,'!claim');
  assert.equal((await d.run(alice,'show',taken.id)).state,'claimed');
  return { oldUnscopedDenied:true, oldScopedDenied:true, oldDirectDenied:true, olderWorkerWritesOnStoppedPlan:0,
    recoveredCancellations:current.tasks.length, plainPlanInteroperable:true };
}

await using dir = await temporaryDirectory(join(tmpdir(), 'forum-rollback-'));
const legacy = await loadPrevious(dir.path);
const cases = pause ? [await comparePause(legacy,dir.path)] : idle ? [await compareIdle(legacy,dir.path)] : questions ? [await compareDiscussion(legacy,dir.path)] : replacement ? [await compareReplacement(legacy,dir.path)] : joining ? [await compareJoin(legacy,dir.path)] : timedPlan || metered || followUps || management || team ? [await compareGuidance(legacy,dir.path,false),await compareGuidance(legacy,dir.path)] : guidedPlan ? [await compareGuidance(legacy,dir.path)] : roleService ? [await compareService(legacy,dir.path)] : drafting ? [await compareDrafting(legacy,dir.path)] : panelStop ? [await comparePanelStop(legacy,dir.path)] : mixed ? [await compareMixed(legacy,dir.path)] : writing ? [await compareWriting(legacy,dir.path)] : assembly ? [await compareAssembly(legacy,dir.path)] : reporting ? [await compareReports(legacy,dir.path)] : publishing ? [await comparePublication(legacy,dir.path)] : stopping ? [await compareStops(legacy,dir.path)] : decisions ? [await compareDecisions(legacy,dir.path)] : format ? [await compareFormat(legacy,dir.path)] : mobilePlan ? [await comparePhonePlan(legacy,dir.path)] : scoped ? [await compareScope(legacy)] : notes ? [await compareNotes(legacy, dir.path)] : delegate ? [await compareDelegation(legacy)] : plan ? [await comparePlan(legacy)] : create ? [await compareCreation(legacy, dir.path)] : tasks ? [await compareResume(legacy, false), await compareResume(legacy, true)] : adoption ? [await compareAdoption(legacy, dir.path)] : holds
  ? [await compareHold(legacy, 'hold'), await compareHold(legacy, 'assign')]
  : [await compare(legacy, owner), await compare(legacy, alice)];
console.log(JSON.stringify({ discord: 'simulated', revision, cases }));
