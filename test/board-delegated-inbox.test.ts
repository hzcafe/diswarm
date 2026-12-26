import { credentialCommands } from '../scripts/board-cli-fixture.js';
import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { fixture, alice, bob, config } from './board-navigation-fixture.js';
import { verifyDelegatedInbox } from '../scripts/swarm-delegated-inbox-fixture.js';

test('the owner delegates one post through Discord and a worker reads its patch, manages its state and loses access on withdrawal', async () => {
  const f = fixture();
    const task = f.root('Original task', '80');
    const other = f.root('Other task', '81');
  try {
    const key = join(f.dir, 'proposer');
      const { agent } = await f.run('pair', alice, 'author', '--credential-file', key);
    await f.board.decisions.link(alice, agent, '80', 'link-author');
    await f.board.decisions.link(alice, agent, '81', 'link-other');
    const { id } = await f.run('propose', other.id, 'another', 'Unrelated private question', '--credential-file', key);
    const bytes = Buffer.from('Downloaded candidate\n');
      const hash = Bun.SHA256.hash(bytes, 'hex');
    const art = { name: 'candidate.patch', hash, kind: 'file' as const, size: bytes.length };
    const { seq } = f.board.post({
      actor: 'discord:' + alice,
      request: 'candidate',
      input: {},
      id: task.id,
      entry: { text: 'Candidate patch', files: [art] },
      files: [{ ...art, data: bytes }]
    });
    const receipt = await verifyDelegatedInbox({
      board: f.board,
      dir: f.dir,
      guild: config.guildId,
      post: '80',
      owner: alice,
      task: task.id,
      source: seq,
      hash,
      expected: bytes,
      proposerKey: key,
      hiddenItem: id,
    });
    expect(receipt.withdrawn).toBe(true);
    await f.restart();
    const helper = join(f.dir, 'inbox-helper.key');
    await expect(f.run('inbox', 'get', String(receipt.item), '--credential-file', helper)).rejects.toThrow();
    await expect(
      f.run(
        'inbox',
        'file',
        String(receipt.item),
        task.id,
        String(seq),
        hash,
        '--output',
        join(f.dir, 'denied'),
        '--credential-file',
        helper
      )
    ).rejects.toThrow();
    expect(await Bun.file(join(f.dir, 'denied')).exists()).toBe(false);
    const foreign = join(f.dir, 'bob');
      const third = await f.run('pair', bob, 'same-name', '--credential-file', foreign);
    const g = await f.board.decisions.link(bob, third.agent, '80', 'bob-link');
    await f.board.decisions.confirmDelegation(bob, '80', f.board.decisions.delegateControl(bob, '80', g.grantId).token);
    expect((await f.run('inbox', 'list', 'all', '--credential-file', foreign)).count).toBe(0);
  } finally {
    await f.close();
  }
});

test('delegation checks quote grants, changed sources, human drafts, grant and credential races, and both neighbors of a move', async () => {
  const f = fixture();
    const root = f.root('Origin', '80');
    const secret = f.root('Restricted evidence', '81');
  try {
    const make = async (name: string) => {
      const key = join(f.dir, name);
        const { agent } = await f.run('pair', alice, name, '--credential-file', key);
      return { agent, run: credentialCommands(f.run, key) };
    };
    const author = await make('author');
      const helper = await make('helper');
    await f.board.decisions.link(alice, author.agent, '80', 'author-root');
    await f.board.decisions.link(alice, author.agent, '81', 'author-secret');
    const { grantId } = await f.board.decisions.link(alice, helper.agent, '80', 'helper-root');
    const delegate = () =>
      f.board.decisions.confirmDelegation(alice, '80', f.board.decisions.delegateControl(alice, '80', grantId).token);
    await delegate();
    const seq = f.post(secret.id, { text: 'Restricted quote' });
    const sourceFile = join(f.dir, 'sources.json');
    await Bun.write(sourceFile, JSON.stringify({ blocks: [{ type: 'quote', source: { task: secret.id, seq } }] }));
    const normal = await author.run('propose', root.id, 'normal', 'Visible question');
    const privateItem = await author.run('propose', root.id, 'secret', 'Private question', '--file', sourceFile);
    await f.board.decisions.preserveDraft(alice, normal.id, 'Human-only draft');
    const list = () => helper.run('inbox', 'list');
    const get = () => helper.run('inbox', 'get', String(privateItem.id));
    const initial = await list();
    expect(initial.count).toBe(1);
    expect((await helper.run('inbox', 'get', String(normal.id))).draft).toBeUndefined();
    const move = [
      'inbox',
      'move',
      String(privateItem.id),
      'before',
      String(normal.id),
      String(initial.orderVersion),
      '--request-id',
      'move1'
    ];
    await expect(helper.run(...move)).rejects.toThrow();
    await expect(
      helper.run('inbox', 'move', String(normal.id), 'after', String(privateItem.id), String(initial.orderVersion))
    ).rejects.toThrow();
    expect((await helper.run('inbox', 'search', 'Restricted quote')).count).toBe(0);
    const close = ['inbox', 'dismiss', String(normal.id), String(normal.version), '--request-id', 'dismiss-normal'];
    const dismissed = await helper.run(...close);
    await helper.run(
      'inbox',
      'restore',
      String(normal.id),
      String(dismissed.version),
      '--request-id',
      'restore-normal'
    );
    expect((await helper.run(...close)).version).toBe(dismissed.version);
    expect((await helper.run(...close)).state).toBe('dismissed');
    expect((await f.board.decisions.inspect(alice, normal.id)).draft).toBe('Human-only draft');
    const sourceGrant = await f.board.decisions.link(alice, helper.agent, '81', 'helper-evidence');
    expect((await get()).sources[0].text).toContain('Restricted quote');
    const moved = await helper.run(...move);
    expect((await helper.run(...move)).orderVersion).toBe(moved.orderVersion);
    expect((await list()).items.map((x: { id: unknown }) => x.id)).toEqual([privateItem.id, normal.id]);
    const latest = await helper.run('inbox', 'list', 'all', '0', 'latest', 'asc');
    expect(latest.items.map((x: { id: unknown }) => x.id)).toEqual([normal.id, privateItem.id]);
    for (const sort of ['manual', 'agent', 'channel']) {
      const page = await helper.run('inbox', 'list', 'all', '0', sort, 'desc');
      expect(page.items.map((x: { id: unknown }) => x.id)).toEqual([normal.id, privateItem.id]);
    }
    await expect(helper.run('inbox', 'list', 'all', '0', 'invalid')).rejects.toThrow();
    await f.restart();
    expect((await helper.run('inbox', 'search', 'Restricted quote')).count).toBe(1);
    const arrived = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
    f.access(async (_member, channel) => {
      if (channel === '81' && _member === alice) {
        arrived.resolve();
        await release.promise;
      }
      return true;
    });
    const late = get().then(
      () => false,
      () => true
    );
    await arrived.promise;
    f.board.decisions.revoke(alice, sourceGrant.grantId);
    f.access(async () => true);
    await f.board.decisions.link(alice, helper.agent, '81', 'new-source');
    release.resolve();
    expect(await late).toBe(true);
    // The question's sources change during the permission lookup. The search in flight finds nothing under the
    // old title, and the item with its new quote is closed to the helper.
    const restricted = f.root('Third post', '82');
    await f.board.decisions.link(alice, author.agent, '82', 'last-source');
    const privateSeq = f.post(restricted.id, { text: 'new limited quote' });
    const later = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
    f.access(async (_member, channel) => {
      if (channel === '81') {
        later.resolve();
        await finish.promise;
      }
      return true;
    });
    const inflight = helper.run('inbox', 'search', 'Private question');
    await later.promise;
    f.access(async () => true);
    await Bun.write(
      sourceFile,
      JSON.stringify({ blocks: [{ type: 'quote', source: { task: restricted.id, seq: privateSeq } }] })
    );
    await author.run(
      'propose',
      root.id,
      'secret',
      'Updated private question',
      '--version',
      String(privateItem.version),
      '--file',
      sourceFile
    );
    finish.resolve();
    expect((await inflight).count).toBe(0);
    await expect(get()).rejects.toThrow();
    await delegate();
    await expect(helper.run(...move)).rejects.toThrow();
  } finally {
    await f.close();
  }
});
