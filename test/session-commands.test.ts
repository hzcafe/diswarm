import { expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { ApplicationCommandOptionType, ChannelType, Events, MessageFlags, type Client, type Interaction, type SlashCommandBuilder } from 'discord.js';
import { Bridge } from '../src/bridge.js';
import { defaultArtifacts, type Config } from '../src/config.js';
import { diswarmCommand } from '../src/discord-commands.js';
import { DiscordAdapter } from '../src/discord.js';
import { Store } from '../src/store.js';
import type { CodexPort, Thread } from '../src/types.js';

function configuration(autoDiscover: boolean): Config {
  return { guildId: 'guild', channelId: 'index', sessionForumId: '300000000000000001', allowedUserIds: ['alice'], approverUserIds: [],
    autoDiscover, projectRoots: ['/work'], socketPath: '/unused', stateDir: '/unused' };
}

for (const autoDiscover of [true, false]) {
  test(`session command registration with autoDiscover=${autoDiscover}`, async () => {
    const store = new Store(':memory:');
    const adapter = new DiscordAdapter(configuration(autoDiscover), store);
    const registered: Array<ReturnType<SlashCommandBuilder['toJSON']>> = [];
    adapter.client.login = async () => {
      adapter.client.emit(Events.ClientReady, adapter.client as Client<true>);
      return 'test-token';
    };
    adapter.client.channels.fetch = (async (channel: string) => channel === '300000000000000001'
      ? { type: ChannelType.GuildForum, guildId: 'guild', flags: { has: () => false } } : ({
      type: ChannelType.GuildText, guildId: 'guild', guild: {
        commands: {
          fetch: async () => autoDiscover ? [] : [{ id: 'existing-command', type: 1, name: 'codex' }],
          create: async (command: SlashCommandBuilder) => { expect(autoDiscover).toBe(true); registered.push(command.toJSON()); },
          edit: async (id: string, command: ReturnType<SlashCommandBuilder['toJSON']>) => {
            expect(id).toBe('existing-command'); registered.push(command);
          }
        },
      },
    })) as unknown as typeof adapter.client.channels.fetch;
    try {
      await adapter.login('test-token');
      expect(registered).toHaveLength(1);
      expect(registered[0]!.name).toBe('diswarm');
      const commands = registered[0]!.options ?? [];
      expect(commands.map(command => command.name).toSorted()).toEqual(['goal', 'mode', 'model', 'sessions', 'status', 'steer', 'stop', 'usage']);
      const mode = commands.find(command => command.name === 'mode');
      if (mode?.type !== ApplicationCommandOptionType.Subcommand) throw new Error('Missing mode command');
      expect(mode.options?.[0]?.required ?? false).toBe(false);
      const sessions = commands.find(command => command.name === 'sessions');
      if (sessions?.type !== ApplicationCommandOptionType.Subcommand) throw new Error('Missing sessions command');
      expect(sessions.options).toHaveLength(1);
      const link = sessions.options![0]!;
      expect(link.name).toBe('link');
      expect(link.type).toBe(ApplicationCommandOptionType.String);
      expect(link.required ?? false).toBe(false);
      expect('autocomplete' in link && link.autocomplete === true).toBe(false);
    } finally { await adapter.close(); store.close(); }
  });
}

test('retained runs and recovered member files remain reachable through their original forum commands', () => {
  const store = new Store(':memory:');
  const config = { ...configuration(false), boardForumId: 'forum' };
  function routes(settings: Config = config) {
    return (diswarmCommand(settings, store.db).toJSON().options ?? []).flatMap(group =>
      group.type === ApplicationCommandOptionType.SubcommandGroup
        ? group.options?.map(command => group.name + '/' + command.name) ?? [] : []);
  }
  try {
    expect(routes()).not.toContain('run/status');
    expect(routes()).not.toContain('board/recovered-file');
    store.db.exec(`CREATE TABLE board_runs(id TEXT);
      CREATE TABLE board_native_files(forum TEXT, owner TEXT);
      INSERT INTO board_native_files VALUES('other', 'discord:member'), ('forum', 'agent:worker');`);
    expect(routes()).toContain('run/status');
    expect(routes()).not.toContain('board/recovered-file');
    store.db.exec("INSERT INTO board_native_files VALUES('forum','discord:member')");
    expect(routes()).toContain('board/recovered-file');
    expect(routes({ ...config, artifacts: { ...defaultArtifacts, enabled: false } })).not.toContain('board/recovered-file');
    expect(routes(configuration(false))).toEqual([]);
  } finally { store.close(); }
});

function sessionCommands() {
  const config = configuration(false);
  const store = new Store(':memory:');
  const adapter = new DiscordAdapter(config, store);
  const methods: Array<{ method: string; threadId?: string }> = [];
  const loaded = ['linked', 'unlinked', 'temporary', 'outside'];
  const codex = Object.assign(new EventEmitter(), { connected: true, epoch: 'one',
    request: async (method: string, params: { threadId?: string }) => {
      methods.push({ method, threadId: params.threadId });
      if (method === 'thread/loaded/list') return { data: loaded, nextCursor: null };
      const id = params.threadId!;
      const thread: Thread = { id, cwd: id === 'outside' ? '/private' : '/work', name: id,
        status: { type: 'idle' }, ephemeral: id === 'temporary' };
      if (method === 'thread/read' || method === 'thread/resume') return { thread };
      if (method === 'thread/turns/list') return { data: [], nextCursor: null };
      throw new Error(`Unexpected Codex method ${method}`);
    }, respond: async () => {} }) as CodexPort;
  const created: string[] = [];
  const bridge = new Bridge({ config, codex, store, chat: { checkThread: async () => {},
    createThread: async thread => { created.push(thread.id); return '456'; },
    edit: async () => {}, send: async () => 'message' } });
  adapter.connect(bridge);
  store.saveBinding({ threadId: 'linked', channelId: '123', cwd: '/work', label: 'Linked', parentThreadId: null,
    initialTurnId: null, checkpoint: null });
  async function run(subcommand: string, options: Record<string, string> = {}) {
    let flags: number | undefined;
    const response = new Promise<string>((resolve, reject) => {
      const interaction = { commandName: 'diswarm', guildId: 'guild', channelId: 'index', user: { id: 'alice' },
        isChatInputCommand: () => true, isButton: () => false, isModalSubmit: () => false,
        options: { getSubcommand: () => subcommand, getString: (name: string) => options[name] ?? null, getBoolean: () => null },
        deferred: false, replied: false,
        deferReply: async (payload: { flags: number }) => { flags = payload.flags; interaction.deferred = true; },
        editReply: async (payload: unknown) => { resolve(JSON.stringify(payload)); },
        reply: async (payload: { content: string; flags: number }) => { flags = payload.flags; resolve(payload.content); },
      };
      if (!adapter.client.emit(Events.InteractionCreate, interaction as unknown as Interaction)) reject(new Error('Missing interaction listener'));
    });
    const text = await response;
    expect(flags).toBe(MessageFlags.Ephemeral);
    return text;
  }
  return { store, methods, created, run, close: async () => { await adapter.close(); await bridge.stop(); store.close(); } };
}

test('sessions lists eligible loaded sessions privately without creating or resuming a thread', async () => {
  const f = sessionCommands();
  try {
    const response = await f.run('sessions');
    expect(response).toContain('<#123>');
    expect(response).toContain('`unlinked`');
    expect(response).not.toContain('temporary');
    expect(response).not.toContain('outside');
    expect(f.methods.map(call => call.method)).toEqual(['thread/loaded/list', ...Array(4).fill('thread/read')]);
    expect(f.created).toEqual([]);
    expect(f.store.bindings()).toHaveLength(1);
  } finally { await f.close(); }
});

test('sessions link accepts a known persistent ID outside the loaded list', async () => {
  const f = sessionCommands();
  try {
    expect(await f.run('sessions', { link: 'unloaded' })).toContain('<#456>');
    expect(f.methods).toContainEqual({ method: 'thread/resume', threadId: 'unloaded' });
    expect(f.methods.some(call => call.method === 'thread/loaded/list')).toBe(false);
    expect(f.created).toEqual(['unloaded']);
    expect(f.store.binding('unloaded')?.channelId).toBe('456');
  } finally { await f.close(); }
});

test('status is explicit and stale subcommands report removal without performing any action', async () => {
  const f = sessionCommands();
  try {
    expect(await f.run('status')).toContain('connected');
    for (const name of ['attach', 'retry', 'unrecognized']) {
      expect(await f.run(name, { id: 'unloaded' })).toMatch(/no longer available/i);
    }
    expect(f.methods).toEqual([]);
    expect(f.created).toEqual([]);
    expect(f.store.bindings()).toHaveLength(1);
  } finally { await f.close(); }
});
