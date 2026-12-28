import assert from 'node:assert/strict';
import { randomBytes, randomInt } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { forumCommand } from '../../src/forum-cli.js';
import { nativeReply, type Respond } from '../../src/forum-native.js';
import { temporaryDirectory } from '../../src/temporary-directory.js';
import { alice, bob, discord, inboxBot, other, owner } from '../../test/fixtures/forum.js';
import { phone } from '../../test/fixtures/forum-phone.js';
import { reviewFixture } from '../../test/fixtures/forum-review.js';

function trace() {
  let calls = 0;
  const respond: Respond = (harness, prompt, signal, options) => {
    const format = options?.formatQuestion;
    assert(format);
    return nativeReply(harness, prompt, signal, { ...options, formatQuestion: json => {
      calls++;
      return format(json);
    } });
  };
  return { respond, questions: () => calls };
}

const colors = ['Aqua','Gold'].map(label => label + '-' + randomBytes(4).toString('hex'));
const ask = 'If there is no creator clarification yet, call the native request_user_input_async tool now. ' +
  'Ask one question "Which release color?" with these exact options ' + JSON.stringify(colors) + ' and wait.';

async function answer(d: ReturnType<typeof discord>, post:string, selected:string, hash?:string) {
  const blocked = await d.run(bob,'show',post);
  assert.equal(blocked.state,'blocked');
  await using dir = await temporaryDirectory(join(tmpdir(),'question-'));
  const config = { bot:inboxBot, allowAnswers:true, path:join(dir.path,'phone.sqlite') };
  let confirm: string;
  {
    await using ui = phone(d,config);
    const details = await ui.interact((await ui.interact()).press('Answer 1'));
    assert.deepEqual(details.menu?.options?.map(o => o.label), colors);
    if (hash) assert(JSON.stringify(details.embeds).includes(hash.slice(0,12)));
    const preview = await ui.interact(...details.select(selected));
    assert(preview.content.includes('/' + post + '/' + blocked.revision));
    confirm = preview.press('Post answer');
  }
  {
    await using ui = phone(d,config);
    const deliver = ui.rest.post;
    ui.rest.post = async (...args) => { await deliver(...args); throw new Error('Lost response'); };
    for (let i=0; i<2; i++) assert((await ui.interact(confirm)).content.includes('Answer posted'));
  }
  const messages = d.posts.get(post)?.messages;
  assert(messages);
  const answers = messages.filter(m => m.content.startsWith('!clarify'));
  assert.equal(answers.length,1);
  assert.equal(answers[0]?.message_reference?.message_id,blocked.revision);
  assert.equal(answers[0].author.id,inboxBot);
  assert.equal(answers[0].content,'!clarify <@' + owner + '> via Inbox\n' + selected);
}

async function writing() {
  const d = discord();
  const post = d.create('Select the release color', '!task via <@' + inboxBot + '>\n' +
    'The release color needs an explicit creator decision. ' + ask +
    ' Once a creator clarification is present, return only the selected color code exactly as written.');
  const child = d.create('Dependent', '!task after <#' + post + '>\nUse the release color.');
  const neighbor = d.create('Unrelated session', 'Private chat', other, { parent: other });
  const scope = ['--ready','--text','--from',owner,'--post',post,'--request'];
  const author = trace();
  await forumCommand(await d.open(alice), ['work','codex',...scope,'first'], author.respond);
  assert.equal(author.questions(),1,'The worker did not ask through the native tool');
  assert.equal((await d.run(bob,'show',child)).state,'waiting');
  const selected = colors[randomInt(colors.length)];
  assert(selected);
  await answer(d,post,selected);
  assert.equal((await d.run(bob,'show',child)).state,'waiting');
  const instruction = d.send(post,owner,'Return the exact code I confirmed.');
  await forumCommand(await d.open(bob), ['work','claude',...scope,'resume']);
  const finished = await d.run(alice,'show',post);
  assert.equal(finished.state,'done');
  assert.equal(finished.result?.trim(), selected);
  assert.equal((await d.run(alice,'show',child)).state,'ready');
  instruction.content = 'The release colour has changed. Wait for a new decision.';
  instruction.edited_timestamp = new Date().toISOString();
  const saved = JSON.stringify([...d.posts]);
  const blocked = await d.run(alice,'show',child);
  assert.equal(blocked.state,'waiting');
  assert.deepEqual(blocked.evidenceIssue,{scope:'dependency',reason:'inputs'});
  const retry = await forumCommand(await d.open(alice),['work','codex','--ready','--text','--from',owner,
    '--post',child,'--request','after-edit','--limit','1'],async()=>{throw new Error('Stale input reached the model');});
  assert.deepEqual(retry,{receipts:[],used:0,reason:'idle'});
  assert.equal(JSON.stringify([...d.posts]),saved);
  assert(!d.reads.has(neighbor));
  assert.equal(d.posts.get(neighbor)?.messages.length,1);
  console.log(JSON.stringify({discord:'simulated',native:'request_user_input_async',phoneRestart:true,lostReceipt:true,
    answers:1,resumedBy:'claude',matched:true,dependent:'ready',afterEdit:'waiting',staleClaims:0,unrelatedReads:0}));
}

async function review(d: ReturnType<typeof reviewFixture>) {
  const selected = colors[randomInt(colors.length)];
  assert(selected);
  const post = d.create('Check the release color', '!task <@' + alice + '> in sample via <@' + inboxBot + '>\n' +
    'Author, set receipt.txt to ' + selected + ' with one trailing newline. Reviewer, the release color requires creator confirmation. ' +
    ask + ' After clarification check the file against the confirmed color.');
  const scope = ['--ready','--from',owner,'--project','sample','--base',d.base,'--post',post];
  await forumCommand(await d.open(alice), ['work','claude',...scope,'--request','make','--reviewer',bob,'--path','receipt.txt',...d.repo]);
  const candidate = (await d.run(bob,'show',post)).review;
  assert(candidate);
  const reviewer = trace();
  const args = ['review','codex',...scope,'--by',alice,'--repo',d.second,'--limit','2','--after',post];
  await forumCommand(await d.open(bob), args, reviewer.respond);
  await answer(d,post,selected,candidate.hash);
  assert.deepEqual((await d.run(alice,'show',post)).review, candidate);
  await forumCommand(await d.open(bob), args);
  const result = await d.run(alice,'show',post);
  assert.equal(result.state,'done');
  assert.equal(result.approved?.message,candidate.message);
  const dependent = await d.checkout(bob,await d.code(post));
  assert.deepEqual(dependent.prerequisites,[{task:post,message:candidate.message,sha256:candidate.hash}]);
  assert.equal(readFileSync(join(dependent.cwd,'receipt.txt'),'utf8'),selected + '\n');
  console.log(JSON.stringify({discord:'simulated',author:'claude',reviewer:'codex',nativeQuestions:reviewer.questions(),
    answers:1,phoneRestart:true,lostReceipt:true,patch:candidate.hash,verifiedCheckout:true}));
}

await writing();
const fixture = reviewFixture();
try { await review(fixture); } finally { fixture.cleanup(); }
