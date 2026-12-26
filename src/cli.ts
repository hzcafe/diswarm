#!/usr/bin/env bun
import { existsSync } from 'node:fs';
import { configPath, discordToken, registryPath } from './install.js';
import type { Page } from './types.js';
import { withDeadline } from './deadline.js';
import { bridgeRunner } from './runner.js';

async function doctor(): Promise<void> {
  const { readConfig, defaultSocket } = await import('./config.js');
  const path = configPath();
  const config = existsSync(path) ? await readConfig(path) : undefined;
  const claude = config?.harnesses?.claudeSdk ? 'enabled' : 'disabled';
  if (config?.harnesses?.codex?.enabled === false) {
    console.log(JSON.stringify({ codex: 'disabled', claude, discordTokenConfigured: Boolean(discordToken()) }, null, 2)); return;
  }
  const { CodexClient } = await import('./codex.js');
  const codex = new CodexClient(config?.socketPath ?? defaultSocket(), 5000);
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
  const runner = bridgeRunner({ start: () => { if (codexEnabled) codex.start(); }, stop: () => codex.stop() }, discord, bridge, store, async () => {
    if (codexEnabled && !existsSync(config.socketPath) && config.socketPath === defaultSocket()) {
      const daemon = Bun.spawn(['codex', 'app-server', 'daemon', 'start'], { stdout: 'inherit', stderr: 'inherit' });
      if (await daemon.exited !== 0) throw new Error('Could not start the shared Codex daemon');
    }
  }, () => discord.connect(bridge));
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

const command = Bun.argv[2] ?? 'help';
try {
  if (command === 'doctor') await doctor();
  else if (command === 'start') await start();
  else if (command === 'agent') {
    const { forumCli } = await import('./forum-cli.js');
    console.log(await forumCli(Bun.argv.slice(3)));
  }
  else if (command === 'board') {
    if (Bun.argv.length === 3) {
      const { boardUsage, boardRunUsage, connectUsage } = await import('./board-usage.js');
      console.log(boardUsage + '\n' + boardRunUsage + '\n' + connectUsage);
    } else if (Bun.argv[3]==='stage-tasks') {
      if (Bun.argv.length!==7) throw new Error('Use diswarm board stage-tasks BACKUP_STATE_DIRECTORY FORUM_ID OUTPUT_DIRECTORY.');
      const {stageBoardTasks}=await import('./board-task-stage.js');
      console.log(JSON.stringify(await stageBoardTasks(Bun.argv[4]!,Bun.argv[5]!,Bun.argv[6]!),null,2));
    } else if (Bun.argv[3]==='recover-task-delta') {
      if(![8,9].includes(Bun.argv.length)) throw new Error('Use diswarm board recover-task-delta STOPPED_BRIDGE_STATE PARKED_STAGE STOPPED_NATIVE_DIRECTORY OUTPUT_DIRECTORY [PUBLICATION_RECEIPTS].');
      const {recoverBoardTasks}=await import('./board-task-recovery.js');
      console.log(JSON.stringify(await recoverBoardTasks({ backup: Bun.argv[4]!, stage: Bun.argv[5]!, changed: Bun.argv[6]!, output: Bun.argv[7]!, receiptFile: Bun.argv[8] }),null,2));
    } else if (Bun.argv[3]==='verify-notes-backup') {
      if (Bun.argv.length!==5) throw new Error('Use diswarm board verify-notes-backup BACKUP_STATE_DIRECTORY.');
      const {verifyNotesBackup}=await import('./board-notes-backup.js');
      console.log(JSON.stringify(await verifyNotesBackup(Bun.argv[4]!),null,2));
    } else {
      const { readConfig } = await import('./config.js');
      const config = await readConfig();
      if (!config.boardForumId) throw new Error('Configure boardForumId to enable the task board');
      if (Bun.argv[3] === 'prepare-history') {
        if (!config.boardSpaces || Bun.argv.length !== 5)
          {throw new Error('Enable boardSpaces and use diswarm board prepare-history CHANNEL.zip.');}
        const { prepareHistory } = await import('./msgboard-bundle.js');
        console.log(JSON.stringify(await prepareHistory(config.stateDir, config.boardForumId, Bun.argv[4]!), null, 2));
      } else if (['stage-current', 'cutover-check', 'park-source', 'unpark-source', 'activate-native'].includes(Bun.argv[3]!)) {
        const [action, target, generation] = Bun.argv.slice(3);
        if (!target || Bun.argv.length !== (action === 'park-source' || action === 'activate-native' ? 6 : 5))
          {throw new Error('Use board stage-current OUTPUT | cutover-check PARKED_STAGE | park-source PARKED_STAGE GENERATION | unpark-source TICKET | activate-native PARKED_STAGE TICKET.');}
        if (action === 'stage-current') {
          const { stageBoardTasks } = await import('./board-task-stage.js');
          console.log(JSON.stringify(await stageBoardTasks(config.stateDir, config.boardForumId, target, 'live'), null, 2));
        } else if (action === 'activate-native') {
          const { activateTaskWriter } = await import('./board-task-cutover.js');
          console.log(JSON.stringify(await activateTaskWriter(config.stateDir, config.boardForumId, target, generation!), null, 2));
        } else if (action === 'unpark-source') {
          const { Database } = await import('bun:sqlite');
          const { releaseWriter } = await import('./board-writer-park.js');
          const db = new Database(registryPath(config.stateDir), { readwrite: true, strict: true });
          try {
            db.exec('PRAGMA busy_timeout=5000');
            console.log(JSON.stringify(releaseWriter(db, config.boardForumId, target), null, 2));
          }
          finally { db.close(); }
        } else {
          const { checkTaskCutover } = await import('./board-task-cutover.js');
          if (generation !== undefined && !/^\d+$/.test(generation)) throw new Error('Supply the displayed writer generation.');
          const result = await checkTaskCutover(config.stateDir, config.boardForumId, target, generation === undefined ? undefined : Number(generation));
          console.log(JSON.stringify(result, null, 2));
          if (action === 'park-source' ? !result.parked : !result.ready) process.exitCode = 2;
        }
      } else if (Bun.argv[3] === 'run') {
        const { runBoardWorker } = await import('./board-worker.js');
        process.exitCode = await runBoardWorker(config.stateDir, Bun.argv.slice(4));
      } else if (Bun.argv[3] === 'connect') {
        const { runBoardConnection } = await import('./board-connect.js');
        process.exitCode = await runBoardConnection(config.stateDir, Bun.argv.slice(4));
      } else {
        const { boardCli } = await import('./board-service.js');
        console.log(await boardCli(config.stateDir, Bun.argv.slice(3)));
      }
    }
  } else console.log('Diswarm · run coding agent swarms on Discord\n\ndiswarm agent   Coordinate directly through a Discord forum\ndiswarm start   Run the Discord bridge\ndiswarm doctor  Check the local Codex connection without sending messages\ndiswarm board   Work with local board tasks\n\nCopy diswarm.config.example.json and .env.example to configure. See README.md.');
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1;
}
