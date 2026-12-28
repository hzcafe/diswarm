import { credentialCommands } from '../scripts/board-cli-fixture.js';
import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { profilePhone } from '../scripts/swarm-profile-fixture.js';
import { alice, bob, config, fixture } from './board-navigation-fixture.js';
import { openBoardConnection } from '../src/board-connect.js';

type ThreadItem = { id: string; replyTo?: string };

test('Discord and the worker CLI keep the exact parent, canonical root, participants and cursor after restart', async () => {
  const f = fixture(undefined, { boardSpaces: true, boardOperatorUserIds: [alice], allowedUserIds: [alice, bob] });
  const phone = profilePhone({ board: () => f.board, config, channel: '81', member: alice });
    const owner = { member: alice };
  const name = 'project';
    const path = 'work';
    const key = join(f.dir, 'worker.key');
  const run = credentialCommands(f.run, key, 'space');
  try {
    const agent = (await f.run('pair', alice, 'Reviewer', '--credential-file', key)).agent;
    const spaces = f.board.spaces!;
    await spaces.create(owner, name);
    await spaces.channel({ reader: owner, name, path, privateChannel: true, request: 'channel' });
    const grant = await spaces.grant({ reader: owner, name, pattern: path, target: 'agent:' + agent, rights: 'writer', request: 'allow' });
    const root = await spaces.post({ reader: owner, name, path, text: 'Choose the patch', request: 'root' });
    const cliReply = (parent: string, body: string, id: string) =>
      run('reply', name, path, parent, body, '--as', 'reviewer', '--request-id', id);
    const one = await cliReply(root.id, 'I checked it', 'first');
    const page = await phone({ command: 'space', strings: { board: name, path } });
    const threads = await phone({ button: page.control('Threads') });
    expect(threads.embeds[0]!.title).toContain('1 reply · 2 participants');
    const thread = await phone({ select: threads.control('Choose a thread'), values: ['0'] });
    const selected = await phone({ select: thread.control('Open a thread message'), values: ['1'] });
    expect(selected.control('Reply to #' + one.id)).toBeTruthy();
    const replies = await phone({ button: selected.control('Open thread') });
    const form = await phone({ button: replies.control('Reply to #' + one.id) });
    const request = {
      submit: form.modal!.custom_id,
      fields: { body: 'Thanks', name: 'editor' },
      selectedFields: { as: ['custom'] },
      id: 'mobile-reply'
    };
    const ack = await phone(request);
    expect(ack.embeds[0]!.description).toBe('Thanks');
    const second = (await run('thread', name, path, root.id)).items[1];
    expect(second.replyTo).toBe(one.id);
    expect((await run('message', name, path, second.id)).thread).toBe(root.id);
    await phone(request);
    await expect(cliReply(second.id, 'I checked it', 'first')).rejects.toThrow('different input');
    await spaces.channel({ reader: owner, name, path: 'unrelated', privateChannel: true, request: 'other-lane' });
    await expect(spaces.thread({ reader: owner, name, path: 'unrelated', selected: root.id })).rejects.toThrow(/unavailable/);
    await expect(spaces.reply({ reader: owner, name, path: 'unrelated', parent: one.id, text: 'Wrong lane', request: 'wrong' })).rejects.toThrow(
      /unavailable/
    );
    const third = await cliReply(second.id, 'Third', 'third');
    f.store.db.exec(
      "CREATE TRIGGER lose_reply BEFORE UPDATE OF result ON board_space_requests BEGIN SELECT RAISE(ABORT,'lost reply receipt'); END"
    );
    await expect(cliReply(third.id, 'Fourth', 'fourth')).rejects.toThrow('lost reply receipt');
    f.store.db.exec('DROP TRIGGER lose_reply');
    await spaces.post({ reader: owner, name, path, text: 'Other thread', request: 'separate' });
    await f.restart();
    const fourth = await cliReply(third.id, 'Fourth', 'fourth');
    const first = await run('thread', name, path, second.id);
    expect([first.root.id, first.parent, first.next, first.replies, first.participants]).toEqual([
      root.id,
      one.id,
      third.id,
      4,
      2
    ]);
    const next = await run('thread', name, path, root.id, '--cursor', first.next);
    expect(next.items.map((m: ThreadItem) => [m.id, m.replyTo])).toEqual([[fourth.id, third.id]]);
    const latest = await run('thread',name,path,root.id,'--cursor','latest');
    expect(latest.items.map((m:ThreadItem)=>m.id)).toEqual([second.id,third.id,fourth.id]);
    const reopened = await phone({button:selected.control('Open thread')});
    const lastPage = await phone({button:reopened.control('Latest replies')});
    expect(lastPage.embeds.at(-1)?.description).toBe('Fourth');
    expect(lastPage.control('First replies')).toBeTruthy();
    const newer = await run('post', name, path, 'New topic', '--request-id', 'other');
    await expect(run('thread', name, path, root.id, '--cursor', newer.id)).rejects.toThrow();
    const sdk = await openBoardConnection(f.dir, name, path, key);
    try {
      const response = await fetch(sdk.url + '/messages/' + one.id + '/delete', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + sdk.token, 'content-type': 'application/json' },
        body: '{}'
      });
      expect(response.ok).toBe(true);
    } finally {
      await sdk.close();
    }
    const removed = await run('thread', name, path, one.id);
    expect(removed.removed).toBe(true);
    expect(removed.items.find((m: ThreadItem) => m.id === one.id)).toMatchObject({
      deleted: true,
      text: '(message removed)'
    });
    expect(removed.replies).toBe(3);
    await expect(cliReply(one.id, 'late', 'late')).rejects.toThrow(/unavailable/);
    const otherRoot = await run('post', name, path, 'Another topic', '--request-id', 'topic');
    await run('post', name, path, 'Newest topic', '--request-id', 'latest');
    const recent = await run('threads', name, path);
    expect(recent.items).toHaveLength(3);
    const earlier = await run('threads', name, path, '--cursor', recent.next);
    const ids = [...recent.items, ...earlier.items].map((r: ThreadItem) => r.id);
    expect(new Set(ids).size).toBe(5);
    expect(ids).toContain(otherRoot.id);
    const observerKey = join(f.dir, 'observer.key');
    const observer = (await f.run('pair', alice, 'Observer', '--credential-file', observerKey)).agent;
    const designation = await f.board.agentAccess.preview(alice, observer, 'make-reader');
    await f.board.agentAccess.confirm(alice, designation.panel, 'reader');
    const readOnly = (...args: string[]) => f.run('space', ...args, '--credential-file', observerKey);
    expect((await readOnly('thread', name, path, root.id)).root.id).toBe(root.id);
    await expect(readOnly('reply', name, path, root.id, 'forbidden')).rejects.toThrow(/unavailable/i);
    const archived = await f.board.spaces!.changeArchive({ reader: owner, name, path, expected: 0, archived: true, request: 'archive' });
    expect((await run('thread', name, path, second.id)).participants).toBe(2);
    await expect(cliReply(second.id, 'Closed lane', 'closed')).rejects.toThrow(/archived/i);
    await f.board.spaces!.changeArchive({ reader: owner, name, path, expected: archived.revision, archived: false, request: 'reopen' });
    await f.board.spaces!.revoke({ reader: owner, name, id: grant.id, request: 'withdraw' });
    await expect(run('threads', name, path)).rejects.toThrow(/unavailable/);
    await expect(cliReply(third.id, 'Fourth', 'fourth')).rejects.toThrow(/unavailable/);
    f.access(async (_, ch) => ch !== '81');
    expect((await phone(request)).content).toMatch(/unavailable/i);
  } finally {
    await f.close();
  }
});
