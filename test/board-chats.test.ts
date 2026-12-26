import { credentialCommands } from '../scripts/board-cli-fixture.js';
import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { MessageFlags } from 'discord.js';
import { DiscordAdapter } from '../src/discord.js';
import { chatDevice, verifyForumChat } from '../scripts/swarm-chat-fixture.js';
import { fixture, alice, bob, config, forum } from './board-navigation-fixture.js';

type Option = { value: string };
type Control = { label?: string; custom_id: string; options?: Option[] };
type Embed = { description: string; footer: { text: string } };

test('owner opt-in, chat from the Inbox, private exchange and separate answers through Discord and the agent socket', async () => {
  const f = fixture();
    const file = join(f.dir, 'agent.key');
    const twinFile = join(f.dir, 'twin.key');
  const phone = (member = alice, channel = '81') =>
    chatDevice({ invoke: (i) => new DiscordAdapter(config, f.store, f.board)['interact'](i), guild: '6', forum, channel, owner: member });
  const mobile = phone();
    const other = phone(bob);
  try {
    const { agent } = await f.run('pair', alice, 'Reviewer', '--credential-file', file);
      const twin = await f.run('pair', bob, 'Reviewer', '--credential-file', twinFile);
    const worker = credentialCommands(f.run, file);
    const task = f.root('One decision', '81');
    await f.board.decisions.link(alice, agent, '81', 'link');
    const proposal = await worker('propose', task.id, 'question', 'Which preview?', 'First', 'Last');
    const fromItem = 'dx:chat:open:' + (await f.board.decisions.inspect(alice, proposal.id)).agentId;
    expect((await mobile()).controls[0].options.map((o: Option) => o.value)).toEqual([agent]);
    expect((await other()).controls[0].options.map((o: Option) => o.value)).toEqual([twin.agent]);
    await expect(worker('chat-read')).rejects.toThrow('unavailable');
    const initial = await mobile({ button: fromItem });
    expect(initial.flags).toBe(MessageFlags.Ephemeral);
    expect(initial.content).toContain(agent);
    expect((await other({ button: fromItem })).content).toContain('unavailable');
    const opened = await mobile({ button: initial.control('Enable chat') });
    const elsewhere = chatDevice({
      invoke: (i) => new DiscordAdapter(config, f.store, f.board)['interact'](i),
      guild: '6',
      forum,
      channel: '900',
      owner: alice,
      parent: null,
    });
    expect((await elsewhere({ agent })).content).toContain('Board forum');
    const fromInbox = await elsewhere({ button: fromItem });
    expect(fromInbox.flags).toBe(MessageFlags.Ephemeral);
    expect(fromInbox.control('Write a message')).toBeTruthy();
    f.access(async () => false);
    expect((await elsewhere({ button: fromInbox.control('Write a message') })).content).toContain('unavailable');
    f.access(async () => true);
    const compose = await mobile({ button: opened.control('Write a message') });
    expect(compose.modal.title).toContain('Reviewer');
    await f.restart();
    const send = { submit: compose.modal.custom_id, body: 'Private design draft', id: 'lost-response' };
    expect((await mobile(send)).embeds[0].description).toBe(send.body);
    expect((await mobile(send)).embeds).toHaveLength(1);
    expect((await mobile({ ...send, body: 'Changed draft' })).content).toContain('different chat message');
    expect((await worker('chat-read')).items).toMatchObject([
      { position: 1, author: 'discord:' + alice, body: send.body, seen: 0 }
    ]);
    expect(await worker('chat-seen', '1')).toEqual({ marked: 1 });
    const answer = await worker('chat-send', 'My private suggestion', '--request-id', 'one');
    expect(answer).toEqual({ position: 2 });
    expect(await worker('chat-send', 'My private suggestion', '--request-id', 'one')).toEqual(answer);
    expect((await f.board.decisions.inspect(alice, proposal.id)).state).toBe('open');
    expect(JSON.stringify(await f.run('history', task.id))).not.toContain('private suggestion');
    expect(JSON.stringify(await f.run('search', 'all', 'suggestion'))).not.toContain('private suggestion');
    for (const table of ['inputs', 'approvals', 'bindings'])
      {expect(f.store.db.query('SELECT COUNT(*) AS n FROM ' + table).get()).toEqual({ n: 0 });}
    expect(
      f.store.db
        .query(
          "SELECT count(*) AS n FROM outbox WHERE instr(payload,'design draft') OR instr(payload,'private suggestion')"
        )
        .get()
    ).toEqual({ n: 0 });
    await expect(f.run('chat-send', 'Spoof', '--profile', agent)).rejects.toThrow('credential-file');
    await expect(f.run('chat-read', '--credential-file', twinFile)).rejects.toThrow('unavailable');
    expect((await other({ button: opened.control('Write a message') })).content).toContain('unavailable');
    expect((await phone(alice, '82')({ submit: compose.modal.custom_id, body: 'Wrong place' })).content).toContain(
      'unavailable'
    );
    await worker('chat-send', 'Another private line');
    await worker('chat-send', 'A final private line');
    const recent = await mobile({ agent });
    expect(recent.embeds.map((e: Embed) => e.description)).toEqual([
      'My private suggestion',
      'Another private line',
      'A final private line'
    ]);
    const older = await mobile({ button: recent.control('Older messages') });
    expect(older.embeds.map((e: Embed) => e.description)).toEqual(['Private design draft']);
    const readPage = await mobile({ button: recent.control('Mark page read') });
    expect(readPage.content).toContain('0 unread');
    const pending = await mobile({ button: readPage.control('Write a message') });
    const closed = await mobile({ button: readPage.control('Turn off agent access') });
    expect(closed.embeds).toHaveLength(1);
    await expect(worker('chat-read')).rejects.toThrow('unavailable');
    await mobile({ button: closed.control('Restore agent access') });
    expect((await mobile({ submit: pending.modal.custom_id, body: 'stale submission' })).content).toContain(
      'unavailable'
    );
    expect((await worker('chat-read', '3')).items[0].body).toBe('A final private line');
  } finally {
    await f.close();
  }
});

test('Activity shows private unread chats and its captured read-all preserves a concurrent arrival and other owners', async () => {
  const f = fixture();
  try {
    const mobile = (id: string) =>
      chatDevice({ invoke: (i) => new DiscordAdapter(config, f.store, f.board)['interact'](i), guild: '6', forum, channel: forum, owner: id });
    const chat = async (owner: string, filename: string) => {
      const key = join(f.dir, filename);
        const { agent } = await f.run('pair', owner, 'same-name', '--credential-file', key);
      const panel = await mobile(owner)({ agent });
      await mobile(owner)({ button: panel.control('Enable chat') });
      return credentialCommands(f.run, key);
    };
    const a = await chat(alice, 'a');
      const b = await chat(bob, 'b');
    await a('chat-send', 'First private');
    await b('chat-send', 'Other owner');
    const activity = (token?: string) => f.mobile('', 'unread', { token, member: alice, channel: forum, command: 'activity' });
    const before = await activity();
    const buttons = before.components.flatMap((r: { toJSON(): { components: Control[] } }) => r.toJSON().components);
    expect(before.content).toContain('1 unread');
    const link = buttons.find((btn: Control) => btn.label === 'Agent chats · 1 unread')!.custom_id;
    const list = await mobile(alice)({ button: link });
    expect(list.flags).toBe(MessageFlags.Ephemeral);
    expect(list.controls[0].options).toHaveLength(1);
    await a('chat-send', 'Concurrent arrival');
    await f.restart();
    const after = await activity(buttons.find((btn: Control) => btn.label === 'Mark all read')!.custom_id);
    expect(after.content).toContain('1 unread');
    expect((await a('chat-read')).items.map((m: { seen: number }) => m.seen)).toEqual([1, 0]);
    expect((await b('chat-read')).items[0].seen).toBe(0);
    expect(JSON.stringify(after)).not.toContain('Other owner');
  } finally {
    await f.close();
  }
});

test('held chat reads wake on a reply, removal or credential rotation, and recheck grants during a concurrent write', async () => {
  const f = fixture();
    const file = join(f.dir, 'key');
    const repl = join(f.dir, 'new');
  try {
    const { agent } = await f.run('pair', alice, 'Reader', '--credential-file', file);
      const worker = credentialCommands(f.run, file);
    await f.board.chats.toggle(alice, agent, { expected: 0, enabled: true, request: 'enable' });
    const begin = async () => {
      const checked = Promise.withResolvers<void>();
      f.access(async () => {
        checked.resolve();
        return true;
      });
      const outcome = worker('chat-wait', '0', '--wait-seconds', '5').then(
        (p) => p.items,
        (e: Error) => e.message
      );
      await checked.promise;
      return { outcome };
    };
    const first = await begin();
    await worker('chat-send', 'Own reply is in history');
    await f.board.chats.send({ member: alice }, agent, { generation: 1, request: 'owner', body: 'Incoming only' });
    expect(await first.outcome).toMatchObject([{ position: 2, body: 'Incoming only' }]);
    const ready = Promise.withResolvers<void>();
    f.access(async () => {
      ready.resolve();
      return true;
    });
    const denied = worker('chat-wait', '2', '--wait-seconds', '5').catch((e: Error) => e.message);
    await ready.promise;
    await f.board.chats.toggle(alice, agent, { expected: 1, enabled: false, request: 'revoke' });
    expect(await denied).toContain('unavailable');
    await f.board.chats.toggle(alice, agent, { expected: 2, enabled: true, request: 'enable-again' });
    const saved = await f.run('prepare-rotation', agent, '--credential-file', repl);
    const gate = Promise.withResolvers<void>();
    f.access(async () => {
      gate.resolve();
      return true;
    });
    const waiting = worker('chat-wait', '2', '--wait-seconds', '5').catch((e: Error) => e.message);
    await gate.promise;
    f.board.decisions.rotation(alice, saved.request, true);
    expect(await waiting).toMatch(/unavailable|credential/i);
    const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
    f.access(async () => {
      entered.resolve();
      await release.promise;
      return true;
    });
    const sending = f.run('chat-send', 'Race', '--credential-file', repl).catch((e: Error) => e.message);
    await entered.promise;
    f.access(async () => true);
    await f.board.chats.toggle(alice, agent, { expected: 3, enabled: false, request: 'disable-while-awaiting' });
    await f.board.chats.toggle(alice, agent, { expected: 4, enabled: true, request: 're-enable-while-awaiting' });
    release.resolve();
    expect(await sending).toContain('unavailable');
    f.access(async () => false);
    await expect(f.run('chat-read', '--credential-file', repl)).rejects.toThrow('unavailable');
    expect(f.store.db.query("SELECT COUNT(*) AS n FROM board_chat_messages WHERE body='Race'").get()).toEqual({ n: 0 });
  } finally {
    await f.close();
  }
});

test('saved drafts are private to the owner and agent, with conflict recovery and persistent history navigation', async () => {
  const f = fixture();
    const file = join(f.dir, 'key');
  try {
    const { agent } = await f.run('pair', alice, 'Companion', '--credential-file', file);
    const { agent: twin } = await f.run('pair', alice, 'Companion', '--credential-file', join(f.dir, 'twin'));
    const phone = chatDevice({
      invoke: (i) => new DiscordAdapter(config, f.store, f.board)['interact'](i),
      guild: '6',
      forum,
      channel: '81',
      owner: alice,
    });
    const worker = credentialCommands(f.run, file);
    const opened = await phone({ agent });
    const enabled = await phone({ button: opened.control('Enable chat') });
    const original = await phone({ button: enabled.control('Save a draft') });
    const save = (id: string, body: string) => phone({ submit: id, body });
    const saved = await save(original.modal.custom_id, 'device one');
    const stale = await save(original.modal.custom_id, 'device two');
    expect(stale.content).toContain('changed on another device');
    expect(stale.embeds[0].description).toBe('device two');
    expect((await worker('chat-read')).items).toHaveLength(0);
    expect((await phone({ agent: twin })).control('Save a draft')).toBeTruthy();
    await f.restart();
    const openedAgain = await phone({ agent });
    const edit = await phone({ button: openedAgain.control('Edit saved draft') });
    expect(edit.modal.components[0].components[0].value).toBe('device one');
    const compose = await phone({ button: saved.control('Write a message') });
    const newer = await save(edit.modal.custom_id, 'next draft');
    const sent = await save(compose.modal.custom_id, 'sent from first device');
    expect(sent.control('Edit saved draft')).toBeTruthy();
    const current = await phone({ button: newer.control('Write a message') });
    expect(current.modal.components[0].components[0].value).toBe('next draft');
    const cleared = await save(current.modal.custom_id, 'next draft');
    expect(cleared.control('Save a draft')).toBeTruthy();
    for (const n of [3, 4, 5]) await worker('chat-send', 'message ' + n);
    const newest = await phone({ agent });
    expect(newest.embeds.map((e: Embed) => e.description)).toEqual(['message 3', 'message 4', 'message 5']);
    const older = await phone({ button: newest.control('Older messages') });
    await f.restart();
    const restored = await phone({ agent });
    expect(restored.embeds).toEqual(older.embeds);
    expect(restored.embeds.map((e: Embed) => e.description)).toEqual(['sent from first device', 'next draft']);
    await phone({ button: restored.control('Latest messages') });
    expect((await phone({ agent })).embeds).toEqual(newest.embeds);
    f.access(async () => false);
    const denied = await phone({ button: newer.control('Edit saved draft') });
    expect(denied.content).toContain('unavailable');
    expect(denied.modal).toBeUndefined();
  } finally {
    await f.close();
  }
});

test('a chat-targeted Inbox answer and closure commit together, survive replay and never resolve as a task grant', async () => {
  const f = fixture();
    const file = join(f.dir, 'agent');
  try {
    const { agent } = await f.run('pair', alice, 'Helper', '--credential-file', file);
    const worker = credentialCommands(f.run, file);
    await expect(worker('propose', 'chat', 'q', 'Private?')).rejects.toThrow('unavailable');
    await f.board.chats.toggle(alice, agent, { expected: 0, enabled: true, request: 'enable' });
    const anchor = await worker('chat-send', 'private evidence');
    f.store.db.exec('ALTER TABLE board_chat_messages DROP COLUMN replyTo');
    await f.restart();
    expect((await worker('chat-read')).items[0]).toMatchObject({
      position: anchor.position,
      body: 'private evidence',
      replyTo: null
    });
    await expect(worker('propose', 'chat', 'q', 'Private?', '--reply-to', '99')).rejects.toThrow('unavailable');
    const item = await worker(
      'propose',
      'chat',
      'q',
      'Private?',
      'Keep private',
      'Later',
      '--reply-to',
      String(anchor.position),
      '--evidence',
      '1'
    );
    expect(item).toMatchObject({
      destination: 'chat',
      anchor: '1',
      sources: [{ seq: 1, message: '1', text: 'private evidence' }]
    });
    await expect(f.board.decisions.inspect(bob, item.id)).rejects.toThrow('unavailable');
    f.store.db.exec(
      "CREATE TEMP TRIGGER stop_close BEFORE UPDATE OF state ON board_decisions BEGIN SELECT RAISE(ABORT,'fixture interruption'); END"
    );
    const answer = () => f.board.decisions.answer(alice, item.id, { version: item.version, selection: [0], note: 'note' }, 'same-modal');
    await expect(answer()).rejects.toThrow('fixture interruption');
    expect((await worker('chat-read')).items).toHaveLength(1);
    expect((await worker('decision', 'chat', 'q')).state).toBe('open');
    expect(f.store.db.query("SELECT 1 FROM board_decision_receipts WHERE request='same-modal'").get()).toBeNull();
    f.store.db.exec('DROP TRIGGER stop_close');
    const [first, retry] = await Promise.all([answer(), answer()]);
    expect(first).toEqual({ destination: 'chat', entry: 2, text: 'Keep private\nnote' });
    expect(retry).toEqual(first);
    await f.restart();
    expect(await answer()).toEqual(first);
    await expect(
      f.board.decisions.answer(alice, item.id, { version: item.version, selection: [1], note: 'different' }, 'same-modal')
    ).rejects.toThrow();
    expect((await worker('chat-read', '1')).items).toMatchObject([
      { author: 'discord:' + alice, body: first.text, replyTo: 1, position: 2 }
    ]);
    expect((await worker('decision', 'chat', 'q')).state).toBe('answered');
    expect(
      f.store.db
        .query(
          'SELECT d.id FROM board_decisions d JOIN board_agent_grants g ON g.grantId=d.grantId JOIN board_tasks t ON t.id=g.task WHERE d.id=?'
        )
        .get(item.id)
    ).toBeNull();
    expect(
      f.store.db
        .query("SELECT key FROM outbox WHERE instr(payload,'Keep private') OR instr(payload,'private evidence')")
        .get()
    ).toBeNull();
    await expect(f.board.decisions.retryDelivery(alice, item.id)).rejects.toThrow('unavailable');
    f.access(async (_member, _channel, mode) => mode === 'read');
    expect((await worker('decision', 'chat', 'q')).state).toBe('answered');
    await expect(worker('propose', 'chat', 'next', 'another?')).rejects.toThrow('unavailable');
    f.access(async () => true);
    await f.board.chats.toggle(alice, agent, { expected: 1, enabled: false, request: 'off' });
    await f.board.chats.toggle(alice, agent, { expected: 2, enabled: true, request: 'on' });
    await expect(answer()).rejects.toThrow('unavailable');
    await expect(worker('decision', 'chat', 'q')).rejects.toThrow('unavailable');
    expect((await worker('propose', 'chat', 'q', 'new question')).id).not.toBe(item.id);
  } finally {
    await f.close();
  }
});

test('the mobile pilot submits a private Inbox decision through the displayed controls', async () => {
  const f = fixture();
  try {
    const task = f.root('Unrelated public history', '81');
    const { agent } = await f.run('pair', alice, 'Pilot', '--credential-file', join(f.dir, 'replacement-agent.key'));
    const rest = {
      get: async () => [{ id: '81', content: 'Public task history' }]
    } as unknown as import('discord.js').REST;
    const proof = await verifyForumChat({ board: f.board, store: f.store, dir: f.dir, rest, guild: '6', forum, channel: '81', owner: alice, task: task.id, agent });
    expect(proof).toMatchObject({
      agent,
      owner: alice,
      humanPosition: 1,
      agentPosition: 2,
      answerPosition: 3,
      replyTo: 2
    });
    expect(await proof.checkDiscord()).toBe(1);
  } finally {
    await f.close();
  }
});

test('large multi-choice answers stay readable on Discord and keep adjacent history positions', async () => {
  const f = fixture();
    const key = join(f.dir, 'large.key');
  try {
    const { agent } = await f.run('pair', alice, '_'.repeat(80), '--credential-file', key);
    const worker = credentialCommands(f.run, key);
    const phone = chatDevice({
      invoke: (i) => new DiscordAdapter(config, f.store, f.board)['interact'](i),
      guild: '6',
      forum,
      channel: '81',
      owner: alice,
    });
    await f.board.chats.toggle(alice, agent, { expected: 0, enabled: true, request: 'enable' });
    for (let i = 0; i < 5; i++) await worker('chat-send', '*'.repeat(1800));
    const labels = Array.from({ length: 20 }, (_, i) => String(i).padStart(2, '0') + 'x'.repeat(98));
    const question = await worker(
      'propose',
      'chat',
      'large',
      '*'.repeat(360),
      ...labels,
      '--multiple',
      '--reply-to',
      '1',
      '--evidence',
      '1',
      '--evidence',
      '2',
      '--evidence',
      '3',
      '--evidence',
      '4',
      '--evidence',
      '5'
    );
    const answer = await f.board.decisions.answer(
      alice,
      question.id,
      { version: question.version, selection: labels.map((_, i) => i), note: 'y'.repeat(1200) },
      'large'
    );
    const history = await phone({ agent });
    expect(history.embeds.map((e: Embed) => e.description.length)).toEqual([1800, answer.text.length]);
    const older = await phone({ button: history.control('Older messages') });
    expect(older.embeds.map((e: Embed) => e.footer.text.split(' · ')[0])).toEqual([
      'Message 2',
      'Message 3',
      'Message 4'
    ]);
    const list = await phone({ command: 'inbox', view: 'archived' });
    const picker = list.controls.find((c: Control) =>
      c.options?.some((option: Option) => option.value === String(question.id))
    );
    const card = await phone({ select: picker.custom_id, values: [String(question.id)] });
    expect(card.content.length).toBeLessThanOrEqual(2000);
    expect(card.content).toContain('Saved in your private chat at message 6');
    const rendered = [card.content, ...card.embeds.map((e: Embed) => e.description)].join('\n');
    for (let n = 1; n <= 5; n++) expect(rendered).toContain('Chat evidence · Message ' + n);
  } finally {
    await f.close();
  }
});
