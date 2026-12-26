import assert from 'node:assert/strict';
import {ForumAgent} from '../src/forum-agent.js';
import {postReceipt} from '../src/forum-api.js';
import {forumCommand} from '../src/forum-cli.js';
import {discord, forum, other, owner} from '../test/fixtures/forum.js';

const tasks = 12;
const requestMs = 20;
const tag = '700000000000000001';

function makeBatch(workers: number, named: boolean, lanes: number) {
  const d = discord();
  const lane = (index: number) => String(BigInt(tag) + BigInt(index % lanes));
  for (let i = 0; i < lanes; i++) {
    d.tags.push({id: lane(i), name: 'Tasks ' + i});
  }
  const after = d.create('Earlier', '!task');
  const neighbor = d.create('Another creator', '!task', other);
  const unrelated = d.posts.get(neighbor);
  assert(unrelated);
  unrelated.thread.applied_tags = [tag];
  d.create('Another tag', '!task');
  const bots = Array.from({length: workers}, (unused, i) =>
    String(300000000000000000n + BigInt(i)),
  );
  const posts = Array.from({length: tasks}, (unused, i) => {
    const to = named ? ' <@' + bots[i % workers] + '>' : '';
    const post = d.create('Job ' + i, '!task' + to + '\nSend a result.');
    const entry = d.posts.get(post);
    assert(entry);
    entry.thread.applied_tags = [lane(i)];
    return post;
  });
  return {d, bots, posts, named, workers, lane, after};
}

type Batch = ReturnType<typeof makeBatch>;

function args({lane, after, named}: Batch, slot: number) {
  return [
    'serve',
    'work',
    'codex',
    '--text',
    '--direct',
    '--tag',
    lane(slot),
    '--from',
    owner,
    '--after',
    after,
    '--limit',
    '1',
    '--once',
    ...(named ? [] : ['--pool']),
  ];
}

function runner(batch: Batch, modelMs: number) {
  const {d} = batch;
  let gets = 0;
  let writes = 0;
  let turns = 0;
  const start = performance.now();
  const done: number[] = [];
  async function run(bot: string, slot: number) {
    const api = d.api(bot);
    const get = api.get;
    const send = api.post;
    api.get = async (path, options) => {
      gets++;
      const value = await get(path, options);
      await Bun.sleep(requestMs);
      return value;
    };
    api.post = async (path, options) => {
      writes++;
      await Bun.sleep(requestMs);
      const result = await send(path, options);
      const {id} = postReceipt.parse(result);
      const post = path.split('/')[2];
      assert(post);
      const message = d.posts.get(post)?.messages.find(m => m.id === id);
      assert(message);
      message.author.bot = true;
      if (message.content.startsWith('!done ')) {
        done.push(Math.round(performance.now() - start));
      }
      return result;
    };
    const agent = await ForumAgent.connect(api, forum, d.now);
    const outcome = await forumCommand(agent, args(batch, slot), async () => {
      turns++;
      await Bun.sleep(modelMs);
      return 'Done.';
    });
    assert(
      outcome &&
        typeof outcome === 'object' &&
        'unavailable' in outcome &&
        'suspended' in outcome,
    );
    assert.deepEqual(outcome.unavailable, []);
    assert.deepEqual(outcome.suspended, []);
  }
  return {run, start, done, counts: () => ({gets, writes, turns})};
}

async function verify({d, bots, posts, named, workers, lane}: Batch) {
  const first = bots[0];
  assert(first);
  const read = (await d.open(first)).snapshot();
  const holders = new Map<string, number>();
  let claims = 0;
  for (const [i, post] of posts.entries()) {
    const view = await read(post);
    const attempts = view.messages.filter(m => m.content.startsWith('!claim '));
    claims += attempts.length;
    assert.equal(attempts.filter(m => view.accepted.has(m.id)).length, 1);
    assert.equal(
      view.messages.filter(m => m.content.startsWith('!done ')).length,
      1,
    );
    assert.equal(view.task.state, 'done');
    const bot = view.task.holder;
    assert(bot && bots.includes(bot));
    if (named) {
      assert.equal(bot, bots[i % workers]);
    }
    assert.equal(lane(bots.indexOf(bot)), lane(i));
    holders.set(bot, (holders.get(bot) ?? 0) + 1);
  }
  return {
    claims,
    uniqueWinners: holders.size,
    mostPerBot: Math.max(...holders.values()),
  };
}

async function sample(
  workers: number,
  modelMs: number,
  named: boolean,
  lanes: number,
) {
  const fixture = makeBatch(workers, named, lanes);
  const {d, bots, posts} = fixture;
  const {run, start, done, counts} = runner(fixture, modelMs);
  await Promise.all(bots.map(run));
  const scanMs = Math.round(performance.now() - start);
  const first = counts();
  assert.equal(first.turns, tasks);
  assert.equal(done.length, tasks);
  assert.deepEqual(d.reads, new Set(posts));
  const results = await verify(fixture);
  await Promise.all(bots.map(run));
  const {writes, turns, gets} = counts();
  assert.equal(writes, first.writes);
  assert.equal(turns, tasks);
  assert.deepEqual(d.reads, new Set(posts));
  return {
    lanes,
    route: named ? 'assigned' : 'open',
    tasks,
    workers,
    requestMs,
    modelMs,
    ...first,
    ...results,
    firstMs: done[0],
    lastMs: done.at(-1),
    scanMs,
    replayGets: gets - first.gets,
    replayWrites: writes - first.writes,
  };
}

const split = process.argv.includes('--split');
function routes(round: number) {
  const sizes = split ? [4, 8] : [1, 2, 4, 8, 16, 40];
  if (round === 2) {
    sizes.reverse();
  }
  return sizes.flatMap(workers => {
    const open = {workers, named: false};
    return workers === 4 || workers === 8
      ? [open, {workers, named: true}]
      : [open];
  });
}

for (let round = 1; round <= 3; round++) {
  for (const modelMs of [20, 900]) {
    for (const {workers, named} of routes(round)) {
      const result = await sample(workers, modelMs, named, split ? 4 : 1);
      console.log(JSON.stringify({round, ...result}));
    }
  }
}
