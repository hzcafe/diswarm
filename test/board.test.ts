import assert from 'node:assert/strict';
import { boardCommands } from '../scripts/board-cli-fixture.js';
import { expect, spyOn, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Store } from '../src/store.js';
import { TaskBoard } from '../src/board.js';
import { boardCli, BoardService } from '../src/board-service.js';
import { BoardInbox } from '../src/board-inbox.js';
import { DiscordAdapter } from '../src/discord.js';
import type { Config } from '../src/config.js';
import type { Bridge } from '../src/bridge.js';
import { ChannelType, Events, GatewayDispatchEvents, MessageType, type Client, type Interaction, type Message, type ThreadChannel } from 'discord.js';

type Fetch = DiscordAdapter['client']['channels']['fetch'];
type JsonEntry = { root: string; type: string; source?: { message?: string } };

function inboxOf(discord: DiscordAdapter): BoardInbox {
  const inbox = discord['boardInbox'];
  if (!inbox) throw new Error('The adapter has no board inbox');
  return inbox;
}

const denied = async (): Promise<void> => { throw new Error('Caller revoked'); };

const token = () => randomBytes(32).toString('base64url');

test('an unavailable board socket leaves session approval routing usable', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'board-unavailable-'));
  writeFileSync(join(dir, 'board'), 'socket directory unavailable');
  const store = new Store(':memory:');
  const config: Partial<Config> = { guildId: 'guild', channelId: 'sessions', boardForumId: 'forum', allowedUserIds: ['alice'], approverUserIds: ['alice'], stateDir: dir };
  const adapter = new DiscordAdapter(config as Config, store);
  const decisions: unknown[][] = [];
  const log = spyOn(console, 'error').mockImplementation(() => {});
  try {
    const bridge = { flush: async () => {}, serial: async (work: () => Promise<void>) => work(), decide: async (...args: unknown[]) => { decisions.push(args); } };
    adapter.connect(bridge as unknown as Bridge);
    expect(log).toHaveBeenCalled();
    store.saveBinding({ threadId: 'session', channelId: 'thread', parentThreadId: null, cwd: dir, label: 'Session', initialTurnId: null, checkpoint: null });
    await adapter['interact']({ guildId: 'guild', channelId: 'thread', user: { id: 'alice' },
      customId: 'dx:request:accept', isChatInputCommand: () => false, isButton: () => true, isModalSubmit: () => false, deferUpdate: async () => {} } as unknown as Interaction);
    expect(decisions).toEqual([[{ token: 'request', action: 'accept', channelId: 'thread', userId: 'alice' }]]);
  } finally { log.mockRestore(); await adapter.close(); store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('native evidence and older failed edits recover by message ID without recording an unadopted conversation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'board-evidence-')); const db = join(dir, 'db.sqlite');
  const partial: Partial<Config> = { guildId: 'guild', boardForumId: 'forum', allowedUserIds: ['alice'], projectRoots: [dir] };
  const config = partial as Config;
  const bytes = Buffer.from('native evidence'); const url = 'https://cdn.discordapp.com/attachments/1/2/evidence.txt';
  const originalFetch = globalThis.fetch;
  let available = true; let downloads = 0;
  const mockFetch = spyOn(globalThis, 'fetch').mockImplementation(((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (input !== url) return originalFetch(input, init);
    downloads++;
    return Promise.resolve(available ? new Response(bytes) : new Response(null, { status: 503 }));
  }) as typeof fetch);
  const current: { msg?: Message<true> } = {};
  const channel = { id: '90', isThread: () => true, parentId: 'forum', messages: {
    fetch: async ({ message, after }: { message?: string; after?: string }) => message ? current.msg
      : new Map(after && current.msg && BigInt(after) < BigInt(current.msg.id) ? [[current.msg.id, current.msg]] : [])
  } };
  const initial = { id: '105', content: 'Initial note', author: { id: 'alice' }, guildId: 'guild', channelId: '90', channel,
    type: MessageType.Default, attachments: new Map(), editedTimestamp: null };
  let msg = initial as unknown as Message<true>;
  current.msg = msg;
  let store = new Store(db);
  let board = new BoardService({ store, forum: 'forum', flush: () => {}, config });
  const inbox = () => new BoardInbox(board, store, config, { channel: async () => channel as unknown as ThreadChannel, downloadSlot: work => work() });
  let input = inbox();
  const oldCommand = { action: 'create' as const, text: 'Old task', channel: '90', needs: [] };
  const task = board.act('discord:alice','97', oldCommand);
  try {
    expect(board.act('discord:alice','97', { ...oldCommand, recordAfter: '97' })).toEqual(task);
    await input.receive(msg);
    expect(board.tasks.source('90','105')).toBeUndefined();
    board.act('discord:alice','adopt', { action: 'link', id: task.id, channel: '90', recordAfter: '100' });
    await input.catchUp();
    expect(board.tasks.source('90','105')?.type).toBe('message.replied');
    msg = { ...initial, content: 'Evidence attached', editedTimestamp: 1234,
      attachments: new Map([['2', { name: 'evidence.txt', url, size: bytes.length }]]) } as unknown as Message<true>;
    current.msg = msg;
    available = false;
    await expect(input.receive(msg)).rejects.toThrow('temporarily unavailable');
    await input.close(); await board.close(); store.close();
    available = true;
    store = new Store(db); board = new BoardService({ store,forum: 'forum',flush: () => {},config }); input = inbox(); board.listen(dir);
    await input.catchUp(); await input.receive(msg);
    const entries = board.tasks.events(0,task.id);
    const edit = entries.at(-1);
    assert(edit);
    expect(edit).toMatchObject({ type: 'message.edited', text: 'Evidence attached', files: [{ name: 'evidence.txt', size: bytes.length }] });
    expect(JSON.stringify(entries)).not.toContain(url);
    const dest = join(dir, 'verified.txt');
    const attachment = edit.files?.[0];
    assert(attachment);
    await boardCli(dir, ['file', task.id, String(edit.seq), attachment.hash, '--output', dest]);
    expect(readFileSync(dest)).toEqual(bytes);
    expect(downloads).toBe(2);
    const tail = boardCli(dir, ['wait', String(edit.seq), task.id]).then(JSON.parse);
    board.act('local:test','unrelated',{ action:'create',text:'Other work',needs:[] });
    await boardCli(dir,['post',task.id,'Reviewed the bytes.']);
    expect((await tail).map((e: JsonEntry) => e.root)).toEqual([task.id]);
  } finally { mockFetch.mockRestore(); await input.close(); await board.close(); store.close(); rmSync(dir,{ recursive:true,force:true }); }
});

test('an adopted Discord conversation survives a restart and hands verified evidence to another worker', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'board-handoff-'));
  const db = join(dir, 'db.sqlite'); const source = join(dir, 'review.md'); const output = join(dir, 'received.md');
  const partial: Partial<Config> = { guildId: 'guild', channelId: 'sessions', boardForumId: 'forum', allowedUserIds: ['alice'], stateDir: dir, projectRoots: [dir] };
  const config = partial as Config;
  const messages = new Map<string, Message>();
  const thread = { id: '90', guildId: 'guild', parentId: 'forum', parent: { type: ChannelType.GuildForum, guildId: 'guild' }, isThread: () => true, name: 'Review approvals',
    messages: { fetch: async ({ after }: { after: string }) => new Map([...messages].filter(([id]) => BigInt(id) > BigInt(after))) } };
  const message = (id: string, content: string, user = 'alice', editedTimestamp?: number) => ({
    id, content, guildId: 'guild', channel: thread, channelId: thread.id, type: MessageType.Reply,
    author: { id: user, bot: false }, attachments: new Map(), reference: { messageId: '98' }, editedTimestamp
  }) as unknown as Message<true>;
  const run = boardCommands(dir);
  let store = new Store(db);
  const open = () => {
    const discord = new DiscordAdapter(config, store);
    discord.client.channels.fetch = (async () => thread) as unknown as Fetch;
    discord.client.rest.get = (async(route:string) => {
      const id=route.split('/').at(-1);
      return {id,channel_id:thread.id,reactions:[]};
    });
    const bridge = { flush: async () => {} };
    discord.connect(bridge as unknown as Bridge);
    return discord;
  };
  let discord = open();
  const create = { isChatInputCommand: () => true, isButton: () => false, commandName: 'diswarm', guildId: 'guild',
    channelId: thread.id, channel: thread, id: '100', user: { id: 'alice' },
    options: { getSubcommandGroup: () => 'task', getSubcommand: () => 'create', getString: () => null },
    deferReply: async () => {}, editReply: async () => {} };
  try {
    messages.set('98', message('98', 'Older discussion'));
    await discord['interact'](create as unknown as Interaction);
    const [task] = await run('list');
    const claim = await run('claim', task.id, '--profile', 'implementer');
    await run('ask', task.id, String(claim.epoch), 'Which path should change?', '--profile', 'implementer');
    expect((await run('show', task.id)).state).toBe('blocked');
    await expect(run('claim', task.id, '--profile', 'reviewer')).rejects.toThrow('blocked');
    await expect(run('unblock', task.id, String(claim.epoch), '--profile', 'reviewer')).rejects.toThrow('creator');
    await discord.close(); store.close();
    messages.set('101', message('101', 'Only the path of the uploaded file.'));
    messages.set('102', message('102', 'Unlisted contributor', 'other'));
    store = new Store(db); discord = open();
    await inboxOf(discord).catchUp();
    const reply = messages.get('101');
    assert(reply);
    await discord['receive'](reply);
    const entries = (await run('history', task.id)).filter((e: JsonEntry) => e.type === 'message.replied');
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ actor: 'discord:alice', text: 'Only the path of the uploaded file.', source: { message: '101', replyTo: '98' } });
    await discord['interact']({ ...create, id: '103', isChatInputCommand: () => false, isButton: () => true,
      customId: `dx:board:unblock:${task.id}:${claim.epoch}`, deferUpdate: async () => {} } as unknown as Interaction);
    const reviewer = await run('claim', task.id, '--profile', 'reviewer');
    expect(reviewer.epoch).toBeGreaterThan(claim.epoch);
    writeFileSync(source, 'Candidate abc123 passes the approval fixture.');
    const post = ['post', task.id, 'Checked the candidate revision.', '--profile', 'reviewer', '--file', source, '--request-id', 'review-result'];
    const evidence = await run(...post);
    rmSync(source);
    await discord.close(); store.close();
    store = new Store(db); discord = open();
    await inboxOf(discord).catchUp();
    expect(await run(...post)).toEqual(evidence);
    const [result] = await run('history', task.id, String(evidence.seq - 1));
    const [file] = result.files;
    await run('file', task.id, String(evidence.seq), file.hash, '--output', output);
    expect(readFileSync(output, 'utf8')).toBe('Candidate abc123 passes the approval fixture.');
    await expect(run('file', task.id, String(evidence.seq), file.hash, '--output', output)).rejects.toThrow('exist');
    const other = await run('create', 'Another task');
    await expect(run('file', other.id, String(evidence.seq), file.hash, '--output', output)).rejects.toThrow('No such file');
    await expect(run('complete', task.id, String(claim.epoch), '--profile', 'implementer')).rejects.toThrow('no longer yours');
    await run('complete', task.id, String(reviewer.epoch), 'Verified revision abc123', '--profile', 'reviewer');
    expect(store.outgoing().map(row => JSON.parse(row.payload)).find(d => d.boardTask?.entry === evidence.seq)?.artifacts).toEqual([file]);
    expect((await run('show', task.id)).state).toBe('completed');
    const edited = message('101', 'Use the uploaded name.', 'alice', 2000);
    await inboxOf(discord).receive(edited);
    await inboxOf(discord).receive(message('101', 'Stale edit', 'alice', 1000));
    discord.client.ws.emit(GatewayDispatchEvents.MessageDelete, { guild_id: 'guild', channel_id: thread.id, id: '101' });
    discord.client.ws.emit(GatewayDispatchEvents.MessageDeleteBulk, { guild_id: 'guild', channel_id: thread.id, ids: ['101','102'] });
    await inboxOf(discord).receive(edited);
    expect((await run('history', task.id)).filter((e: JsonEntry) => e.source?.message === '101').map((e: JsonEntry) => e.type))
      .toEqual(['message.replied', 'message.edited', 'message.deleted']);
  } finally { await discord.close(); store.close(); rmSync(dir, { recursive: true, force: true }); }
});
test('a source worker control checks its caller before both a new claim and a replay', async () => {
  const store = new Store(':memory:'); const board = new BoardService({ store, forum: 'forum', flush: () => {} });
  const owner = 'local:1+owner';
  try {
    const task = board.act(owner, 'new', { action: 'create', text: 'Guarded claim', needs: [] });
    const claim = (check: () => Promise<void>) => board.workerControl({ actor: owner, request: 'take', action: 'claim', id: task.id, epoch: 0, result: undefined, authorize: check });
    await expect(claim(denied)).rejects.toThrow('Caller revoked');
    expect(board.tasks.get(task.id).state).toBe('ready');
    const held = await claim(async () => {});
    await expect(claim(denied)).rejects.toThrow('Caller revoked');
    expect(await claim(async () => {})).toEqual(held);
  } finally {
    await board.close();
    store.close();
  }
});

test('workers claim ready tasks by trusted creator and replay the same lease after restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'board-ready-'));
  const db = join(dir, 'board.sqlite');
  let store = new Store(db); let board = new BoardService({ store, forum: 'forum', flush: () => {} });
  const run = boardCommands(dir);
  const claim = ['claim', '--ready', '--profile', 'reviewer', '--from', 'discord:42', '--request-id', 'take-next'];
  try {
    board.listen(dir);
    const foreign = board.act('discord:77', 'foreign', { action: 'create', text: 'Other contributor', needs: [] });
    const first = board.act('discord:42', 'first', { action: 'create', text: 'Implement', needs: [] });
    const next = board.act('discord:42', 'next', { action: 'create', text: 'Review', needs: [first.id] });
    await expect(run('claim', '--ready', '--profile', 'reviewer')).rejects.toThrow('No ready task');
    await expect(run('claim', '--ready', '--from', '*')).rejects.toThrow('exact task owner');
    const lease = await run(...claim);
    expect(lease.id).toBe(first.id);
    await board.close(); store.close();
    store = new Store(db); board = new BoardService({ store, forum: 'forum', flush: () => {} }); board.listen(dir);
    expect(await run(...claim)).toEqual(lease);
    await expect(run(...claim, '--from', 'discord:77')).rejects.toThrow('another action');
    const waiting = run('claim', '--ready', '--wait', '--from', 'discord:42', '--profile', 'second');
    await run('complete', first.id, String(lease.epoch), 'Candidate ready', '--profile', 'reviewer');
    expect(await waiting).toMatchObject({ id: next.id, state: 'claimed' });
    expect(board.tasks.get(foreign.id).state).toBe('ready');
    const race = await Promise.allSettled(['one', 'two'].map(profile => run('claim', '--ready', '--from', 'discord:77', '--profile', profile)));
    expect(race.map(result => result.status).toSorted()).toEqual(['fulfilled', 'rejected']);
    const own = await run('create', 'Owned work', '--profile', 'reviewer');
    expect((await run('claim', '--ready', '--profile', 'reviewer')).id).toBe(own.id);
  } finally { await board.close(); store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('failure, cancellation and a reopened lease survive replay and only success releases dependent work', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'board-settlement-')); const db = join(dir, 'board.sqlite');
  let store = new Store(db); let board = new BoardService({ store, forum: 'forum', flush: () => {} });
  const run = (profile: string, ...args: string[]) => boardCli(dir, [...args, '--profile', profile]).then(JSON.parse);
  try {
    board.listen(dir);
    const first = await run('owner', 'create', 'Implement');
    const review = await run('owner', 'create', 'Review', first.id);
    const withdrawn = await run('owner', 'create', 'Second review', first.id);
    const canceled = await run('owner', 'cancel', withdrawn.id, 'Scope reduced');
    await expect(run('owner', 'create', 'Invalid dependency', canceled.id)).rejects.toThrow('canceled');
    const lease = await run('worker', 'claim', first.id);
    await expect(run('owner', 'fail', first.id, String(lease.epoch), 'Error')).rejects.toThrow('no longer yours');
    await expect(run('worker', 'fail', first.id, String(lease.epoch), ' ')).rejects.toThrow('reason');
    const end = ['fail', first.id, String(lease.epoch), 'Build failed', '--request-id', 'first-attempt'];
    expect(await run('worker', ...end)).toMatchObject({ state: 'failed', holder: null, until: null, reason: 'Build failed' });
    await expect(run('worker', 'reopen', first.id)).rejects.toThrow('creator');
    expect((await run('owner', 'show', review.id)).state).toBe('waiting');
    await board.close(); store.close();
    store = new Store(db);
    store.db.query('DELETE FROM board_tasks').run();
    board = new BoardService({ store, forum: 'forum', flush: () => {} }); board.listen(dir);
    expect(await run('worker', ...end)).toEqual(await run('owner', 'show', first.id));
    const waiter = run('worker', 'claim', '--ready', '--from', first.owner, '--wait');
    await run('owner', 'reopen', first.id);
    const second = await waiter;
    expect(second).toMatchObject({ id: first.id, state: 'claimed', epoch: lease.epoch + 1 });
    expect(second.reason).toBeUndefined();
    await expect(run('worker', 'complete', first.id, String(lease.epoch))).rejects.toThrow('no longer yours');
    await run('worker', 'complete', first.id, String(second.epoch));
    expect((await run('owner', 'show', review.id)).state).toBe('ready');
    expect(await run('owner', 'show', canceled.id)).toEqual(canceled);
    await expect(run('owner', 'reopen', canceled.id)).rejects.toThrow('failed');
    await expect(run('owner', 'cancel', first.id, 'Too late')).rejects.toThrow('completed');
  } finally { await board.close(); store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('Discord reason forms recheck the forum, creator and lease before updating the public task card', async () => {
  const store = new Store(':memory:');
  const partial: Partial<Config> = { guildId: 'guild', channelId: 'sessions', boardForumId: 'forum', allowedUserIds: ['alice', 'bob'] };
  const discord = new DiscordAdapter(partial as Config, store);
  const board = new BoardService({ store, forum: 'forum', flush: () => {} });
  discord['board'] = board;
  const channel = { id: 'post', isThread: () => true, parentId: 'forum' };
  const task = board.act('discord:alice', 'root', { action: 'create', text: 'Review', channel: channel.id, needs: [] });
  let modal = ''; let error = ''; let seq = 0;
  const click = (customId: string, user: string, form = false, channelId = 'post') => discord['interact']({
    id: String(++seq), customId, guildId: 'guild', channelId, channel, user: { id: user },
    isChatInputCommand: () => false, isButton: () => !form, isModalSubmit: () => form, isFromMessage: () => true,
    showModal: async (m: { toJSON: () => { custom_id: string } }) => { modal = m.toJSON().custom_id; }, fields: { getTextInputValue: () => 'Requested change' },
    deferUpdate: async () => {}, reply: async (m: { content: string }) => { error = m.content; }, followUp: async (m: { content: string }) => { error = m.content; }
  } as unknown as Interaction);
  const buttons = (): Array<{ label: string; id: string }> => {
    const [card] = store.outgoing();
    assert(card);
    return JSON.parse(card.payload).buttons;
  };
  const control = (label: string) => {
    const found = buttons().find(button => button.label === label);
    assert(found);
    return found.id;
  };
  try {
    const initialCancel = control('Cancel');
    await click(initialCancel, 'alice');
    expect(modal).toBe(initialCancel);
    await click(control('Claim'), 'bob');
    await click(initialCancel, 'alice', true);
    expect(error).toContain('out of date');
    await click(control('Fail'), 'bob');
    await click(modal, 'alice', true);
    expect(error).toContain('no longer yours');
    await click(modal, 'bob', true, 'elsewhere');
    expect(error).toContain('another task');
    expect(board.tasks.get(task.id).state).toBe('claimed');
    await click(modal, 'bob', true);
    expect(board.tasks.get(task.id)).toMatchObject({ state: 'failed', reason: 'Requested change' });
    await click(control('Reopen'), 'alice');
    await click(control('Claim'), 'bob');
    await click(control('Cancel'), 'alice');
    await click(modal, 'bob', true);
    expect(error).toContain('creator');
    await click(modal, 'alice', true);
    expect(board.tasks.get(task.id)).toMatchObject({ state: 'canceled', reason: 'Requested change', holder: null, until: null });
    expect(buttons()).toEqual([]);
    expect(() => board.work({ actor: 'discord:bob', request: 'late', action: 'complete', id: task.id, epoch: 2 })).toThrow('no longer yours');
  } finally { await discord.close(); store.close(); }
});

test('leases fence stale work, dependencies become ready atomically, and event replay recovers the same views', () => {
  const dir = mkdtempSync(join(tmpdir(), 'board-'));
  const path = join(dir, 'db.sqlite');
  let store = new Store(path); let now = 1000;
  const open = () => new TaskBoard(store, 'forum', () => { }, { now: () => now });
  try {
    let board = open();
    const first = board.execute('alice', 'a', { action: 'create', text: 'Review', needs: [], channel: 'post' });
    const second = board.execute('alice', 'b', { action: 'create', text: 'Implement', needs: [first.id] });
    expect(second.state).toBe('waiting');
    const credential = token();
    expect(() => board.execute('worker', 'wait', { action: 'claim', id: second.id, token: credential })).toThrow('waiting');
    const claim = { action: 'claim' as const, id: first.id, token: credential };
    const receipt = board.execute('worker', 'claim', claim);
    expect(board.execute('worker', 'claim', claim)).toEqual(receipt);
    expect(() => board.execute('worker', 'claim', { ...claim, id: second.id })).toThrow('another action');
    expect(() => board.execute('other', 'claim', claim)).toThrow('claimed');
    expect(() => board.execute('other', 'complete', { action: 'complete', id: first.id, epoch: receipt.epoch, token: credential })).toThrow('no longer yours');
    expect(() => board.execute('worker', 'complete', { action: 'complete', id: first.id, epoch: receipt.epoch, token: token() })).toThrow('no longer yours');
    assert(typeof receipt.until === 'number');
    now = receipt.until;
    const newReceipt = board.execute('worker', 'claim-again', claim);
    expect(newReceipt.epoch).toBeGreaterThan(receipt.epoch);
    expect(() => board.execute('worker', 'stale', { action: 'complete', id: first.id, epoch: receipt.epoch, token: credential })).toThrow('no longer yours');
    board.execute('worker', 'done', { action: 'complete', id: first.id, epoch: newReceipt.epoch, token: credential, result: 'Reviewed' });
    expect(board.get(second.id).state).toBe('ready');
    board.unlink('post');
    board.execute('alice', 'link', { action: 'link', id: first.id, channel: 'replacement' });
    const before = board.list();
    store.db.exec('DELETE FROM board_tasks');
    store.close(); store = new Store(path); board = open();
    expect(board.list()).toEqual(before);
    expect(board.inThread('replacement')?.result).toBe('Reviewed');
    expect(board.events(0, first.id).map(e => e.type)).toEqual(['message.posted', 'task.created', 'task.ready', 'task.claimed',
      'task.expired', 'task.claimed', 'task.completed', 'thread.unlinked', 'thread.linked']);
    expect(JSON.stringify(board.events(0, first.id))).not.toContain('proof');
    const unrelated = new TaskBoard(store, 'another-forum', () => { });
    expect(() => unrelated.get(first.id)).toThrow('Unknown');
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('Discord and independent CLI workers share one task, one winning claim, and a recoverable public card', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'board-'));
  const store = new Store(join(dir, 'db.sqlite'));
  const config: Partial<Config> = { guildId: 'guild', channelId: 'sessions', boardForumId: 'forum', allowedUserIds: ['alice'], stateDir: dir };
  const discord = new DiscordAdapter(config as Config, store);
  const service = new BoardService({ store, forum: 'forum', flush: () => { } });
  discord['board'] = service;
  service.listen(dir);
  const post = { id: 'post', isThread: () => true, parentId: 'forum', parent: { type: ChannelType.GuildForum, guildId: 'guild' }, name: 'Review GIF delivery' };
  const replies: string[] = [];
  const command = {
    isChatInputCommand: () => true, isButton: () => false, commandName: 'diswarm', guildId: 'guild', channelId: 'post', channel: post, id: 'interaction',
    user: { id: 'alice' }, options: { getSubcommandGroup: () => 'task', getSubcommand: () => 'create', getString: () => null }, deferReply: async () => { },
    editReply: async (msg: string) => { replies.push(msg); }, reply: async (msg: { content: string }) => { replies.push(msg.content); }
  };
  const run = (args: string[]) => boardCli(dir, args).then(JSON.parse);
  try {
    const interact = (input: object) => discord['interact'](input as unknown as Interaction);
    await interact({ ...command, user: { id: 'stranger' } });
    await interact({ ...command, channel: { ...post, parentId: 'sessions' } });
    expect(await run(['list'])).toEqual([]);
    await interact(command);
    await interact(command);
    const [first] = await run(['list']);
    expect(first.owner).toBe('discord:alice');
    const history = await run(['history', first.id]);
    const tail = run(['wait', String(history.at(-1).seq)]);
    const dependent = await run(['create', 'Implement', first.id, '--profile', 'planner']);
    expect((await tail).some((e: JsonEntry) => e.root === dependent.id && e.type === 'task.created')).toBe(true);
    const button = (action: string, epoch: number, user = 'alice') => interact({
      ...command,
      id: `button-${action}-${epoch}-${user}`, isChatInputCommand: () => false, isButton: () => true,
      customId: `dx:board:${action}:${first.id}:${epoch}`, user: { id: user },
      deferUpdate: async () => { }, followUp: async ({ content }: { content: string }) => { replies.push(content); }
    });
    await button('claim', 0);
    expect((await run(['show', first.id])).holder).toBe('discord:alice');
    await button('release', 1);
    expect((await run(['show', first.id])).state).toBe('ready');
    const claims = await Promise.allSettled(['a', 'b'].map(profile => run(['claim', first.id, '--profile', profile])));
    expect(claims.map(r => r.status).toSorted()).toEqual(['fulfilled', 'rejected']);
    const task = await run(['show', first.id]);
    const profile = task.holder.split('+')[1];
    expect(await run(['renew', task.id, String(task.epoch), '--profile', profile])).toMatchObject({ state: 'claimed' });
    await run(['complete', task.id, String(task.epoch), 'Result', '--profile', profile]);
    expect((await run(['show', dependent.id])).state).toBe('ready');
    await button('complete', 1);
    expect(replies).toContain('This claim is no longer yours');
    const [card] = store.outgoing();
    assert(card);
    expect(JSON.parse(card.payload).boardTask).toMatchObject({ id: task.id, state: 'completed' });
    store.delivered(card, 'original-card');
    store.recreateMessage(card);
    expect(store.outgoing()[0]).toMatchObject({ message: null, generation: 1 });
    expect(replies[0]).toContain('not configured');
  } finally { await discord.close(); store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('a configured forum registers native task actions and mirrors status without changing unrelated tags', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'board-'));
  const store = new Store(join(dir, 'db.sqlite'));
  const config: Partial<Config> = { guildId: 'guild', channelId: 'sessions', sessionForumId: 'session-forum', boardForumId: 'forum', stateDir: dir, allowedUserIds: ['alice'] };
  const service = new BoardService({ store, forum: 'forum', flush: () => {} });
  const discord = new DiscordAdapter(config as Config, store, service);
  type Option = { name: string; options: Option[] };
  let registration: { options: Option[] } | undefined; let sent: unknown;
  const forum = { type: ChannelType.GuildForum, guildId: 'guild', flags: { has: () => false }, availableTags: [{ id: 'open', name: 'Ready' }, { id: 'taken', name: 'Claimed' }] };
  const thread = { id: 'post', guildId: 'guild', parentId: 'forum', parent: forum, isThread: () => true,
    appliedTags: ['project', 'taken'], setAppliedTags: async (tags: string[]) => { thread.appliedTags = tags; },
    send: async (payload: unknown) => { sent = payload; return { id: 'card', attachments: new Map(), components: [] }; } };
  const index = { type: ChannelType.GuildText, guildId: 'guild', guild: { commands: { fetch: async () => [], create: async (command: { toJSON: () => { options: Option[] } }) => { registration = command.toJSON(); } } } };
  discord.client.login = async () => { discord.client.emit(Events.ClientReady, discord.client as Client<true>); return ''; };
  discord.client.channels.fetch = (async (id: string) => id === 'sessions' ? index : id === 'forum' || id === 'session-forum' ? forum : thread) as unknown as Fetch;
  try {
    await discord.login('test');
    expect(registration?.options.find(o => o.name === 'task')?.options.map(o => o.name)).toEqual(['create', 'notes', 'reply', 'history', 'list', 'labels', 'reactions', 'assign', 'needs', 'plan', 'plan-status', 'link']);
    const task = service.act('discord:alice','root',{ action: 'create', text: 'Review', needs: [], channel: 'post' });
    const [card] = store.outgoing();
    assert(card);
    const delivery = JSON.parse(card.payload);
    expect(await discord.send('post',delivery,'nonce')).toBe('card');
    expect(thread.appliedTags).toEqual(['project','open']);
    expect(JSON.stringify(sent)).toContain(task.id);
    await expect(discord.send('post',{content:'session data'},'other')).rejects.toThrow('outside the configured');
    discord.client.channels.fetch = (async () => { throw Object.assign(new Error('unknown channel'), {code:10003,status:404}); });
    await expect(discord.send('post',delivery,'nonce')).rejects.toThrow('deleted');
    expect(service.tasks.get(task.id).channel).toBeNull();
    expect(store.outgoing()).toHaveLength(0);
  } finally { await discord.close(); store.close(); rmSync(dir,{recursive:true,force:true}); }
});
