import assert from 'node:assert/strict';
import {ForumAgent} from '../src/forum-agent.js';
import {forumCommand} from '../src/forum-cli.js';
import {serviceScan} from '../src/forum-service.js';
import {
  alice,
  bob,
  discord,
  forum,
  guild,
  other,
  owner,
} from '../test/fixtures/forum.js';

const d = discord();
const tag = '700000000000000001';
d.tags.push({id: tag, name: 'Tasks'});
const after = d.create('Anchor', 'Earlier');
const unrelated = d.create('Another person', '!task <@' + alice + '>', other);
const otherPost = d.posts.get(unrelated);
assert(otherPost);
otherPost.thread.applied_tags = [tag];
const id = d.create('One assignment', '!task <@' + alice + '>\nName a color.');
const post = d.posts.get(id);
assert(post);
post.thread.applied_tags = [tag];
const cli = [
  'serve',
  'work',
  'codex',
  '--text',
  '--direct',
  '--from',
  owner,
  '--after',
  after,
  '--tag',
  tag,
  '--limit',
  '1',
  '--once',
];
const empty = {events: [], unavailable: [], suspended: []};
let turns = 0;
const respond = async () => {
  turns++;
  return 'Aqua.';
};
const standby = await d.open(bob);
const idle = await forumCommand(standby, [...cli, '--pool'], respond);
assert.deepEqual(idle, empty);
assert.equal(turns, 0);
assert.equal(post.messages.length, 1);
const api = d.api(alice);
let attempts = 0;
api.post = async () => {
  attempts++;
  throw Object.assign(new Error('Missing permissions'), {
    status: 403,
    code: 50013,
  });
};
const worker = await ForumAgent.connect(api, forum, d.now);
assert.deepEqual(await forumCommand(worker, ['whoami']), {
  me: alice,
  guild,
  forum,
});
const scan = serviceScan({
  agent: worker,
  id: 'work',
  arg: 'codex',
  respond,
  values: {
    text: true,
    direct: true,
    from: [owner],
    after,
    tag: [tag],
    limit: '1',
  },
});
const first = await scan();
assert.deepEqual(first, {...empty, unavailable: [id]});
await scan();
const third = await scan();
assert.deepEqual(third, {...empty, unavailable: [id], suspended: [id]});
assert.equal(attempts, 3);
assert.equal(turns, 0);
assert.equal(post.messages.length, 1);
d.send(id, owner, '!assign <@' + bob + '>');
const replacement = await forumCommand(standby, cli, respond);
assert.deepEqual(replacement, {
  ...empty,
  events: [{post: id, action: 'limit', count: 1, used: 1}],
});
for (const actor of [alice, bob]) {
  await forumCommand(await d.open(actor), cli, respond);
}
assert.equal(turns, 1);
assert.equal(
  post.messages.filter(m => m.content.startsWith('!done ')).length,
  1,
);
assert.equal(d.reads.has(unrelated), false);
console.log(
  JSON.stringify({
    discord: 'simulated',
    model: 'scripted',
    standby: idle,
    whoami: 'passed',
    writeDenied: attempts,
    first,
    third,
    replacement,
    turns,
    unrelatedReads: 0,
  }),
);
