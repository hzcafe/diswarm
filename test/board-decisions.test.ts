import { boardCommands } from '../scripts/board-cli-fixture.js';
import { Database } from 'bun:sqlite';
import { expect, spyOn, test } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { ChannelType, MessageFlags, PermissionFlagsBits } from 'discord.js';
import { Bridge } from '../src/bridge.js';
import { decisionCommands } from '../src/discord-decisions.js';
import { DiscordAdapter } from '../src/discord.js';
import { Store } from '../src/store.js';
import type { Interaction } from 'discord.js';
import type { ChatPort, CodexPort } from '../src/types.js';
import type { Config } from '../src/config.js';

const alice = '110000000000000001'; const bob = '110000000000000002';
const parent = '220000000000000001'; const post = '220000000000000002';
const key = 'preview-policy'; const title = 'Private question: which GIF preview?';
type Option = { label?: string; value: string };
type Control = { label?: string; placeholder?: string; custom_id: string; options: Option[]; max_values?: number };
type Row = { toJSON(): { components: Control[] } };
type Modal = { custom_id: string; components: Array<{ components: Array<{ value?: string }> }> };
type Panel = { content: string; components: Row[]; embeds: Array<{ description: string }>; modal: Modal };
type Sent = { reply?: unknown; components?: Array<{ toJSON(): { components?: Array<{ content?: string }> } }> };
type HistoryEntry = { actor: string; type: string; text: string };
const noCodex = {} as unknown as CodexPort;
const unexpectedDM = async (): Promise<unknown> => { throw new Error('Unexpected private notification'); };
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'discordex-inbox-'));
  const path = join(dir, 'alice.key'); const db = join(dir, 'board.sqlite');
  const configFields: Partial<Config> = { guildId: 'guild', channelId: 'sessions', boardForumId: parent, allowedUserIds: [alice, bob], approverUserIds: [bob], stateDir: dir };
  const config = configFields as Config;
  let readable = true; let writable = true; let locked = false; let botRead = true;
  const guild = { members: { fetch: async ({ user }: { user: string }) => ({ id: user, isCommunicationDisabled: () => false }) }, roles: { fetch: async () => [] } };
  const forum = {
    id: parent, guild, name: 'Reviews',
    type: ChannelType.GuildForum, guildId: 'guild', availableTags: [],
    permissionsFor: (member: { id: string }) => ({ has: (flags: unknown) => flags === PermissionFlagsBits.SendMessagesInThreads ? writable : readable && (member.id !== bob || botRead) })
  };
  const sent: Sent[] = [];
  const targets = new Set<string>();
  const pages = new Map<string, Map<string, unknown>>();
  const thread = {
    id: post, type: ChannelType.PublicThread, parentId: parent, parent: forum, guildId: 'guild', name: 'GIF review',
    isThread: () => true, get locked() { return locked; }, archived: false, appliedTags: [], messages: {
      fetch: async ({ message, before, cache }: { message?: string; before?: string; cache?: boolean }) => {
        if (!message) return cache === false ? pages.get(before ?? '') ?? new Map() : new Map();
        if (targets.has(message)) return { id: message, channelId: post };
        throw Object.assign(new Error('Unknown message'), { code: 10008, status: 404 });
      }
    },
    guild,
    send: async (payload: Sent) => { sent.push(payload); return { id: '400', attachments: new Map() }; }
  };
  let dm: (owner: string) => Promise<unknown> = unexpectedDM;
  const threads = new Map([[post, thread]]);
  let store: Store; let adapter: DiscordAdapter;
  function open() {
    store = new Store(db);
    adapter = new DiscordAdapter(config, store);
    adapter.client.channels.fetch = (async id => id === parent ? forum : threads.get(id) ?? null) as typeof adapter.client.channels.fetch;
    adapter.client.users.createDM = (async owner => dm(String(owner))) as typeof adapter.client.users.createDM;
    adapter.client.rest.get = async () => ({ id: bob });
    adapter.connect({ flush: async () => { } } as unknown as Bridge);
  }
  open();
  const flush = () => new Bridge({ config, codex: noCodex, store, chat: adapter, log: () => { } }).flush();
  const request = async (kind: string, owner: string, fields: Record<string, unknown>) => {
    let response: Panel | undefined; let modal: Modal | undefined; let ack: { flags?: number } | undefined;
    const input = {
      user: { id: owner }, id: randomUUID(), guildId: 'guild', channelId: post, channel: thread, commandName: 'diswarm',
      isChatInputCommand: () => kind === 'command', isButton: () => kind === 'button', isStringSelectMenu: () => kind === 'select', isModalSubmit: () => kind === 'modal',
      reply: async (value: Panel) => { response = value; }, deferReply: async (value: { flags?: number }) => { ack = value; },
      editReply: async (value: Panel) => { response = value; }, deferUpdate: async () => { }, showModal: async (value: { toJSON(): Modal }) => { modal = value.toJSON(); }, ...fields
    };
    await adapter['interact'](input as unknown as Interaction);
    if (kind === 'command' || kind === 'modal') expect(ack?.flags).toBe(MessageFlags.Ephemeral);
    return { ...response!, modal: modal! };
  };
  const cmd = async (sub: string, owner = alice, options: Record<string, string> = {}) => request('command', owner, {
    options: { getSubcommandGroup: () => 'board', getSubcommand: () => sub, getString: (name: string) => options[name] ?? null, getInteger: () => null }
  });
  const cli = boardCommands(dir);
  const agent = (...args: string[]) => cli(...args, '--credential-file', path);
  const choose = async (item: number, version: number, choice: number) => {
    const result = await request('select', alice, { customId: `dx:inbox:${parent}:${alice}:choose:${item}:${version}`, values: [String(choice)] });
    return result.modal.custom_id;
  };
  const submit = (customId: string, id: string, note = '') => request('modal', alice, { id, customId, fields: { getTextInputValue: () => note } });
  return {
    dir, path, sent, targets, pages, threads, flush, cmd, setDM(fn: typeof dm) { dm = fn; }, botHistory(value: boolean) { botRead = value; }, cli, agent, request, choose, submit, get store() { return store; }, get adapter() { return adapter; },
    access(read: boolean, write: boolean, lock = false) { readable = read; writable = write; locked = lock; },
    task() { return adapter['board']!.act('discord:' + alice, '100', { action: 'create', text: 'GIF delivery', channel: post, recordAfter: '100', needs: [] }); },
    async restart(whileClosed?: (db: Database) => void) { await adapter.close(); store.close(); if (whileClosed) { const local = new Database(db); try { whileClosed(local); } finally { local.close(); } } open(); }, async close() { await adapter.close(); store.close(); rmSync(dir, { recursive: true, force: true }); }
  };
}
test('an enrolled agent proposes through the socket, its owner answers on mobile, and a restart and competing submissions preserve one public reply', async () => {
  const f = fixture();
  try {
    expect(decisionCommands().toJSON().options?.map(o => o.name)).toContain('inbox');
    const task = f.task();
    const { agent } = await f.agent('pair', alice, 'reader');
    expect((await f.agent('pair', alice, 'reader')).agent).toBe(agent);
    expect(statSync(f.path).mode & 0o777).toBe(0o600);
    expect(JSON.stringify(await f.cmd('link-agent', bob, { agent }))).toContain('unavailable');
    const propose = (...args: string[]) => f.agent('propose', task.id, key, title, 'First frame', 'No preview', ...args);
    await expect(propose()).rejects.toThrow('unavailable');
    expect((await f.cmd('link-agent', alice, { agent })).content).toContain(post);
    expect((await f.cmd('agents')).content).toContain('reader');
    const { seq } = await f.cli('post', task.id, 'Shared evidence');
    const question = await propose('--evidence', String(seq));
    expect((await propose('--evidence', String(seq))).id).toBe(question.id);
    const dismiss = `dx:inbox:${parent}:${alice}:dismissed:${question.id}:${question.version}`;
    const wrongKind = await f.request('select', alice, { customId: dismiss, values: ['0'] });
    expect(wrongKind.content).toBe('Reopen the Inbox for current controls.');
    expect((await f.agent('decision', task.id, key)).state).toBe('open');
    expect((await f.agent('decision', task.id, key)).seen).toBe(false);
    expect(JSON.stringify(await f.cmd('inbox', bob))).not.toContain(title);
    expect(JSON.stringify(await f.cmd('inbox', alice, { view: 'unread' }))).toContain(title);
    const detail = await f.request('select', alice, { customId: `dx:inbox:${parent}:${alice}:open`, values: [String(question.id)] });
    expect(detail.content).toContain('<#' + post + '>');
    expect(detail.content).toContain('Evidence entry ' + seq);
    expect(JSON.stringify(await f.cmd('inbox', alice, { view: 'unread' }))).not.toContain(title);
    const stolen = await f.request('select', bob, { customId: `dx:inbox:${parent}:${bob}:open`, values: [String(question.id)] });
    expect(stolen.content).toContain('unavailable');
    expect(JSON.stringify(await f.cli('history', task.id))).not.toContain(title);
    const old = await f.choose(question.id, question.version, 0);
    await expect(f.agent('propose', task.id, key, title, 'Updated choice')).rejects.toThrow('changed');
    const edited = await f.agent('propose', task.id, key, title, 'First frame', 'Skip', '--version', '1', '--evidence', String(seq));
    expect((await f.submit(old, 'stale')).content).toContain('changed');
    const control = await f.choose(edited.id, edited.version, 0);
    const alternative = await f.choose(edited.id, edited.version, 1);
    await f.restart();
    const [first, second] = await Promise.all([f.submit(control, 'device-a', 'Keep original.'), f.submit(alternative, 'device-b')]);
    expect(first.content).toBe(second.content);
    const text = (await f.agent('decision', task.id, key)).answer.text;
    expect(['First frame\nKeep original.', 'Skip']).toContain(text);
    await f.restart();
    expect((await f.submit(control, 'device-a', 'Keep original.')).content).toBe(first.content);
    expect((await f.submit(control, 'device-a', 'Changed replay')).content).toContain('already used');
    const entries = (await f.cli('history', task.id, '--profile', 'second-worker')).filter((e: HistoryEntry) => e.actor === 'discord:' + alice && e.type === 'message.replied');
    expect(entries).toHaveLength(1);
    expect(entries[0].text).toBe(text);
    const delivery = f.store.outgoing().map(row => JSON.parse(row.payload)).filter(d => d.boardTask?.decision);
    expect(delivery).toHaveLength(1);
    expect(delivery[0].boardTask.decision.owner).toBe(alice);
    f.access(false, false);
    await expect(f.adapter.send(post, delivery[0], '143')).rejects.toThrow('unavailable');
    expect(f.sent).toHaveLength(0);
    expect(JSON.stringify(await f.cmd('inbox', alice, { view: 'archived' }))).not.toContain(title);
    f.access(true, true);
    f.botHistory(false);
    await expect(f.adapter.send(post, delivery[0], '143', { unconfirmedSend: true })).rejects.toThrow('unavailable');
    f.botHistory(true);
    await f.adapter.send(post, delivery[0], '143');
    expect(JSON.stringify(f.sent[0])).toContain(text.split('\n')[0]);
    expect(JSON.stringify(f.sent[0])).not.toContain(title);
    expect(JSON.stringify(await f.cmd('inbox', alice, { view: 'archived' }))).toContain(title);
    expect((await f.cli('show', task.id)).state).toBe('ready');
    for (const table of ['inputs', 'approvals', 'bindings']) expect(f.store.db.query('SELECT count(*) AS n FROM ' + table).get()).toEqual({ n: 0 });
  } finally { await f.close(); }
});
test('private grants survive restarts, reject profile impersonation, and cannot follow a re-adopted post or resurrect revoked items', async () => {
  const f = fixture();
  try {
    const task = f.task();
    const { agent } = await f.agent('pair', alice, 'same-name');
    const otherPath = join(f.dir, 'other.key');
    const other = await f.cli('pair', bob, 'same-name', '--credential-file', otherPath);
    await f.cmd('link-agent', alice, { agent });
    await f.cmd('link-agent', bob, { agent: other.agent });
    const created = await f.agent('propose', task.id, 'key', 'Owner-only question', 'Yes');
    await expect(f.cli('decision', task.id, 'key', '--profile', 'same-name')).rejects.toThrow('credential-file');
    await expect(f.cli('decision', task.id, 'key', '--credential-file', otherPath)).rejects.toThrow('unavailable');
    await expect(f.agent('pair', bob, 'same-name')).rejects.toThrow('another enrollment');
    chmodSync(f.path, 0o644);
    await expect(f.agent('decision', task.id, 'key')).rejects.toThrow('private');
    chmodSync(f.path, 0o600);
    symlinkSync(f.path, join(f.dir, 'link'));
    await expect(f.cli('decision', task.id, 'key', '--credential-file', join(f.dir, 'link'))).rejects.toThrow();
    const bearer = readFileSync(f.path, 'utf8').trim();
    expect(JSON.stringify(f.store.db.query('SELECT * FROM board_agents').all())).not.toContain(bearer);
    await expect(f.agent('propose', task.id, 'outside', 'Look', '--evidence', '1')).rejects.toThrow('evidence');
    const control = await f.choose(created.id, created.version, 0);
    f.access(true, false);
    expect((await f.submit(control, 'no-rights')).content).toContain('unavailable');
    f.access(true, true, true);
    expect((await f.submit(control, 'locked')).content).toContain('unavailable');
    f.access(true, true);
    expect((await f.agent('decision', task.id, 'key')).state).toBe('open');
    const action = (verb: string, version: number) => f.request('button', alice, { customId: `dx:inbox:${parent}:${alice}:${verb}:${created.id}:${version}` });
    await action('done', 1); expect((await f.agent('decision', task.id, 'key')).state).toBe('done');
    await action('restore', 2); await action('dismissed', 3); await action('restore', 4);
    expect((await f.submit(control, 'outdated')).content).toContain('changed');
    const grant = (await f.cmd('agents')).content.match(/`([\w-]+)`/)![1]!;
    expect((await f.cmd('revoke', bob, { grant })).content).toContain('unavailable');
    await f.cmd('revoke', alice, { grant });
    await f.cmd('link-agent', alice, { agent });
    expect((await f.submit(control, 'revoked')).content).toContain('unavailable');
    await expect(f.agent('decision', task.id, 'key')).rejects.toThrow('unavailable');
    const replaced = await f.agent('propose', task.id, 'key', 'New grant');
    const board = f.adapter['board']!;
    board.unlink(post);
    board.act('discord:' + alice, '110', { action: 'link', id: task.id, channel: post, recordAfter: '110' });
    expect((await f.request('select', alice, { customId: `dx:inbox:${parent}:${alice}:open`, values: [String(replaced.id)] })).content).toContain('unavailable');
    await expect(f.agent('decision', task.id, 'key')).rejects.toThrow('unavailable');
    expect(JSON.stringify(await f.cli('history', task.id))).not.toContain('Owner-only question');
  } finally { await f.close(); }
});
test('a decision targets the exact Discord reply after restart and fails closed if that message disappears', async () => {
  const f = fixture();
  try {
    const task = f.task();
    const { agent } = await f.agent('pair', alice, 'reviewer');
    await f.cmd('link-agent', alice, { agent });
    const source = { channel: post, message: '120', replyTo: '118' };
    const evidence = f.adapter['board']!.post({ actor: 'discord:' + bob, request: '120', input: source, id: task.id, entry: { text: 'Compare the example.', source } });
    const ask = () => f.agent('propose', task.id, 'anchored', title, 'First frame', '--reply-to', String(evidence.seq));
    await expect(ask()).rejects.toThrow('unavailable');
    f.targets.add(source.message);
    const item = await ask();
    const detail = await f.request('select', alice, { customId: `dx:inbox:${parent}:${alice}:open`, values: [String(item.id)] });
    expect(detail.content).toContain('/' + post + '/' + source.message);
    const control = await f.choose(item.id, item.version, 0);
    await f.restart(); f.targets.clear();
    expect((await f.submit(control, 'tombstone')).content).toContain('unavailable');
    expect((await f.agent('decision', task.id, 'anchored')).state).toBe('open');
    f.targets.add(source.message);
    await f.submit(control, 'tombstone');
    const answer = (await f.cli('history', task.id)).at(-1);
    expect(answer).toMatchObject({ type: 'message.replied', text: 'First frame', replyTo: source.message });
    f.targets.clear();
    await f.flush();
    expect(f.store.blockedDeliveries(post).map(r => JSON.parse(r.payload).boardTask?.entry)).toEqual([answer.seq]);
    const staleDelivery = await f.request('select', alice, { customId: `dx:inbox:${parent}:${alice}:open`, values: [String(item.id)] });
    expect(staleDelivery.content).toContain('delivery is blocked');
    const retry = staleDelivery.components.at(-1)!.toJSON().components.find((b) => b.label === 'Retry delivery')!;
    expect((await f.request('button', alice, { customId: retry.custom_id })).content).toContain('unavailable');
    expect(f.sent.filter((v) => v.reply)).toHaveLength(0);
    f.targets.add(source.message);
    await f.request('button', alice, { customId: retry.custom_id });
    await f.flush();
    expect(f.store.blockedDeliveries(post)).toHaveLength(0);
    expect(f.sent.at(-1)).toMatchObject({ reply: { messageReference: source.message, failIfNotExists: true } });
  } finally { await f.close(); }
});
test('a crash after Discord publishes an answer recovers its original ID on the second history page, even with a copied footer', async () => {
  const f = fixture();
  try {
    const task = f.task();
    const { agent } = await f.agent('pair', alice, 'agent');
    await f.cmd('link-agent', alice, { agent });
    const question = await f.agent('propose', task.id, key, title, 'Yes');
    await f.submit(await f.choose(question.id, question.version, 0), 'interaction');
    const answer = (await f.agent('decision', task.id, key)).answer;
    const keyInStore = 'board-entry:' + parent + ':' + answer.entry;
    const row = f.store.outgoing().find(r => r.key === keyInStore)!;
    const delivery = JSON.parse(row.payload);
    const nonce = 'explicit-first-attempt';
    f.store.beginSend(row);
    expect(await f.adapter.send(post, delivery, nonce)).toBe('400');
    const payload = f.sent[0]!;
    const original = { id: '400', author: { id: bob }, components: payload.components };
    const recent = new Map<string, unknown>();
    for (let n = 501; n <= 600; n++) recent.set(String(n), { id: String(n), author: { id: alice }, components: payload.components });
    f.pages.set('', recent); f.pages.set('501', new Map([['400', original]]));
    await f.restart();
    await f.flush();
    expect(f.store.messageId(keyInStore)).toBe('400');
    expect(f.sent.filter((value) => value.components?.[0]?.toJSON().components?.at(-1)?.content?.includes(delivery.boardTask.decision.marker))).toHaveLength(1);
  } finally { await f.close(); }
});
test('new independent boards can publish the same entry number with the same bot without reusing a Discord nonce', async () => {
  const left = fixture(); const right = fixture();
  try {
    const publish = async (f: ReturnType<typeof fixture>) => {
      const task = f.task();
      const { seq } = await f.cli('post', task.id, 'Public board reply');
      const entryKey = 'board-entry:' + parent + ':' + seq;
      let used: string | undefined;
      const bridge = new Bridge({ config: {} as unknown as Config, codex: noCodex, store: f.store, chat: {
        send: async (_channel, delivery, nonce) => {
          if (delivery.boardTask?.entry === seq) used = nonce;
          return '400';
        },
        createThread: async () => { throw new Error('Unexpected session'); },
        checkThread: async () => { }, edit: async () => { }
      } satisfies ChatPort });
      await bridge.flush();
      expect(f.store.messageId(entryKey)).toBe('400');
      expect(used).toBeDefined();
      return { key: entryKey, nonce: used };
    };
    const [a, b] = await Promise.all([publish(left), publish(right)]);
    expect(a.key).toBe(b.key);
    expect(a.nonce).not.toBe(b.nonce);
  } finally { await left.close(); await right.close(); }
});

function controlNamed(response: Panel, label: string) {
  const controls = response.components.flatMap((r) => r.toJSON().components);
  const result = controls.find((c) => c.label === label || c.placeholder === label);
  if (!result) throw new Error('Missing ' + label + ' on ' + response.content);
  return result;
}

test('manual moves have an independent version, refuse a foreign neighbor, and survive a restart with the selected page and sort', async () => {
  const f = fixture();
  try {
    const task = f.task();
    const { agent } = await f.agent('pair', alice, 'zebra');
    await f.cmd('link-agent', alice, { agent });
    const items = [];
    for (let i = 0; i < 12; i++) items.push(await f.agent('propose', task.id, 'q' + i, 'Question ' + i, 'Yes', 'No'));
    const first = await f.cmd('inbox', alice, { view: 'open' });
    const ids = (page: Panel) => controlNamed(page, 'Open a question').options.map((o) => Number(o.value));
    const click = (page: Panel, name: string, extra: Record<string, unknown> = {}) => f.request('button', alice, { customId: controlNamed(page, name).custom_id, ...extra });
    const select = (page: Panel, name: string, value: string, extra: Record<string, unknown> = {}) => f.request('select', alice, { customId: controlNamed(page, name).custom_id, values: [value], ...extra });
    const legacy = await f.request('button',alice,{customId:'dx:inbox:'+parent+':'+alice+':page:open:'+items[9].id});
    expect(ids(legacy)).toEqual(items.slice(10).map(i=>i.id));
    const lastPage = await click(first, 'Next');
    expect(ids(lastPage)).toEqual(items.slice(10).map(i => i.id));
    const question = items[11];
    const detail = await select(lastPage, 'Open a question', String(question.id));
    const form = await f.choose(question.id, question.version, 0);
    const before = await click(detail, 'Move');
    const after = await click(before, 'Place after');
    const rendered = await select(after, 'Place after this question', items[0].id.toString(36), { id: 'move-phone' });
    expect(ids(rendered).slice(0, 3)).toEqual([items[0].id, question.id, items[1].id]);
    const replay = await select(after, 'Place after this question', items[0].id.toString(36), { id: 'move-phone' });
    expect(ids(replay)).toEqual(ids(rendered));
    expect((await select(before, 'Place before this question', items[1].id.toString(36))).content).toContain('order changed');
    expect((await f.agent('decision', task.id, 'q11')).version).toBe(question.version);
    const bKey = join(f.dir, 'bob-key');
    const bCli = (...args: string[]) => f.cli(...args, '--credential-file', bKey);
    const b = await bCli('pair', bob, 'zebra');
    await f.cmd('link-agent', bob, { agent: b.agent });
    const foreign = await bCli('propose', task.id, 'mine', 'Other owner');
    const current = await click(await select(rendered, 'Open a question', String(question.id)), 'Move');
    expect(JSON.stringify(current)).not.toContain('Other owner');
    expect((await select(current, 'Place before this question', foreign.id.toString(36))).content).toContain('unavailable');
    const latest = controlNamed(rendered, 'Sort questions').options.find((o) => o.label === 'Newest first')!;
    const sorted = await select(rendered, 'Sort questions', latest.value);
    expect(ids(sorted).slice(0, 2)).toEqual([question.id, items[10].id]);
    const tail = await click(sorted, 'Next');
    await f.restart();
    expect(ids(await f.cmd('inbox'))).toEqual(ids(tail));
    const saved = await select(tail, 'Open a question', String(items[0].id));
    await f.restart();
    expect((await f.cmd('inbox')).content).toBe(saved.content);
    expect((await f.submit(form, 'original-answer')).content).toContain('Recorded in task history');
    expect((await f.cli('history', task.id)).filter((e: HistoryEntry) => e.type === 'message.replied')).toHaveLength(1);
  } finally { await f.close(); }
});

test('a question proposed after a manual move is listed last', async () => {
  const f = fixture();
  try {
    const task = f.task();
    const { agent } = await f.agent('pair', alice, 'zebra');
    await f.cmd('link-agent', alice, { agent });
    const items = [];
    for (let i = 0; i < 3; i++) items.push(await f.agent('propose', task.id, 'q' + i, 'Question ' + i, 'Yes', 'No'));
    const ids = (page: Panel) => controlNamed(page, 'Open a question').options.map((o) => Number(o.value));
    const click = (page: Panel, name: string) => f.request('button', alice, { customId: controlNamed(page, name).custom_id });
    const select = (page: Panel, name: string, value: string) => f.request('select', alice, { customId: controlNamed(page, name).custom_id, values: [value] });
    const inbox = await f.cmd('inbox', alice, { view: 'open' });
    const detail = await select(inbox, 'Open a question', String(items[2].id));
    const place = await click(await click(detail, 'Move'), 'Place after');
    const moved = await select(place, 'Place after this question', items[0].id.toString(36));
    expect(ids(moved)).toEqual([items[0].id, items[2].id, items[1].id]);
    const later = await f.agent('propose', task.id, 'q3', 'Question 3', 'Yes', 'No');
    expect(ids(await f.cmd('inbox', alice, { view: 'open' }))).toEqual([items[0].id, items[2].id, items[1].id, later.id]);
  } finally { await f.close(); }
});

test('marking a rendered page read is atomic across grants and excludes questions received after it was displayed', async () => {
  const f = fixture();
  try {
    const task = f.task();
    const { agent } = await f.agent('pair', alice, 'zebra');
    await f.cmd('link-agent', alice, { agent });
    const a = await f.agent('propose', task.id, key, 'From Z');
    const second = '220000000000000050'; const thread = { ...f.threads.get(post)!, id: second, name: 'A new post' };
    f.threads.set(second, thread);
    const other = f.adapter['board']!.act('discord:' + alice, '151', { action: 'create', text: 'Unrelated task title', channel: second, recordAfter: '151', needs: [] });
    const agentPath = join(f.dir, 'agent-a');
    const cli = (...args: string[]) => f.cli(...args, '--credential-file', agentPath);
    const agentA = await cli('pair', alice, 'aardvark');
    await f.request('command', alice, {
channelId: second, channel: thread,
      options: { getSubcommandGroup: () => 'board', getSubcommand: () => 'link-agent', getString: () => agentA.agent }
});
    const b = await cli('propose', other.id, 'two', 'From A');
    const page = await f.cmd('inbox', alice, { view: 'unread' });
    const sort = controlNamed(page, 'Sort questions');
    for (const label of ['Post name A–Z', 'Agent name A–Z', 'Post name Z–A']) {
      const choice = sort.options.find((o) => o.label === label)!.value;
      const p = await f.request('select', alice, { customId: sort.custom_id, values: [choice] });
      expect(controlNamed(p, 'Open a question').options.map((o) => o.value)).toEqual((label.endsWith('Z–A') ? [a, b] : [b, a]).map(i => String(i.id)));
    }
    const late = await f.agent('propose', task.id, 'new', 'Received later');
    const mark = () => f.request('button', alice, { customId: controlNamed(page, 'Mark page read').custom_id, message: { components: page.components } });
    f.threads.delete(second);
    expect((await mark()).content).toContain('unavailable');
    expect((await f.agent('decision', task.id, key)).seen).toBe(false);
    f.threads.set(second, thread);
    const updated = await mark();
    expect(controlNamed(updated, 'Open a question').options.map((o) => o.value)).toEqual([String(late.id)]);
    expect((await cli('decision', other.id, 'two')).seen).toBe(true);
    expect((await f.agent('decision', task.id, key)).version).toBe(a.version);
    f.threads.delete(second);
    const hidden = await f.cmd('inbox', alice, { view: 'open' });
    expect(JSON.stringify(hidden)).not.toContain('From A');
    expect((await f.cli('history', task.id)).some((e: HistoryEntry) => e.type === 'message.replied')).toBe(false);
  } finally { await f.close(); }
});

test('multi-choice submits one attributed reply and a changed form preserves its private note through restart', async () => {
  const f = fixture();
  try {
    const task = f.task();
    const { agent } = await f.agent('pair', alice, 'preview');
    await f.cmd('link-agent', alice, { agent });
    const args = ['propose', task.id, key, title, 'First frame', 'Retain GIF', 'Link original', '--multiple'];
    const original = await f.agent(...args);
    const show = () => f.request('select', alice, { customId: `dx:inbox:${parent}:${alice}:open`, values: [String(original.id)] });
    const chooseMany = async (view: Panel, values: string[]) => (await f.request('select', alice, {
      customId: controlNamed(view, 'Choose one or more answers').custom_id, values, message: { embeds: view.embeds }
    })).modal;
    const view = await show();
    expect(controlNamed(view, 'Choose one or more answers').max_values).toBe(3);
    const modal = await chooseMany(view, ['2', '1']);
    const changed = await f.agent('propose', task.id, key, title, 'Keep GIF', 'Replace', 'Poster', '--multiple', '--version', '1');
    const note = 'Preserve timing and transparency.';
    const stale = await f.submit(modal.custom_id, 'old-device', note);
    expect(stale.content).toContain('question changed');
    expect(stale.embeds[0]!.description).toBe(note);
    expect(stale.content).not.toContain('Link original');
    await f.restart();
    const reopened = await f.cmd('inbox');
    expect(reopened.embeds[0]!.description).toBe(note);
    expect(JSON.stringify(await f.agent('decision', task.id, key))).not.toContain(note);
    const current = await chooseMany(reopened, ['2', '0']);
    expect(current.components[0]!.components[0]!.value).toBe(note);
    const result = await f.submit(current.custom_id, 'answer', note);
    const replay = await f.submit(current.custom_id, 'answer', note);
    expect(result.content).toEqual(replay.content);
    expect((await f.agent('decision', task.id, key)).answer.text).toBe('Poster\nKeep GIF\n' + note);
    expect((await f.cli('history', task.id)).filter((e: HistoryEntry) => e.type === 'message.replied')).toHaveLength(1);
    const single = await f.agent('propose', task.id, 'single', title, 'Yes', 'No');
    const malformed = 'dx:inbox:' + parent + ':' + alice + ':ans:' + single.id.toString(36) + ':1:ab';
    expect((await f.submit(malformed, 'single-many')).content).toContain('distinct answers');
    expect((await f.agent('decision', task.id, 'single')).state).toBe('open');
    expect(changed.version).toBe(2);
    expect(f.store.db.query('SELECT COUNT(*) n FROM board_decision_drafts').get()).toEqual({ n: 0 });
  } finally { await f.close(); }
});

test('upgrading an Inbox preserves old answers, receipts, unread flags and the initial manual ordering', async () => {
  const f = fixture();
  try {
    const task = f.task();
    const { agent } = await f.agent('pair', alice, 'legacy');
    await f.cmd('link-agent', alice, { agent });
    const items = [];
    for (const k of ['old1', 'old2', 'old3']) items.push(await f.agent('propose', task.id, k, k, 'Yes', 'No'));
    const prior = 'dx:inbox:' + parent + ':' + alice + ':submit:' + items[1].id + ':1:0';
    const receipt = await f.submit(prior, 'old-receipt');
    await f.restart(db => {
      db.exec('ALTER TABLE board_decisions DROP COLUMN rank; ALTER TABLE board_decisions DROP COLUMN multiple; ALTER TABLE board_decisions DROP COLUMN description; ALTER TABLE board_decisions DROP COLUMN blocks; DROP TABLE board_decision_audiences; DROP TABLE board_inbox_views; DROP TABLE board_decision_drafts');
    });
    const list = await f.cmd('inbox');
    expect(controlNamed(list, 'Open a question').options.map((x) => x.value)).toEqual([String(items[0].id), String(items[2].id)]);
    expect((await f.agent('decision', task.id, 'old1')).seen).toBe(false);
    expect(await f.agent('decision', task.id, 'old2')).toMatchObject({multiple:false,description:'',blocks:[]});
    expect((await f.submit(prior, 'old-receipt')).content).toBe(receipt.content);
    expect((await f.cli('history', task.id)).filter((e: HistoryEntry) => e.type === 'message.replied')).toHaveLength(1);
  } finally { await f.close(); }
});

test('owner-confirmed rotation preserves identity and rejects old credentials in flight and after restart', async () => {
  const f = fixture();
  try {
    const task = f.task();
    const { agent } = await f.agent('pair', alice, 'agent');
    await f.cmd('link-agent', alice, { agent });
    const item = await f.agent('propose', task.id, key, title, 'Yes', 'No');
    const newPath = join(f.dir, 'new.key'); const competing = join(f.dir, 'competing.key');
    const using = (path: string, ...args: string[]) => f.cli(...args, '--credential-file', path);
    const prepare = (path: string) => using(path, 'prepare-rotation', agent);
    const next = await prepare(newPath); const stale = await prepare(competing);
    expect(await prepare(newPath)).toEqual(next);
    expect(statSync(newPath).mode & 0o777).toBe(0o600);
    await expect(using(newPath, 'pair', alice, 'agent')).rejects.toThrow('enrollment');
    await expect(using(newPath, 'decision', task.id, key)).rejects.toThrow('unavailable');
    expect((await f.cmd('rotate', bob, { request: next.request })).content).toContain('unavailable');
    const preview = await f.cmd('rotate', alice, { request: next.request });
    expect(preview.content).toContain(agent);
    const buttonId = controlNamed(preview, 'Replace credential').custom_id;
    const confirm = () => f.request('button', alice, { customId: buttonId });
    const entered = Promise.withResolvers<void>(); const finish = Promise.withResolvers<void>();
    const thread = f.threads.get(post)!;
    let wait = true;
    const fetchMember = thread.guild.members.fetch;
    thread.guild.members.fetch = async arg => {
      if (wait && arg.user === alice) { wait = false; entered.resolve(); await finish.promise; }
      return fetchMember(arg);
    };
    const request = f.agent('propose', task.id, 'racing', 'Delayed old credential').then(() => '', e => e.message);
    await entered.promise;
    try { expect((await confirm()).content).toContain('rotation recorded'); }
    finally { finish.resolve(); }
    expect(await request).toContain('unavailable');
    expect((await f.cmd('rotate', alice, { request: stale.request })).content).toContain('another credential');
    await f.restart();
    expect((await confirm()).content).toContain('rotation recorded');
    await expect(f.agent('decision', task.id, key)).rejects.toThrow('unavailable');
    await expect(f.agent('pair', alice, 'agent')).rejects.toThrow('enrollment');
    expect((await using(newPath, 'pair', alice, 'agent')).agent).toBe(agent);
    expect((await using(newPath, 'decision', task.id, key)).id).toBe(item.id);
    await expect(using(newPath, 'decision', task.id, 'racing')).rejects.toThrow('unavailable');
    const snapshot = JSON.stringify(f.store.db.query('SELECT * FROM board_agent_rotations').all());
    expect(snapshot).not.toContain(readFileSync(newPath, 'utf8').trim());
    expect(JSON.stringify(preview)).not.toContain(readFileSync(newPath, 'utf8').trim());
    expect((await f.cli('history', task.id)).some((e: HistoryEntry) => e.type === 'message.replied')).toBe(false);
  } finally { await f.close(); }
});

test('consented private digests batch new unread questions, honor quiet hours across restart, and recover a lost DM receipt without another send', async () => {
  let now = Date.UTC(2026, 0, 5, 21, 59);
  const clock = spyOn(Date, 'now').mockImplementation(() => now);
  const f = fixture();
  try {
    const task = f.task();
    const { agent } = await f.agent('pair', alice, 'agent');
    await f.cmd('link-agent', alice, { agent });
    const ask = (k: string) => f.agent('propose', task.id, k, 'Private ' + k);
    const config = (minutes: number | null, start: number | null = null, end: number | null = null) => f.request('command', alice, {
      options: { getSubcommandGroup: () => 'board', getSubcommand: () => 'notices', getInteger: (n: string) => n === 'minutes' ? minutes : n === 'quiet-start' ? start : end, getBoolean: () => false }
    });
    const notices = () => f.adapter['board']!.decisions.notices;
    const batches = () => f.store.db.query<{ state: string; message: string | null; due: number; attempts: number }, []>(
      'SELECT state,message,due,attempts FROM board_notice_batches ORDER BY id').all();
    await ask('existing');
    expect(batches()).toHaveLength(0);
    expect((await config(2, 22, 6)).content).toContain('22:00–06:00 UTC');
    expect(batches()).toHaveLength(0);
    const first = await ask('one');
    await ask('two');
    await f.agent('propose', task.id, 'one', 'Private updated', '--version', String(first.version));
    expect(batches()).toHaveLength(1);
    expect(batches()[0]!.due).toBe(Date.UTC(2026, 0, 6, 6));
    let posts = 0; let opens = 0;
    const stored = new Map<string, unknown>();
    const attempted = Promise.withResolvers<void>();
    f.setDM(async owner => {
      expect(owner).toBe(alice); opens++;
      return {
        id: '205', recipientId: owner, messages: { fetch: async () => stored },
        send: async (payload: { allowedMentions: { parse: unknown[] }; components: unknown }) => {
          posts++;
          expect(JSON.stringify(payload)).not.toContain('Private updated');
          expect(JSON.stringify(payload)).not.toContain('Private two');
          expect(payload.allowedMentions.parse).toEqual([]);
          stored.set('901', { id: '901', author: { id: bob }, components: payload.components });
          attempted.resolve();
          throw new Error('Lost Discord acknowledgement');
        }
      };
    });
    now = Date.UTC(2026, 0, 6, 5, 59);
    await notices().drain();
    expect(opens).toBe(0);
    await f.restart(() => { now = Date.UTC(2026, 0, 6, 6); });
    // The bridge schedules its durable due record as soon as the board socket starts.
    await attempted.promise;
    await notices().drain();
    expect(batches()[0]).toMatchObject({ state: 'sending', attempts: 1 });
    now += 2000;
    await notices().drain();
    expect(batches()[0]).toMatchObject({ state: 'sent', message: '901' });
    expect(posts).toBe(1); expect(opens).toBe(2);
    expect((await config(null)).content).toContain('2 min');
    const read = await ask('read');
    await f.request('select', alice, { customId: `dx:inbox:${parent}:${alice}:open`, values: [String(read.id)] });
    now += 121000; await notices().drain();
    expect(batches().at(-1)!.state).toBe('skipped');
    await ask('revoked');
    f.access(false, false);
    now += 121000; await notices().drain();
    expect(batches().at(-1)!.state).toBe('skipped'); expect(opens).toBe(2);
    f.access(true, true);
    await ask('blocked');
    f.setDM(async () => { opens++; throw Object.assign(new Error('Cannot send messages to this user'), { code: 50007 }); });
    now += 121000; await notices().drain();
    expect(batches().at(-1)!.state).toBe('blocked');
    expect((await config(null)).content).toContain('declined');
    await ask('while-blocked'); now += 121000; await notices().drain(); expect(opens).toBe(3);
    await config(1); await ask('opt-out'); await config(0);
    now += 121000; await f.restart(); await notices().drain();
    expect(batches().at(-1)!.state).toBe('canceled');
    expect(f.sent).toHaveLength(0);
    expect(f.store.db.query('SELECT COUNT(*) n FROM inputs').get()).toEqual({ n: 0 });
    expect(f.store.db.query('SELECT COUNT(*) n FROM approvals').get()).toEqual({ n: 0 });
  } finally { await f.close(); clock.mockRestore(); }
});

test('ordered Inbox quotes resolve current messages, survive restart and follow every source audience', async () => {
  const f = fixture();
  const second = '220000000000000050';
    const json = join(f.dir, 'details.json');
  const board = () => f.adapter['board']!;
  try {
    const task = f.task();
      const { agent } = await f.agent('pair', alice, 'artist');
    await f.cmd('link-agent', alice, { agent });
    const otherThread = { ...f.threads.get(post)!, id: second, name: 'Private references' };
    f.threads.set(second, otherThread);
    const other = board().act('discord:' + alice, '151', {
      action: 'create',
      text: 'Reference art',
      channel: second,
      recordAfter: '151',
      needs: []
    });
    const ref = { channel: second, message: '190' };
    const source = (text: string, editedAt: number) => {
      const entry = { text, source: { ...ref, editedAt } };
      return board().post({ actor: 'discord:' + alice, request: 'reference-' + editedAt, input: entry, id: other.id, entry }).seq;
    };
    const remote = source('Older sketch', 1);
    const local = (await f.cli('post', task.id, 'First example')).seq;
    const details = {
      description: '🌙'.repeat(1600),
      blocks: [
        { type: 'text', text: 'First example follows' },
        { type: 'quote', source: local },
        { type: 'text', text: 'Compare this revision' },
        { type: 'quote', source: { task: other.id, seq: remote } },
        { type: 'text', text: 'End of private context' }
      ],
      sources: [local]
    };
    await Bun.write(json, JSON.stringify(details));
    const propose = (...opts: string[]) =>
      f.agent('propose', task.id, 'ordered', 'Private comparison', 'Use it', 'Decline', '--file', json, ...opts);
    await expect(propose()).rejects.toThrow('unavailable');
    const grant = await board().decisions.link(alice, agent, second, 'grant-source');
    board().decisions.notices.configure(alice, 1, null, null);
    const item = await propose();
    expect(item.sources).toHaveLength(2);
    expect((await propose()).version).toBe(1);
    await f.restart();
    f.threads.delete(second);
    f.store.db.exec('UPDATE board_notice_batches SET due=0');
    await board().decisions.notices.drain();
    expect(f.store.db.query('SELECT state FROM board_notice_batches').get()).toEqual({ state: 'skipped' });
    f.threads.set(second, otherThread);
    source('Updated sketch', 2);
    const open = async () => {
      const list = await f.cmd('inbox', alice, { view: 'open' });
      return f.request('select', alice, {
        customId: controlNamed(list, 'Open a question').custom_id,
        values: [String(item.id)]
      });
    };
    const detail = await open();
    const click = (panel: Panel, name: string, user = alice) =>
      f.request('button', user, { customId: controlNamed(panel, name).custom_id });
    const read = await click(detail, 'Read evidence');
    const next = await click(read, 'Next evidence');
    const rendered = next.embeds[0]!.description;
    expect(rendered.indexOf('First example follows')).toBeLessThan(rendered.indexOf('Compare this revision'));
    expect(rendered).toContain('Updated sketch');
    expect(rendered).toContain('/' + second + '/' + ref.message);
    expect(rendered).not.toContain('Older sketch');
    expect((await click(next, 'Question')).content).toContain('Answer goes to <#' + post + '>');
    expect((await click(detail, 'Read evidence', bob)).content).toContain('unavailable');
    f.threads.delete(second);
    expect((await f.cmd('inbox', alice, { view: 'open' })).content).not.toContain('Private comparison');
    expect(
      (await board().decisions.page(alice, { filter: 'open', sort: 'manual', direction: 'asc', page: 0 })).count
    ).toBe(0);
    expect((await click(detail, 'Read evidence')).content).toContain('unavailable');
    await expect(f.agent('decision', task.id, 'ordered')).rejects.toThrow('unavailable');
    await expect(board().decisions.answer(alice, item.id, { version: 1, selection: [0], note: '' }, 'lost-access')).rejects.toThrow('unavailable');
    f.threads.set(second, otherThread);
    const updated = { ...details, description: 'Updated description' };
    await Bun.write(json, JSON.stringify(updated));
    expect((await propose('--version', '1')).version).toBe(2);
    expect((await click(detail, 'Read evidence')).content).toContain('changed');
    board().tasks.removeMessage(second, ref.message);
    const removed = await click(await open(), 'Read evidence');
    expect(removed.embeds[0]!.description).toContain('Source unavailable');
    expect(JSON.stringify(removed)).not.toContain('Updated sketch');
    await expect(f.agent('decision', task.id, 'ordered')).rejects.toThrow('unavailable');
    const action = await f.choose(item.id, 2, 0);
    await f.submit(action, 'answer');
    await f.submit(action, 'answer-again');
    const history = await f.cli('history', task.id);
    expect(history.filter((e: HistoryEntry) => e.text === 'Use it')).toHaveLength(1);
    expect(JSON.stringify(history)).not.toContain('private context');
    board().decisions.revoke(alice, grant.grantId);
    await board().decisions.link(alice, agent, second, 'replacement-grant');
    await expect(board().decisions.inspect(alice, item.id)).rejects.toThrow('unavailable');
    expect(
      (await board().decisions.page(alice, { filter: 'archived', sort: 'latest', direction: 'desc', page: 0 })).count
    ).toBe(0);
  } finally {
    await f.close();
  }
});

test('evidence uses the combined 16,000-character and 20-source limits and refuses malformed or copied quote blocks', async () => {
  const f = fixture();
  try {
    const task = f.task();
      const { agent } = await f.agent('pair', alice, 'writer');
    await f.cmd('link-agent', alice, { agent });
    const file = join(f.dir, 'details.json');
      const entries: number[] = [];
    for (let i = 0; i < 21; i++) entries.push((await f.cli('post', task.id, 'Sample ' + i)).seq);
    const question = async (details: unknown, questionKey = 'bound') => {
      await Bun.write(file, JSON.stringify(details));
      return f.agent('propose', task.id, questionKey, 'Review samples', '--file', file);
    };
    const ref = entries[0]!;
    await Bun.write(file, JSON.stringify({ sources: entries.slice(0, 20) }));
    await expect(
      f.agent('propose', task.id, 'excess', 'Review samples', '--evidence', String(ref), '--file', file)
    ).rejects.toThrow('20 explicit evidence');
    const good = {
      description: '🌙'.repeat(12000),
      blocks: Array.from({ length: 40 }, () => ({ type: 'text', text: 'x'.repeat(100) })),
      sources: entries.slice(0, 20)
    };
    expect((await question(good)).sources).toHaveLength(20);
    await expect(question({ ...good, description: good.description + 'z' }, 'over')).rejects.toThrow('16,000');
    await expect(
      question({ sources: entries.slice(0, 20), blocks: [{ type: 'quote', source: entries[20] }] }, 'over')
    ).rejects.toThrow('20 distinct');
    await expect(question({ blocks: [...good.blocks, { type: 'quote', source: ref }] }, 'over')).rejects.toThrow();
    await expect(
      question({ blocks: [{ type: 'quote', source: ref, text: 'copied private quote' }] }, 'bad')
    ).rejects.toThrow();
    await expect(question({ blocks: [{ type: 'raw', text: 'invalid' }] }, 'bad')).rejects.toThrow();
    await expect(f.agent('decision', task.id, 'over')).rejects.toThrow('unavailable');
    await expect(f.agent('decision', task.id, 'bad')).rejects.toThrow('unavailable');
  } finally {
    await f.close();
  }
});
