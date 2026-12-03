import { lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

function exists(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

export function configPath(): string {
  return process.env.DISWARM_CONFIG || process.env.DISCORDEX_CONFIG ||
    (exists('diswarm.config.json') || !exists('discordex.config.json') ? 'diswarm.config.json' : 'discordex.config.json');
}

export function discordToken(): string | undefined {
  return process.env.DISWARM_DISCORD_TOKEN ?? process.env.DISCORDEX_DISCORD_TOKEN;
}

export function defaultStateDirectory(): string {
  const root = process.env.XDG_STATE_HOME || join(homedir(), '.local/state');
  const current = join(root, 'diswarm');
  const legacy = join(root, 'discordex');
  if (exists(legacy)) {
    if (exists(current)) throw new Error('Both Diswarm and Discordex state directories exist. Set stateDir to the directory for this installation.');
    return legacy;
  }
  return current;
}

export function registryPath(directory: string): string {
  const current = join(directory, 'diswarm.sqlite');
  const legacy = join(directory, 'discordex.sqlite');
  if (exists(legacy)) {
    if (exists(current)) throw new Error('This state directory contains both diswarm.sqlite and discordex.sqlite. Use a state directory with a single registry.');
    return legacy;
  }
  return current;
}
