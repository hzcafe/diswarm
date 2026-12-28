#!/usr/bin/env bun
import { existsSync } from 'node:fs';
import { configPath, discordToken, registryPath } from './install.js';
import type { Page } from './types.js';
import type { Config } from './config.js';
import { withDeadline } from './deadline.js';
import { bridgeRunner } from './runner.js';

async function doctorConfig() {
  const { readConfig, defaultSocket } = await import('./config.js');
  const path = configPath();
  const config = existsSync(path) ? await readConfig(path) : undefined;
  const harnesses = config?.harnesses;
  return { config, claude: harnesses?.claudeSdk ? 'enabled' : 'disabled', codexDisabled: harnesses?.codex?.enabled === false,
    socket: config?.socketPath ?? defaultSocket() };
}

async function doctor(): Promise<void> {
  const { config, claude, codexDisabled, socket } = await doctorConfig();
  if (codexDisabled) {
    console.log(JSON.stringify({ codex: 'disabled', claude, discordTokenConfigured: Boolean(discordToken()) }, null, 2)); return;
  }
  const { CodexClient } = await import('./codex.js');
  const codex = new CodexClient(socket, 5000);
  const ready = new Promise<void>(resolve => codex.once('ready', resolve));
  try {
    codex.start();
    await withDeadline(ready, 7000, 'Could not connect to Codex. Run: codex app-server daemon start');
    const result = await codex.request<Page<string>>('thread/loaded/list', {});
    console.log(JSON.stringify({ bun: Bun.version, socket: codex.socketPath, codex: 'connected',
      claude, loadedSessions: result.data.length, moreSessions: Boolean(result.nextCursor), config: Boolean(config), discordTokenConfigured: Boolean(discordToken()) }, null, 2));
  } catch (error) {
    console.log(JSON.stringify({ socket: codex.socketPath, codex: 'unavailable',
      reason: error instanceof Error ? error.message : String(error), claude, discordTokenConfigured: Boolean(discordToken()) }, null, 2));
    process.exitCode = 1;
  } finally { codex.stop(); }
}

async function start(): Promise<void> {
  const { readConfig, defaultSocket } = await import('./config.js');
  const config = await readConfig();
  const token = discordToken();
  if (!token) throw new Error('Set DISWARM_DISCORD_TOKEN in .env or the environment');
  const { CodexClient } = await import('./codex.js');
  const { Store } = await import('./store.js');
  const { Bridge } = await import('./bridge.js');
  const { DiscordAdapter } = await import('./discord.js');
  const store = new Store(registryPath(config.stateDir), JSON.stringify([config.guildId, config.channelId, config.socketPath]));
  const codex = new CodexClient(config.socketPath);
  const discord = new DiscordAdapter(config, store);
  const bridge = new Bridge({ config, codex, store, chat: discord });
  const codexEnabled = config.harnesses?.codex?.enabled !== false;
  const runner = bridgeRunner({ codex: { start: () => { if (codexEnabled) codex.start(); }, stop: () => codex.stop() }, discord, bridge, store, prepare: async () => {
    if (codexEnabled && !existsSync(config.socketPath) && config.socketPath === defaultSocket()) {
      const daemon = Bun.spawn(['codex', 'app-server', 'daemon', 'start'], { stdout: 'inherit', stderr: 'inherit' });
      if (await daemon.exited !== 0) throw new Error('Could not start the shared Codex daemon');
    }
  }, connect: () => discord.connect(bridge) });
  const stop = () => { void runner.stop().catch(error => { console.error(error); process.exitCode = 1; }); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    await runner.start(token);
    codex.on('diagnostic', text => console.error(`Codex: ${text}`));
    codex.on('ready', () => console.log('Diswarm connected to Discord and the shared Codex daemon'));
  } catch (error) {
    try { await runner.stop(); } catch (cleanupError) { console.error(cleanupError); }
    throw error;
  }
}

type BoardConfig = Config & { boardForumId: string };

function print(value: unknown) {
  console.log(JSON.stringify(value, null, 2));
}

function argAt(index: number) {
  const value = Bun.argv[index];
  if (value === undefined) throw new Error(`Missing command argument ${index}`);
  return value;
}

async function boardHelp() {
  const { boardUsage, boardRunUsage, connectUsage } = await import('./board-usage.js');
  console.log(boardUsage + '\n' + boardRunUsage + '\n' + connectUsage);
}

async function stageTasks() {
  if (Bun.argv.length!==7) throw new Error('Use diswarm board stage-tasks BACKUP_STATE_DIRECTORY FORUM_ID OUTPUT_DIRECTORY.');
  const {stageBoardTasks}=await import('./board-task-stage.js');
  print(await stageBoardTasks(argAt(4),argAt(5),argAt(6)));
}

async function recoverTaskDelta() {
  if(![8,9].includes(Bun.argv.length)) throw new Error('Use diswarm board recover-task-delta STOPPED_BRIDGE_STATE PARKED_STAGE STOPPED_NATIVE_DIRECTORY OUTPUT_DIRECTORY [PUBLICATION_RECEIPTS].');
  const {recoverBoardTasks}=await import('./board-task-recovery.js');
  print(await recoverBoardTasks({ backup: argAt(4), stage: argAt(5), changed: argAt(6), output: argAt(7), receiptFile: Bun.argv[8] }));
}

async function verifyNotes() {
  if (Bun.argv.length!==5) throw new Error('Use diswarm board verify-notes-backup BACKUP_STATE_DIRECTORY.');
  const {verifyNotesBackup}=await import('./board-notes-backup.js');
  print(await verifyNotesBackup(argAt(4)));
}

async function prepareHistoryCommand(config: BoardConfig) {
  if (!config.boardSpaces || Bun.argv.length !== 5)
    {throw new Error('Enable boardSpaces and use diswarm board prepare-history CHANNEL.zip.');}
  const { prepareHistory } = await import('./msgboard-bundle.js');
  print(await prepareHistory(config.stateDir, config.boardForumId, argAt(4)));
}

async function unparkSource(config: BoardConfig, target: string) {
  const { Database } = await import('bun:sqlite');
  const { releaseWriter } = await import('./board-writer-park.js');
  const db = new Database(registryPath(config.stateDir), { readwrite: true, strict: true });
  try {
    db.exec('PRAGMA busy_timeout=5000');
    print(releaseWriter(db, config.boardForumId, target));
  }
  finally { db.close(); }
}

async function checkCutover(config: BoardConfig, action: string, target: string) {
  const generation = Bun.argv[5];
  const { checkTaskCutover } = await import('./board-task-cutover.js');
  if (generation !== undefined && !/^\d+$/.test(generation)) throw new Error('Supply the displayed writer generation.');
  const result = await checkTaskCutover(config.stateDir, config.boardForumId, target, generation === undefined ? undefined : Number(generation));
  print(result);
  if (action === 'park-source' ? !result.parked : !result.ready) process.exitCode = 2;
}

const cutoverActions = new Set(['stage-current', 'cutover-check', 'park-source', 'unpark-source', 'activate-native']);

async function cutoverCommand(config: BoardConfig, action: string) {
  const target = Bun.argv[4];
  if (!target || Bun.argv.length !== (action === 'park-source' || action === 'activate-native' ? 6 : 5))
    {throw new Error('Use board stage-current OUTPUT | cutover-check PARKED_STAGE | park-source PARKED_STAGE GENERATION | unpark-source TICKET | activate-native PARKED_STAGE TICKET.');}
  if (action === 'stage-current') {
    const { stageBoardTasks } = await import('./board-task-stage.js');
    print(await stageBoardTasks(config.stateDir, config.boardForumId, target, 'live'));
  } else if (action === 'activate-native') {
    const { activateTaskWriter } = await import('./board-task-cutover.js');
    print(await activateTaskWriter(config.stateDir, config.boardForumId, target, argAt(5)));
  } else if (action === 'unpark-source') await unparkSource(config, target);
  else await checkCutover(config, action, target);
}

async function configuredBoard(sub: string) {
  const { readConfig } = await import('./config.js');
  const config = await readConfig();
  const { boardForumId } = config;
  if (!boardForumId) throw new Error('Configure boardForumId to enable the task board');
  const board = { ...config, boardForumId };
  if (sub === 'prepare-history') await prepareHistoryCommand(board);
  else if (cutoverActions.has(sub)) await cutoverCommand(board, sub);
  else if (sub === 'run') {
    const { runBoardWorker } = await import('./board-worker.js');
    process.exitCode = await runBoardWorker(config.stateDir, Bun.argv.slice(4));
  } else if (sub === 'connect') {
    const { runBoardConnection } = await import('./board-connect.js');
    process.exitCode = await runBoardConnection(config.stateDir, Bun.argv.slice(4));
  } else {
    const { boardCli } = await import('./board-service.js');
    console.log(await boardCli(config.stateDir, Bun.argv.slice(3)));
  }
}

const offlineBoardCommands = new Map<string, () => Promise<void>>([
  ['stage-tasks', stageTasks], ['recover-task-delta', recoverTaskDelta], ['verify-notes-backup', verifyNotes]
]);

async function boardCommand() {
  const sub = Bun.argv[3];
  if (sub === undefined) return boardHelp();
  const offline = offlineBoardCommands.get(sub);
  return offline ? offline() : configuredBoard(sub);
}

async function claudeHost() {
  const { runClaudeHost } = await import('./claude-host.js');
  await runClaudeHost();
}

async function agent() {
  const { forumCli } = await import('./forum-cli.js');
  console.log(await forumCli(Bun.argv.slice(3)));
}

const help = 'Diswarm · run coding agent swarms on Discord\n\ndiswarm agent   Coordinate directly through a Discord forum\ndiswarm start   Run the Discord bridge\ndiswarm doctor  Check the local Codex connection without sending messages\ndiswarm board   Work with local board tasks\ndiswarm claude-host  Run Claude sessions so their turns outlive a bridge restart\n\nCopy diswarm.config.example.json and .env.example to configure. See README.md.';
const commands = new Map<string, () => Promise<void>>([['doctor', doctor], ['start', start], ['agent', agent], ['board', boardCommand], ['claude-host', claudeHost]]);

const command = Bun.argv[2] ?? 'help';
try {
  const run = commands.get(command);
  if (run) await run();
  else console.log(help);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1;
}
