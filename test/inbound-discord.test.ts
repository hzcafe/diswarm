import { expect, spyOn, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { Embed, EmbedType, Events, Message, type ClientEvents } from 'discord.js';
import sharp from 'sharp';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Bridge } from '../src/bridge.js';
import { BoardInbox } from '../src/board-inbox.js';
import { DiscordAdapter } from '../src/discord.js';
import { InputCapacityError, Store } from '../src/store.js';
import type { Config } from '../src/config.js';
import type { CodexPort } from '../src/types.js';

const mockDownload = (handler: (...args: Parameters<typeof fetch>) => Promise<Response>) => spyOn(globalThis, 'fetch').mockImplementation(Object.assign(handler, { preconnect: fetch.preconnect }));

function fixture(connected = false, dir = mkdtempSync(join(tmpdir(), 'discordex-input-')), boardForumId?: string, sessionForumId = 'parent') {
  const store = new Store(join(dir, 'state.sqlite'));
  const config: Config = { guildId: 'guild', channelId: 'parent', allowedUserIds: ['alice'], approverUserIds: ['alice'],
    autoDiscover: false, projectRoots: ['/work'], socketPath: '/unused', stateDir: dir, boardForumId, sessionForumId };
  store.saveBinding({ threadId: 't1', channelId: '100', parentThreadId: null, cwd: '/work', label: 'Project', since: 0, initialTurnId: null, checkpoint: null });
  const codex = Object.assign(new EventEmitter(), { connected, epoch: 'one', request: async () => ({}), respond: async () => {} }) as CodexPort;
  const adapter = new DiscordAdapter(config, store);
  const bridge = new Bridge(config, codex, store, adapter, () => {});
  (adapter as any).bridge = bridge;
  const replies: any[] = []; const reactions: string[] = [];
  const attachment = { name: 'image.png', contentType: 'image/png', url: 'https://cdn.discordapp.com/attachments/channel/id/image.png', size: 100 };
  const msg = { id: '101', channelId: '100', guildId: 'guild', content: '', author: { id: 'alice', username: 'Alice', bot: false },
    webhookId: null, member: null, attachments: new Map([['image', attachment]]), embeds: [] as Embed[],
    reply: async (payload: any) => { replies.push(payload); }, react: async (reaction: string) => { reactions.push(reaction); } };
  adapter.client.channels.fetch = (async () => ({ isThread: () => true, guildId: 'guild', parentId: 'parent', archived: false,
    messages: { fetch: async ({ after }: { after: string }) => new Map(after === '100' ? [['101', msg]] : []) } })) as any;
  const receive = (value = msg) => (adapter as any).receive(value) as Promise<void>;
  return { store, adapter, bridge, codex, msg, replies, reactions, receive, dir, close: async (keepFiles = false) => {
    await adapter.close(); await bridge.stop(); store.close();
    if (!keepFiles) rmSync(dir, { recursive: true, force: true });
  } };
}
const imageBytes = () => sharp({ create: { width: 10, height: 10, channels: 3, background: '#ff0000' } }).png().toBuffer();

function recordQueue(codex: CodexPort) {
  const submissions: { threadId: string; clientUserMessageId: string }[] = [];
  codex.request = (async (method: string, { threadId, clientUserMessageId }: { threadId: string; clientUserMessageId: string }) => {
    if (method === 'thread/read') return { thread: { id: threadId, cwd: '/work', status: { type: 'active' } } };
    if (method === 'thread/queue/list') return { data: submissions.filter(item => item.threadId === threadId)
      .map(item => ({ id: item.clientUserMessageId, clientUserMessageId: item.clientUserMessageId })) };
    if (method === 'thread/queue/add') {
      submissions.push({ threadId, clientUserMessageId });
      return { queuedSubmission: { id: clientUserMessageId } };
    }
    throw new Error(`Unexpected method ${method}`);
  }) as CodexPort['request'];
  return submissions;
}

const cutoverChannel = (id: string, parentId: string) => ({
  id, parentId, isThread: () => true, guildId: 'guild', archived: false, messages: { fetch: async () => new Map() }
});

test('during cutover a member talking in a forum and a linked thread reaches the legacy session only from the thread', async () => {
  const f = fixture(true, undefined, '300');
  const board = spyOn(BoardInbox.prototype, 'receive');
  const submissions = recordQueue(f.codex);
  const linked = cutoverChannel('100', 'parent'), forum = cutoverChannel('200', '300');
  f.adapter.client.channels.fetch = (async () => linked) as unknown as typeof f.adapter.client.channels.fetch;
  const say = (where: typeof linked, id: string, content: string) => {
    f.adapter.client.emit(Events.MessageCreate, { ...f.msg, id, channelId: where.id, channel: where, content,
      attachments: new Map() } as unknown as ClientEvents[Events.MessageCreate][0]);
  };
  try {
    f.adapter.connect(f.bridge);
    say(forum, '200', 'Hello! Remember aqua.');
    say(linked, '101', 'Hello! Remember white.');
    say(forum, '201', 'Which color did I choose?');
    say(linked, '102', 'Which color did I choose?');
    say(linked, '102', 'Which color did I choose?');
    await f.adapter.catchUp();
    expect(board.mock.calls.map(([m]) => m.id)).toEqual(['200', '201']);
    expect(submissions.map(m => m.clientUserMessageId)).toEqual(['101', '102']);
    expect(f.store.inputs('t1').map(m => m.id)).toEqual(['101', '102']);
    expect(f.store.byChannel('200')).toBeFalsy();
    expect(f.replies).toEqual([]);
  } finally { board.mockRestore(); await f.close(); }
});

test('forum migration waits for unread history, reuses the recovered channel and keeps follow-ups in one session', async () => {
  const f = fixture(true, undefined, '300', '300');
  const submissions = recordQueue(f.codex);
  const board = spyOn(BoardInbox.prototype, 'receive');
  const created: string[] = [], fetches: string[] = [], retired: unknown[] = [];
  const unread = { ...f.msg, id: '101', content: 'Remember aqua.', attachments: new Map() };
  const linked = {
    ...cutoverChannel('100', 'parent'),
    messages: { fetch: async () => {
      if (fetches.length === 1) throw Error('Retry the history read');
      return new Map([['101', unread]]);
    } },
    send: async () => { expect(submissions.map(m => m.clientUserMessageId)).toEqual(['101']); },
    edit: async (state: unknown) => { retired.push(state); }
  };
  const post = cutoverChannel('400', '300');
  Object.assign(f.adapter, { sessionForum: { id: '300', threads: { create: async () => {
    created.push(post.id);
    return post;
  } } } });
  f.adapter.client.channels.fetch = (async (id: string) => {
    fetches.push(id);
    return id === linked.id ? linked : post;
  }) as unknown as typeof f.adapter.client.channels.fetch;
  try {
    f.adapter.connect(f.bridge);
    await f.adapter.catchUp();
    await f.bridge.serial(async () => {});
    expect(created).toEqual([]);
    expect(f.store.byChannel('100')?.threadId).toBe('t1');
    await f.adapter.catchUp();
    expect(fetches).toEqual(['100', '100']);
    expect(created).toEqual(['400']);
    expect(retired).toEqual([{ archived: true, locked: true }]);
    expect(f.store.byChannel('100')).toBeUndefined();
    expect(f.store.byChannel('400')?.threadId).toBe('t1');
    const recovered = f.adapter.catchUp();
    const followup = { ...unread, id: '401', channelId: post.id, channel: post, content: 'Which color?' };
    for (let i = 0; i < 2; i++)
      f.adapter.client.emit(Events.MessageCreate, followup as unknown as ClientEvents[Events.MessageCreate][0]);
    await recovered;
    expect(created).toEqual(['400']);
    expect(submissions.map(m => [m.threadId, m.clientUserMessageId])).toEqual([['t1', '101'], ['t1', '401']]);
    expect(board).not.toHaveBeenCalled();
  } finally { board.mockRestore(); await f.close(); }
});

test('image-only messages preserve ordering, deduplicate downloads, and never hold the approval queue', async () => {
  const f = fixture(); const bytes = await imageBytes();
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  const download = mockDownload(async () => { await ready; return new Response(new Uint8Array(bytes)); });
  try {
    await f.receive({ ...f.msg, author: { ...f.msg.author, id: 'outsider' } });
    await f.receive({ ...f.msg, channelId: 'unbound' });
    expect(download).not.toHaveBeenCalled();
    const first = f.receive(); const duplicate = f.receive(); const recovery = f.adapter.catchUp();
    const text = f.receive({ ...f.msg, id: '102', content: 'Look at that image', attachments: new Map() });
    expect(await f.bridge.serial(async () => 'approval can proceed')).toBe('approval can proceed');
    expect(f.store.inputs().map(row => [row.id, row.state])).toEqual([['101', 'preparing'], ['102', 'preparing']]);
    release(); await Promise.all([first, duplicate, recovery, text]);
    expect(download).toHaveBeenCalledTimes(1); expect(f.replies).toHaveLength(0);
    expect(f.store.inputs().map(i => i.id)).toEqual(['101', '102']);
    expect(JSON.parse(f.store.inputs()[0]!.images)[0].url).toStartWith('data:image/png;base64,');
    expect(f.store.inputs()[0]!.text).toContain('Image 1: "image.png"');
    expect(f.reactions).toEqual(['📥', '📥']);
    await f.receive(); expect(download).toHaveBeenCalledTimes(1);
    expect(f.store.outgoing()).toHaveLength(0);
  } finally { release(); await f.close(); download.mockRestore(); }
});

test('a delayed upload holds only its own thread and recovery edits the original status notice', async () => {
  const f = fixture(true); const bytes = await imageBytes(); let unavailable = true;
  const submissions = recordQueue(f.codex);
  const download = mockDownload(async () => new Response(unavailable ? '' : new Uint8Array(bytes), { status: unavailable ? 503 : 200 }));
  try {
    await f.adapter.catchUp();
    const deadline = f.store.input('101')!.retryUntil;
    expect(deadline).toBeGreaterThan(Date.now());
    await f.adapter.catchUp();
    expect(f.store.input('101')!.retryUntil).toBe(deadline);
    expect(f.store.getMeta('inbox-cursor:100')).toBe('101');
    expect(f.store.input('101')!.state).toBe('preparing');
    expect(f.store.outgoing()).toHaveLength(1);
    expect(f.store.outgoing()[0]!.payload).toContain('retry automatically'); expect(f.replies).toHaveLength(0);
    f.store.delivered(f.store.outgoing()[0]!, 'status-message');
    const text = { ...f.msg, id: '102', content: 'Continue', attachments: new Map() };
    await f.receive(text);
    expect(f.store.input('102')!.state).toBe('new');
    expect(submissions).toEqual([]);
    f.store.saveBinding({ ...f.store.binding('t1')!, threadId: 't2', channelId: '200' });
    await f.receive({ ...text, id: '201', channelId: '200' });
    expect(submissions.map(item => item.clientUserMessageId)).toEqual(['201']);
    unavailable = false; await f.adapter.catchUp();
    await f.receive(); await f.adapter.catchUp();
    expect(submissions.map(item => item.clientUserMessageId)).toEqual(['201', '101', '102']);
    expect(f.store.input('101')!.source).toBeNull();
    expect(f.store.outgoing()).toHaveLength(1); expect(f.store.outgoing()[0]!.payload).toContain('message is saved for Codex');
    expect(f.store.outgoing()[0]!.message).toBe('status-message');
  } finally { await f.close(); download.mockRestore(); }
});

test('an expired upload survives restart without history, forwards its caption and cached sibling, and releases later input', async () => {
  let f = fixture(true);
  const image = { ...f.msg.attachments.get('image')! };
  f.msg.content = 'Compare these';
  f.msg.attachments.set('second', { ...image, name: 'second.png', url: image.url.replace('image.png', 'second.png') });
  const bytes = await imageBytes();
  const download = mockDownload(async url => String(url).endsWith('second.png')
    ? new Response(new Uint8Array(bytes)) : new Response('', { status: 503 }));
  try {
    await f.adapter.catchUp();
    await f.receive({ ...f.msg, id: '102', content: 'Later', attachments: new Map() });
    expect(download).toHaveBeenCalledTimes(2);
    f.store.delivered(f.store.outgoing()[0]!, 'status-message');
    f.store.db.query('UPDATE inputs SET retryUntil = ? WHERE id = ?').run(Date.now() - 1, '101');
    const dir = f.dir;
    await f.close(true);
    f = fixture(true, dir);
    const submissions = recordQueue(f.codex);
    await f.adapter.catchUp(); await f.adapter.catchUp();
    expect(submissions.map(item => item.clientUserMessageId)).toEqual(['101', '102']);
    expect(download).toHaveBeenCalledTimes(2);
    const first = f.store.input('101')!;
    expect(first.text).toContain('Compare these');
    expect(first.text).toContain('"image.png": attachment unavailable');
    expect(first.text).toContain('Original "second.png"');
    expect(JSON.parse(first.images)).toHaveLength(1);
    expect(f.store.outgoing()).toHaveLength(1);
    expect(f.store.outgoing()[0]!.message).toBe('status-message');
    expect(f.store.outgoing()[0]!.payload).toContain('download retry window');
  } finally { await f.close(); download.mockRestore(); }
});

test('a permanent rejection forwards the filename immediately, including for a captionless upload', async () => {
  const f = fixture(true); const submissions = recordQueue(f.codex);
  const download = mockDownload(async () => new Response('', { status: 404 }));
  try {
    await f.receive();
    expect(submissions.map(item => item.clientUserMessageId)).toEqual(['101']);
    expect(f.store.input('101')!.text).toContain('"image.png": download unavailable (HTTP 404)');
    expect(f.store.input('101')!.retryUntil).toBeNull();
    expect(f.store.outgoing()).toHaveLength(1);
    expect(f.store.outgoing()[0]!.payload).toContain('HTTP 404');
  } finally { await f.close(); download.mockRestore(); }
});

test.each([false, true])('a real message with links and a GIF embed processes only its explicit upload (present = %s)', async withUpload => {
  const f = fixture(true); const bytes = await imageBytes();
  const link = 'https://klipy.com/gifs/firefly-hsr-10';
  const proxy = 'https://images-ext-1.discordapp.net/external/hash/https/static.klipy.com/preview.webp';
  const uploadedURL = 'https://cdn.discordapp.com/attachments/c/i/uploaded.png';
  const pastedURL = 'https://cdn.discordapp.com/attachments/c/i/pasted.gif';
  const content = `${link} ${pastedURL} <:emoji:123>`;
  const msg = Reflect.construct(Message, [f.adapter.client, {
    id: '101', channel_id: '100', guild_id: 'guild', type: 0, content,
    author: { id: 'alice', username: 'Alice', discriminator: '0', avatar: null, bot: false },
    timestamp: '2026-11-17T19:36:38.258000+00:00', mentions: [], attachments: withUpload ? [{ id: '123', filename: 'uploaded.png', url: uploadedURL, proxy_url: uploadedURL, size: bytes.length, content_type: 'image/png' }] : [],
    embeds: [{ type: EmbedType.GIFV, url: link, title: 'Firefly HSR Happy Birthday Greeting',
      provider: { name: 'Klipy', url: 'https://klipy.com' },
      thumbnail: { url: 'https://static.klipy.com/preview.webp', proxy_url: proxy, width: 320, height: 220 },
      video: { url: 'https://static.klipy.com/clip.mp4', width: 320, height: 220 } }],
  }]) as Message;
  msg.react = async () => ({} as any);
  const submissions: any[] = [];
  f.codex.request = (async (method: string, params: any) => {
    if (method === 'thread/read') return { thread: { id: 't1', cwd: '/work', canAcceptDirectInput: true, status: { type: 'active' } } };
    if (method === 'thread/queue/list') return { data: submissions.map(p => ({ id: 'q1', clientUserMessageId: p.clientUserMessageId })) };
    if (method === 'thread/queue/add') { submissions.push(params); return { queuedSubmission: { id: 'q1' } }; }
    throw new Error(`Unexpected method ${method}`);
  }) as CodexPort['request'];
  const download = mockDownload(async () => new Response(new Uint8Array(bytes)));
  try {
    expect(msg.embeds[0]).toBeInstanceOf(Embed);
    expect(msg.embeds[0]!.data.type).toBe(EmbedType.GIFV);
    await Promise.all([(f.adapter as any).receive(msg), (f.adapter as any).receive(msg)]);
    expect(download.mock.calls.map(([url]) => url)).toEqual(withUpload ? [uploadedURL] : []);
    expect(submissions).toHaveLength(1);
    const input = submissions[0].input;
    expect(submissions[0].clientUserMessageId).toBe('101');
    expect(input).toHaveLength(withUpload ? 2 : 1);
    expect(input[0].text).toContain(content);
    expect(input[0].text).not.toContain('https://static.klipy.com/clip.mp4');
    if (withUpload) {
      expect(input[0].text).toContain('Original "uploaded.png"');
      expect(input[1].url).toStartWith('data:image/png;base64,');
    } else {
      expect(input[0].text).toBe(`[Discord: Alice; user ID: alice]\n${content}`);
      expect(f.store.db.query('SELECT count(*) AS n FROM inbound_media_refs').get()).toEqual({ n: 0 });
    }
  } finally { await f.close(); download.mockRestore(); }
});

test('a provider link without media metadata forwards immediately without sleeping or refreshing', async () => {
  const f = fixture();
  f.msg.content = 'https://klipy.com/gifs/firefly-hsr-10'; f.msg.attachments.clear();
  (f.msg as any).fetch = async () => { throw new Error('Must not refresh'); };
  const sleep = spyOn(Bun, 'sleep').mockImplementation((() => { throw new Error('Must not sleep'); }) as typeof Bun.sleep);
  const download = mockDownload(async () => { throw new Error('Must not fetch the webpage'); });
  try {
    await f.receive();
    expect(f.store.inputs()[0]!.text).toContain(f.msg.content);
    expect(download).not.toHaveBeenCalled(); expect(sleep).not.toHaveBeenCalled();
  } finally { sleep.mockRestore(); await f.close(); download.mockRestore(); }
});

test('an embed without message text or attachments never becomes a Codex input', async () => {
  const f = fixture();
  f.msg.attachments.clear();
  f.msg.embeds.push(Reflect.construct(Embed, [{
    type: EmbedType.Image, image: { url: 'https://cdn.discordapp.com/attachments/c/i/photo.png' },
  }]));
  const download = mockDownload(async () => { throw new Error('An embed must not be downloaded'); });
  try {
    await f.receive();
    expect(download).not.toHaveBeenCalled();
    expect(f.store.inputs()).toHaveLength(0);
    expect(f.replies[0].content).toBe('This message has no text or file attachment to forward.');
  } finally { await f.close(); download.mockRestore(); }
});

test('unsupported attachments retain the text and link with a visible notice; custom emoji markup is unchanged', async () => {
  const f = fixture();
  f.msg.content = '<:emoji_3:1558710884912603166> Read this';
  f.msg.attachments.set('image', { ...f.msg.attachments.get('image')!, name: 'report.pdf', contentType: 'application/pdf' });
  const download = mockDownload(async () => { throw new Error('Do not download'); });
  try {
    await f.receive();
    expect(download).not.toHaveBeenCalled(); expect(f.store.inputs()[0]!.text).toContain(f.msg.content);
    expect(f.store.inputs()[0]!.text).toContain('Source: https://cdn.discordapp.com/');
    expect(f.store.outgoing()[0]!.payload).toContain('report.pdf'); expect(f.reactions).toEqual(['⚠️']);
  } finally { await f.close(); download.mockRestore(); }
});

test('shutdown waits for an in-flight image snapshot before the store can close', async () => {
  const f = fixture(); const bytes = await imageBytes(); let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  const download = mockDownload(async () => { await ready; return new Response(new Uint8Array(bytes)); });
  try {
    const receipt = f.receive();
    const closing = f.adapter.close(); let closed = false; void closing.then(() => { closed = true; });
    await Bun.sleep(5); expect(closed).toBe(false);
    release(); await Promise.all([receipt, closing]);
    expect(f.store.inputs()).toHaveLength(1); expect(closed).toBe(true);
    await f.receive({ ...f.msg, id: '102' }); expect(download).toHaveBeenCalledTimes(1);
  } finally { release(); await f.close(); download.mockRestore(); }
});

test('a saved original still submits when the optional preview inbox is full', async () => {
  const f = fixture(); const bytes = await imageBytes();
  const add = f.store.addInput.bind(f.store);
  const admission = spyOn(f.store, 'addInput').mockImplementation((id, threadId, text, images = []) => {
    if (images.length) throw new InputCapacityError();
    return add(id, threadId, text, images);
  });
  const download = mockDownload(async () => new Response(new Uint8Array(bytes)));
  try {
    await f.receive();
    expect(f.store.inputs()).toHaveLength(1); expect(f.store.inputs()[0]!.images).toBe('[]');
    expect(f.store.inputs()[0]!.text).toContain('Original "image.png":');
    expect(f.store.inputs()[0]!.text).toContain('preview storage is full');
    expect(f.store.inputs()[0]!.text).not.toContain('Image 1:');
  } finally { admission.mockRestore(); await f.close(); download.mockRestore(); }
});

test('history recovery is isolated per channel and buffered arrivals keep order throughout the drain', async () => {
  const f = fixture();
  f.store.saveBinding({ ...f.store.binding('t1')!, threadId: 't2', channelId: '200' });
  let releaseHistory!: () => void; const history = new Promise<void>(resolve => { releaseHistory = resolve; });
  let startedFirst!: () => void; const first = new Promise<void>(resolve => { startedFirst = resolve; });
  let releaseFirst!: () => void; const blockedFirst = new Promise<void>(resolve => { releaseFirst = resolve; });
  const submit = f.bridge.submit.bind(f.bridge);
  const submissions = spyOn(f.bridge, 'submit').mockImplementation(async (...args) => {
    if (args[1] === '101') { startedFirst(); await blockedFirst; }
    return submit(...args);
  });
  f.adapter.client.channels.fetch = (async (id: string) => ({ isThread: () => true, guildId: 'guild', parentId: 'parent', archived: false,
    messages: { fetch: async () => { if (id === '100') await history; return new Map(); } } })) as any;
  let fastReceived!: () => void; const fast = new Promise<void>(resolve => { fastReceived = resolve; });
  const msg = (id: string, channelId = '100') => ({ ...f.msg, id, channelId, content: `Message ${id}`, attachments: new Map(),
    react: async () => { if (channelId === '200') fastReceived(); } });
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    f.adapter.connect(f.bridge);
    f.adapter.client.emit(Events.MessageCreate, msg('201', '200') as any);
    f.adapter.client.emit(Events.MessageCreate, msg('101') as any);
    f.adapter.client.emit(Events.MessageCreate, msg('102') as any);
    await Promise.race([fast, new Promise((_, reject) => { deadline = setTimeout(() => reject(new Error('Unrelated channel was blocked by history recovery')), 1000); })]);
    clearTimeout(deadline);
    expect(f.store.hasInput('201')).toBe(true); expect(f.store.hasInput('101')).toBe(false);
    releaseHistory(); await first;
    f.adapter.client.emit(Events.MessageCreate, msg('103') as any);
    releaseFirst(); await f.adapter.catchUp();
    expect(f.store.inputs('t1').map(input => input.id)).toEqual(['101', '102', '103']);
  } finally { clearTimeout(deadline); releaseHistory(); releaseFirst(); await f.close(); submissions.mockRestore(); }
});
