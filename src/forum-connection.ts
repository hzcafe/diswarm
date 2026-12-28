import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { discordId } from './forum-task.js';

async function workerToken(path: string) {
  const file = await open(path, constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) || stat.size > 1024)
      {throw new Error('Use a private worker bot token file owned by your user (mode 0600).');}
    const token = (await file.readFile('utf8')).trim();
    if (!token) throw new Error('Missing Discord bot token.');
    return token;
  } finally { await file.close(); }
}

type Settings = { expected?:string; continuous:boolean };

export async function workerConnection(path:string, forum:string, {expected,continuous}:Settings) {
  const token = await workerToken(path);
  const { DefaultRestOptions, REST } = await import('discord.js');
  const { ForumAgent } = await import('./forum-agent.js');
  const rest = new REST({
    retries: 0,
    makeRequest(url, init) {
      if (new URL(url).origin !== 'https://discord.com') throw new Error('Unexpected Discord API origin.');
      return DefaultRestOptions.makeRequest(url, { ...init, redirect:'error' });
    }
  }).setToken(token);
  const connect = async () => {
    const agent = await ForumAgent.connect({
      get: rest.get.bind(rest),
      post(route, options) {
        if (JSON.stringify(options?.body ?? {}).includes(token) ||
            options?.files?.some(file => Buffer.isBuffer(file.data) && file.data.includes(token)))
          {throw new Error('Refusing to share the worker token.');}
        return rest.post(route, options);
      }
    }, forum);
    if (expected !== undefined && agent.me !== discordId(expected)) throw new Error('Unexpected worker bot identity.');
    return agent;
  };
  if (!continuous) return connect;
  const { serviceConnect } = await import('./forum-service-retry.js');
  return (signal:AbortSignal = new AbortController().signal) => serviceConnect(connect,signal);
}
