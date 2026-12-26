import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Routes } from 'discord.js';
import { z } from 'zod';
import { sha256Hex } from '../../src/digest.js';
import { ForumAgent } from '../../src/forum-agent.js';
import { postReceipt, type Transport } from '../../src/forum-api.js';
import { forumCommand } from '../../src/forum-cli.js';
import { expandedResults, verifyResult } from '../../src/forum-evidence.js';
import { nativeReply, type Harness, type Respond } from '../../src/forum-native.js';
import { discordId } from '../../src/forum-task.js';
import { alice, bob, forum as simulated, other, owner } from '../../test/fixtures/forum.js';
import { reviewFixture } from '../../test/fixtures/forum-review.js';
import { forumProcess } from './forum-process.js';
import { archivedTrial } from './forum-transfer.js';

const titles = ['Scripted writing · source','Scripted writing · extraction','Scripted writing · confirmation'];
const question = 'Which fixture color?';
const answer = 'Aqua';
const marker = 'This scripted task needs no member action.\n';
const document = (code:string) => marker + 'Fixture line.\n'.repeat(170) + 'Final code ' + code;
const receipt = z.object({ id:z.string() });
const never: Respond = async () => { throw new Error('Unexpected extra inference'); };
const spent = { receipts:[],used:1,reason:'limit' };

function restricted(rest:Transport, forum:string, actor:string, created:(post:string) => void) {
  const posts:string[] = [];
  const allowed = new Set<string>([Routes.user('@me'),Routes.currentApplication(),Routes.channel(forum)]);
  let offline = false; let writes = 0;
  const transport:Transport = {
    async get(path, options) {
      if (offline) throw new Error('Scripted disconnect');
      assert(allowed.has(path),'Unexpected read outside this trial');
      const value = await rest.get(path,options);
      if (Array.isArray(value)) assert(value.every(m => m.author.id === actor && m.author.bot && !m.webhook_id && !m.edited_timestamp));
      return value;
    },
    async post(path, options) {
      const create = path === Routes.threads(forum);
      assert(!offline && writes < 12);
      assert(create ? posts.length < 3 : posts.some(p => path === Routes.channelMessages(p)));
      const result = await rest.post(path,options);
      writes++;
      if (create) {
        const id = discordId(postReceipt.parse(result).id);
        posts.push(id);
        created(id);
        allowed.add(Routes.channel(id));
        allowed.add(Routes.channelMessages(id));
        allowed.add(Routes.channelMessage(id,id));
      } else if (options?.files?.length) {
        offline = true;
        throw new Error('Scripted disconnect');
      }
      return result;
    }
  };
  return {
    get writes() { return writes; },
    async connect() {
      offline = false;
      const agent = await ForumAgent.connect(transport,forum);
      assert.equal(agent.me,actor);
      return agent;
    }
  };
}

async function inspect(agent:ForumAgent, posts:string[]) {
  const [source,extract,confirm] = await Promise.all(posts.map(id => agent.snapshot()(id)));
  assert(source && extract && confirm);
  for (const [index,view] of [source,extract,confirm].entries()) {
    assert.equal(view.thread.name,titles[index]);
    assert.equal(view.thread.owner_id,agent.me);
    assert.equal(view.task.state,'done');
    assert.equal(view.task.holder,agent.me);
    assert.equal(view.messages.length,index ? 3 : 6);
    assert.equal(view.accepted.size,view.messages.length);
    assert(view.messages.every(m => m.author.id === agent.me && m.author.bot && !m.webhook_id && !m.edited_timestamp));
    assert.deepEqual(view.task.needs,index ? [posts[index-1]] : []);
  }
  const code = extract.task.result;
  assert(code && /^[a-f0-9]{16}$/.test(code));
  assert(!source.task.result?.includes(code));
  assert.equal(confirm.task.result,'Confirmed ' + code);
  assert.equal(source.messages[2]?.content,'!block ' + question);
  assert.equal(source.messages[3]?.content,'!clarify ' + answer);
  assert.equal(source.messages[3].message_reference?.message_id,source.messages[2].id);
  const sha256 = sha256Hex(document(code));
  await verifyResult(source,sha256);
  const first = await expandedResults(extract); const second = await expandedResults(confirm);
  assert.equal(first?.[0]?.result,document(code));
  assert.equal(second?.[0]?.result,code);
  assert.equal(first[0].message,source.task.revision);
  assert.equal(second[0].message,extract.task.revision);
  return { posts, question:source.messages[2].id, clarification:source.messages[3].id, attachment:source.messages.at(-1)?.attachments[0]?.id,
    results:[source.task.revision,extract.task.revision,confirm.task.revision], bytes:Buffer.byteLength(document(code)), sha256, lastLineMatched:true };
}

type Trial = { forum:string; actor:string; created:(id:string)=>void };
export function writingTrial(rest:Transport,forum:string,actor:string,created:Trial['created']) {
  return exerciseWriting(rest,{ forum,actor,created },nativeReply);
}

export async function exerciseWriting(rest:Transport,{ forum,actor,created }:Trial,respond:Respond) {
  const trial = restricted(rest,forum,actor,created);
  const create = async (i:number, brief:string, parent?:string) => {
    const args = ['create',titles[i]!,marker+brief,'--for',actor,...parent ? ['--needs',parent] : []];
    return receipt.parse(await forumCommand(await trial.connect(),args)).id;
  };
  const source = await create(0,'Prepare the fixture.');
  const extract = await create(1,'Return just the 16-character code after "Final code" in the prerequisite result. No punctuation or formatting.',source);
  const confirm = await create(2,'Return the word Confirmed followed by one space and the exact code in the prerequisite result. No punctuation or formatting.',extract);
  const run = async (post:string,key:string,reply:Respond,harness:Harness='codex') => {
    const args = ['work',harness,'--text','--ready','--request',key,'--from',actor,'--post',post,'--limit','1'];
    return forumCommand(await trial.connect(),args,reply);
  };
  assert.deepEqual(await run(extract,'extract',never),{ receipts:[],used:0,reason:'idle' });
  const blocked = await run(source,'ask',async () => '!block ' + question);
  const pending = z.object({ receipts:z.tuple([z.object({ revision:z.string(),state:z.literal('blocked') })]) }).parse(blocked);
  await forumCommand(await trial.connect(),['clarify',source,pending.receipts[0].revision,answer]);
  const code = randomBytes(8).toString('hex');
  await assert.rejects(run(source,'seed',async (_,prompt) => {
    assert(prompt.includes('!clarify ' + answer));
    return document(code);
  }),/Scripted disconnect/);
  for (const key of ['ask','seed']) assert.deepEqual(await run(source,key,never),spent);
  for (const [post,key,harness,expected] of [[extract,'extract','codex',code],[confirm,'confirm','claude','Confirmed '+code]] as const) {
    const result = await run(post,key,async (...args) => {
      assert.equal(args[0],harness);
      assert(args[1].includes(code));
      const text = await respond(...args);
      assert.equal(text.trim(),expected);
      return text;
    },harness);
    assert.equal(z.object({ used:z.number() }).parse(result).used,1);
    assert.deepEqual(await run(post,key,never,harness),spent);
  }
  const evidence = await inspect(await trial.connect(),[source,extract,confirm]);
  assert.equal(trial.writes,12);
  return { ...evidence, writes:trial.writes, scriptedSource:true, lostReceipt:true, prematureClaimsDenied:1, replayWrites:0,
    unrelatedMessageReads:0, harnesses:['codex','claude'] };
}

async function readBack(posts:string[]) {
  const records = [];
  for (const [index,title] of titles.entries()) records.push(await archivedTrial(discordId(posts[index]),title));
  const [source] = records;
  assert(source);
  const result = await inspect(source.agent,posts);
  return { checkedAt:new Date(), forum:source.forum, ...result, archived:true, production:records.map(r => r.production) };
}

async function processes(d: ReturnType<typeof reviewFixture>, posts: string[]) {
  const [source,extract] = posts;
  assert(source && extract);
  const code = (await d.run(alice,'show',extract)).result;
  assert(code);
  d.posts.get(source)!.thread.thread_metadata.archived = true;
  const first = d.create('Read','!task <@' + bob + '> after <#' + source + '>\nReturn only the code after Final code on the last line.');
  const second = d.create('Verify','!task <@' + alice + '> after <#' + first + '>\nReturn exactly Confirmed followed by one space and the prerequisite code.');
  for (const [id,actor,harness,related,expected] of [
    [first,bob,'claude',[source],code],
    [second,alice,'codex',[source,first],'Confirmed ' + code]
  ] as const) {
    const args = [harness,'--text','--ready','--from',owner,'--post',id,'--request','check'];
    const saved = await forumProcess(d,id,'work',{ actor,args,related:[...related] });
    assert.equal(saved.state,'done');
    assert.equal(saved.holder,actor);
    assert.equal(saved.result,expected);
  }
  return { bots:2, harnesses:['claude','codex'], archivedSource:true, lastLineMatched:true };
}

async function rehearsal() {
  const d = reviewFixture();
  try {
    const neighbor = d.create('Other','!task',other);
    const result = await writingTrial(d.api(alice),simulated,alice,() => {});
    const separateCli = await processes(d,result.posts);
    assert(!d.reads.has(neighbor));
    return { discord:'simulated', ...result, separateCli };
  } finally { d.cleanup(); }
}

if (import.meta.main) {
  const ids = process.argv.slice(2);
  assert(ids.length === 0 || ids.length === 3);
  console.log(JSON.stringify(ids.length ? await readBack(ids.map(discordId)) : await rehearsal()));
}
