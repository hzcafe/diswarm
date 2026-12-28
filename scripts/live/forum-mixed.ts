import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { sha256Hex } from '../../src/digest.js';
import type { assemble } from '../../src/forum-assembly.js';
import { forumCommand } from '../../src/forum-cli.js';
import type { planStatus } from '../../src/forum-plan-scope.js';
import { alice, bob, inboxBot, other, owner, publisher } from '../../test/fixtures/forum.js';
import { phone } from '../../test/fixtures/forum-phone.js';
import { git, reviewFixture } from '../../test/fixtures/forum-review.js';
import { forumProcess } from './forum-process.js';

type Fixture = ReturnType<typeof reviewFixture>;
const settings = { bot:inboxBot, allowAnswers:true, forumQuestionOwners:{ [publisher]:owner }, forumPlanPublishers:[publisher] };
const editor = '100000000000000042';

async function decide(d: Fixture, id: string, choice: string) {
  const options = { ...settings, path:join(d.dir,'inbox.db') };
  let token: string;
  {
    await using ui = phone(d,options);
    const inbox = await ui.interact();
    const picker = await ui.interact(inbox.press('Answer 1'));
    const preview = await ui.interact(...picker.select(choice));
    token = preview.press('Post answer');
  }
  await using ui = phone(d,options);
  for (let i=0; i<2; i++) assert((await ui.interact(token)).content.includes('Answer posted'));
  const answers = d.posts.get(id)!.messages.filter(m => m.content.startsWith('!clarify'));
  assert.equal(answers.length,1);
  assert(answers[0]?.content.includes(owner) && answers[0].content.endsWith(choice));
}

async function propose(d: Fixture, options: string[]) {
  const question = JSON.stringify({ question:'Which code?', options });
  const rows = [
    { title:'Save', key:'save', for:alice, needs:['choice'],
      text:'Replace receipt.txt with exactly the 12-character answer in the Choose task result and a single newline.' },
    { title:'Choose', key:'choice', kind:'text', for:editor,
      text:'If no !clarify has been supplied, return exactly !block ' + question +
        '\nOnce a clarification exists, return only the selected 12-character code. No formatting.' }
  ];
  const source = d.create('Plan receipt', '!plan <@'+publisher+'> at '+d.base+'\n'+JSON.stringify(rows));
  await using ui = phone(d,{ ...settings,channelId:source });
  const preview = await ui.interact('plan');
  assert(preview.content.includes('Choose · Text') && preview.content.includes('Save · Code'));
  await ui.interact(preview.press('Confirm publication'));
  const route = ['--from',owner,'--via',inboxBot,'--post',source];
  const result = await forumCommand(await d.open(publisher),['publish',...route]) as { plan:string; release:string };
  const status = await forumCommand(await d.open(alice),['plan',result.plan]) as Awaited<ReturnType<typeof planStatus>>;
  const [save,choose] = status.tasks;
  assert(save?.kind === 'code' && choose?.kind === 'text' && save.state === 'waiting');
  return { ...result, source, route, code:save.id, text:choose.id };
}

async function run(d: Fixture) {
  const neighbor = d.create('Unrelated','!task',other);
  const chosen = randomBytes(6).toString('hex');
  const { source, plan, release, code, text, route } = await propose(d,[randomBytes(6).toString('hex'),chosen]);
  const ready = ['--ready','--from',publisher,'--plan',plan];
  const write = (request:string) => forumProcess(d,text,'work',{ actor:editor,related:[plan,code],
    args:['codex',...ready,'--text','--request',request] });
  const local = ['--base',d.base];
  const work = ['claude',...ready,...local,'--path','receipt.txt','--reviewer',bob,'--request','save','--retry-format',...d.repo];
  assert.equal((await write('ask')).state,'blocked');
  assert.deepEqual(await forumCommand(await d.open(alice),['work',...work,'--limit','1'],async () => {
    throw new Error('Early inference');
  }),{ receipts:[],used:0,reason:'idle' });
  await decide(d,text,chosen);
  assert.equal((await write('answer')).result,chosen);
  d.posts.get(text)!.thread.thread_metadata.archived = true;
  const related = [plan,text];
  const candidate = await forumProcess(d,code,'work',{ actor:alice,related,args:work });
  assert(candidate.review && candidate.holder === alice && candidate.review.reviewer === bob);
  const review = await forumProcess(d,code,'review',{ actor:bob,related,
    args:['codex',...ready,...local,'--by',alice,'--repo',d.second,'--retry-format'] });
  assert.equal(review.approved?.hash,candidate.review.hash);
  const report = async () => forumCommand(await d.open(publisher),['report',...route,...local,...d.repo]);
  const outcome = await report() as { combined:string; approved:number; done:number };
  assert(outcome.combined && outcome.approved === 1 && outcome.done === 2);
  const before = JSON.stringify([...d.posts]);
  assert.deepEqual(await report(),outcome);
  const messages = d.posts.get(source)!.messages;
  assert.equal(messages.length,4);
  assert(messages[3]?.content.includes('[Text 2]') && messages[3].content.includes('[Patch 1]'));
  await using ui = phone(d,{ ...settings,channelId:source });
  assert((await ui.interact('plan')).content.includes(outcome.combined));
  const args = ['checkout','--plan',plan,'--after',release,'--from',publisher,...local,
    '--repo',d.second,'--output',d.output,'--version',outcome.combined];
  const result = await forumCommand(await d.open(bob),args) as Awaited<ReturnType<typeof assemble>>;
  assert.equal(result.textResults?.[0]?.sha256,sha256Hex(chosen));
  assert.equal(result.patches[0]?.sha256,candidate.review.hash);
  assert.equal(git(result.cwd,'rev-parse','HEAD').toString().trim(),outcome.combined);
  assert.equal(git(result.cwd,'status','--porcelain').length,0);
  assert.equal(await Bun.file(join(result.cwd,'receipt.txt')).text(),chosen+'\n');
  assert.equal(JSON.stringify([...d.posts]),before);
  assert(!d.reads.has(neighbor) && d.posts.get(neighbor)?.messages.length === 1);
  return { discord:'simulated', phone:'scripted', workerProcesses:4, question:'codex', answers:1, inboxRestart:true,
    archivedDecision:true, author:'claude', reviewer:'codex', distinctWorkerBots:3, combined:outcome.combined,
    textResults:result.textResults, patches:result.patches, clean:true, matched:true, replayWrites:0, unrelatedReads:0 };
}

const trial = reviewFixture();
try { console.log(JSON.stringify(await run(trial))); }
finally { trial.cleanup(); }
