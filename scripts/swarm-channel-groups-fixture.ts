import assert from 'node:assert/strict';
import { join } from 'node:path';
import type { REST } from 'discord.js';
import { boardCli, type BoardService } from '../src/board-service.js';
import type { Config } from '../src/config.js';
import type { Store } from '../src/store.js';
import { interactSpaces } from '../src/discord-spaces.js';
import { chatDevice, verifyPrivateForumBodies } from './swarm-chat-fixture.js';

export async function verifyForumChannelGroups({ board, store, config, rest, post, member, agent, name, task }: {
  board: BoardService;
  store: Store;
  config: Config;
  rest: REST;
  post: string;
  member: string;
  agent: string;
  name: string;
  task: string;
}) {
  const phone = () =>
    chatDevice({ invoke: (i) => interactSpaces(i, board, config), guild: config.guildId, forum: config.boardForumId!, channel: post, owner: member });
  const first = phone();
    const second = phone();
  const creatorKey = join(config.stateDir, 'navigation-creator.key');
  const creator = JSON.parse(
    await boardCli(config.stateDir, ['pair', member, 'navigation-fixture-creator', '--credential-file', creatorKey])
  );
  assert.notEqual(creator.agent, agent);
  const worker = (...args: string[]) =>
    boardCli(config.stateDir, ['space', ...args, '--credential-file', creatorKey]).then(JSON.parse);
  const reviewWorkerInfo = () =>
    boardCli(config.stateDir, [
      'space',
      'info',
      name,
      '--credential-file',
      join(config.stateDir, 'replacement-agent.key')
    ]);
  await assert.rejects(reviewWorkerInfo(), /unavailable/);
  const spaces = board.spaces!;
    const viewer = { member };
  const grant = await spaces.grant({ reader: viewer, name, pattern: '*', target: 'agent:' + creator.agent, rights: 'manager', request: 'group-fixture-manager' });
  const path = 'zz/private-' + task.slice(0, 8);
    const title = 'Patch review ' + task.slice(0, 8);
  // Give the scripted owner a withdrawable grant. The private subtree belongs to the worker that creates it.
  await worker('channel', name, path, 'private', '--request-id', 'group-private');
  const reader = await worker('grant', name, path, 'discord:' + member, 'reader', '--request-id', 'group-reader');
  for (let i = 0; i < 13; i++)
    {await spaces.channel({ reader: viewer, name, path: 'navigation/ch-' + String(i).padStart(2, '0'), privateChannel: false, request: 'group-seed-' + i });}
  const flat = await first({ command: 'space', strings: { board: name } });
  const more = await first({ button: flat.control('More channels') });
  type Reply = Awaited<ReturnType<typeof first>>;
  const pick = (reply: Reply, label: string, text: string) => {
    const menu = reply.controls.find((c: { placeholder?: string }) => c.placeholder === label);
    const choice = menu?.options!.find((o: { label: string }) => o.label === text);
    assert(choice, 'Missing ' + text + ' in ' + label + ' on ' + reply.content);
    return { select: menu!.custom_id, values: [choice.value] };
  };
  const later = await first(pick(more, 'Choose a channel', path));
  const layout = await first({ button: flat.control('My channels') });
  const form = await first({ button: layout.control('New group') });
  const created = await first({ submit: form.modal!.custom_id, fields: { name: title } });
  const organizer = await first({ button: later.control('Organize channel') });
  const move = pick(organizer, 'Move to group', title);
  await first(move);
  const stale = await first(pick(created, 'Open a group or channel', '▾ ' + title + ' (0)'));
  const oldOpen = pick(stale, 'Open a channel', path);
  const collapsed = await first({ button: stale.control('Collapse') });
  assert(collapsed.content.includes('1 channel · Collapsed') && !collapsed.content.includes(path));
  const another = await second({ command: 'space', strings: { board: name } });
  const reopened = await second({ button: another.control('My channels') });
  const group = await second(pick(reopened, 'Open a group or channel', '▸ ' + title + ' (1)'));
  const expanded = await second({ button: group.control('Expand') });
  assert((await second(pick(expanded, 'Open a channel', path))).content.includes(path));
  const staleEdit = await first({ button: stale.control('Collapse') });
  assert(staleEdit.content.includes('layout changed'));
  const recovered = await first({ button: staleEdit.control('My channels') });
  assert(recovered.content.includes(title));
  await worker('revoke', name, reader.id, '--request-id', 'remove-group-reader');
  const after = await first({ button: expanded.control('My channels') });
  const hidden = await first(pick(after, 'Open a group or channel', '▾ ' + title + ' (0)'));
  assert(!JSON.stringify([after.content, after.controls, hidden.content, hidden.controls]).includes(path));
  assert((await first(oldOpen)).content.includes('unavailable'));
  assert((await first({ button: later.control('Organize channel') })).content.includes('unavailable'));
  await spaces.revoke({ reader: viewer, name, id: grant.id, request: 'remove-group-fixture-manager' });
  await assert.rejects(reviewWorkerInfo(), /unavailable/);
  const next = await first({ button: after.control('Next') });
  const otherBoard = await second({ command: 'space', strings: { board: name } });
  const samePage = await second({ button: otherBoard.control('My channels') });
  assert.equal(samePage.content, next.content);
  assert(next.content.includes('Page 2/') && !next.content.includes(path));
  for (const marker of [path, title]) {
    assert(!JSON.stringify(board.tasks.events(0, task)).includes(marker));
    assert.equal(
      store.db.query<{ n: number }, [string]>('SELECT count(*) AS n FROM outbox WHERE instr(payload,?)').get(marker)!.n,
      0
    );
  }
  const checkedPosts = await verifyPrivateForumBodies(rest, post, [path, title]);
  const final = await spaces.channelLayout(member, name);
  const saved = final.groups.find((g) => g.name === title)!;
  return {
    task,
    post,
    board: name,
    group: saved.id,
    title,
    path,
    version: final.version,
    checkedPosts,
    nativePage: 2,
    homePage: final.homePage,
    originalReviewerDenied: true,
    secondDeviceCollapsed: true,
    visibleBefore: 1,
    visibleAfter: saved.channels.length,
    staleAccessDenied: true
  };
}
