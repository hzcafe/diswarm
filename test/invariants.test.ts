import { afterEach, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { CanUseTool } from '@anthropic-ai/claude-agent-sdk';
import { Bridge } from '../src/bridge.js';
import { ClaudeSdkSessions, messageUuid } from '../src/claude-sdk.js';
import { retryDelay, Store } from '../src/store.js';
import type { Config } from '../src/config.js';
import type { ChatPort, CodexPort } from '../src/types.js';
import { fakeSdk } from './claude-sdk-fixture.js';

// Invariants that used to be stated only in prose.
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).toReversed()) await close(); });
const claudeSessionId = (n: number) => '0b4f3c2a-9d1e-4f6a-8b7c-5d4e3f2a1b' + String(n).padStart(2, '0');
const until = async (check: () => boolean) => {
  for (let i = 0; i < 200 && !check(); i++) await Bun.sleep(5);
  expect(check()).toBe(true);
};

async function host(overrides: Partial<Config> = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'diswarm-invariants-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const config: Config = { stateDir: dir, guildId: 'guild', channelId: 'parent', sessionForumId: 'parent', projectRoots: [dir], allowedUserIds: ['owner'],
    approverUserIds: ['owner'], autoDiscover: false, socketPath: '/unused', harnesses: { codex: { enabled: false } }, ...overrides };
  const chat: ChatPort = { createThread: async t => 'discord/' + t.id, checkThread: async () => {}, send: async () => '1', edit: async () => {} };
  const codex = Object.assign(new EventEmitter(), { epoch: 'codex', connected: false, request: async () => { throw new Error('unused'); }, respond: async () => {} }) as unknown as CodexPort;
  const store = new Store(join(dir, 'state.sqlite'));
  const bridge = new Bridge({ config, codex, store, chat, log: () => {} });
  const sdk = fakeSdk();
  const harness = new ClaudeSdkSessions(bridge, sdk.port, { ownerUserId: 'owner' }, () => {});
  bridge.runtimes.register(harness);
  cleanup.push(() => bridge.stop().finally(() => store.close()));
  return { dir, bridge, store, sdk, harness };
}

test('the shipped service keeps the bridge running when a session’s tool process is killed for memory', async () => {
  // Claude sessions run inside the bridge's unit. With systemd's default policy, the kernel killing one of their tools stops the bridge and every session.
  for (const name of ['diswarm.service', 'discordex.service']) {
    const unit = await Bun.file(join(import.meta.dir, '../deploy', name)).text();
    expect([name, /^OOMPolicy=continue$/m.test(unit)]).toEqual([name, true]);
    expect([name, /^Restart=on-failure$/m.test(unit)]).toEqual([name, true]);
  }
});

test('delivery retries back off without ever waiting longer than five minutes', () => {
  const delays = Array.from({ length: 40 }, (_, attempts) => retryDelay(attempts));
  expect(delays[0]).toBe(1000);
  for (let i = 1; i < delays.length; i++) expect(delays[i]!).toBeGreaterThanOrEqual(delays[i - 1]!);
  // The doubling stops at 2^8 seconds, under the five-minute ceiling.
  expect(Math.max(...delays)).toBe(256_000);
  expect(Math.max(...delays)).toBeLessThanOrEqual(300_000);
});

test('an empty projectRoots permits every absolute project path and no relative one', async () => {
  const { bridge } = await host({ projectRoots: [] });
  expect(bridge.eligible({ cwd: '/anywhere/at/all' })).toBe(true);
  expect(bridge.eligible({ cwd: 'relative/path' })).toBe(false);
  const scoped = await host();
  expect(scoped.bridge.eligible({ cwd: scoped.dir + '/nested' })).toBe(true);
  expect(scoped.bridge.eligible({ cwd: scoped.dir + '-sibling' })).toBe(false);
  expect(scoped.bridge.eligible({ cwd: scoped.dir + '/../escape' })).toBe(false);
});

test('Claude discovery links at most five new sessions per check and never an archived or worker session', async () => {
  const workers = '/tmp/diswarm-workers';
  const swarm: unknown = { workspaceRoot: workers };
  const h = await host({ autoDiscover: true, projectRoots: [] , swarm: swarm as Config['swarm'] });
  h.store.setMeta('claude-sdk:discover-since', '1');
  for (let n = 1; n <= 7; n++) h.sdk.sessions.push({ sessionId: claudeSessionId(n), summary: 'Session ' + n, lastModified: 10, createdAt: 10, cwd: h.dir });
  h.sdk.sessions.push({ sessionId: claudeSessionId(8), summary: 'Archived', lastModified: 10, createdAt: 10, cwd: h.dir, archived: true },
    { sessionId: claudeSessionId(9), summary: 'Worker', lastModified: 10, createdAt: 10, cwd: workers + '/w1' });
  await h.harness.discover();
  expect(h.store.bindings()).toHaveLength(5);
  await h.harness.discover();
  expect(h.store.bindings().map(b => b.harness!.nativeId).toSorted()).toEqual([1, 2, 3, 4, 5, 6, 7].map(claudeSessionId));
});

test('steering a Claude session declines its open permission request instead of leaving it unanswered', async () => {
  const h = await host();
  const sid = '0b4f3c2a-9d1e-4f6a-8b7c-5d4e3f2a1b0c';
  h.sdk.sessions.push({ sessionId: sid, summary: 'Work', lastModified: 1, cwd: h.dir });
  const b = await h.bridge.linkSession('claude-sdk/' + sid, 'owner');
  await h.bridge.serial(() => h.bridge.submit({ channelId: b.channelId, id: '701', userId: 'owner', name: 'Alice', text: 'Deploy' }));
  const q = h.sdk.queries[0]!;
  q.emit({ type: 'system', subtype: 'init', model: 'claude-opus-5-5', user_message_uuids: [messageUuid('701')] });
  const permission: unknown = { signal: new AbortController().signal, toolUseID: 'tool-1' };
  const verdict = (q.options.canUseTool as CanUseTool)('Bash', { command: 'make deploy' }, permission as Parameters<CanUseTool>[2]);
  await until(() => h.store.pendingApprovals().length === 1);
  const token = h.store.pendingApprovals()[0]!.token;
  expect(await h.bridge.control({ channelId: b.channelId, action: 'steer', text: 'Use staging', userId: 'owner', name: 'Alice', interactionId: 'interaction-1' })).toBe('Accepted');
  expect(await verdict).toMatchObject({ behavior: 'deny' });
  expect(h.store.approval(token)?.state).toBe('expired');
  await until(() => q.received.length === 2);
  expect(q.received[1]).toMatchObject({ priority: 'now' });
});

/** What a source module can load from each package, following its own imports of other source modules. */
function loadedFrom(entry: string): Map<string, string> {
  const packages = new Map<string, string>(); const seen = new Set<string>(); const queue = [resolve(import.meta.dir, '../src', entry)];
  while (queue.length) {
    const file = queue.shift()!;
    if (seen.has(file) || !existsSync(file)) continue;
    seen.add(file);
    const text = readFileSync(file, 'utf8');
    const loaded = [...text.matchAll(/^\s*(?:import|export)\s+(?!type\s)([^'"]*?)from\s+['"]([^'"]+)['"]/gm), ...text.matchAll(/\bimport\(\s*()['"]([^'"]+)['"]\s*\)/g)];
    for (const [, names, specifier] of loaded) {
      if (specifier!.startsWith('.')) queue.push(resolve(dirname(file), specifier!.replace(/\.js$/, '.ts')));
      else packages.set(specifier!, (packages.get(specifier!) ?? '') + ' ' + names);
    }
  }
  return packages;
}

test('offline board recovery, staging and backup code cannot open a Discord client: what they load from discord.js connects to nothing', () => {
  const connecting = /\b(Client|REST|WebhookClient|WebSocketManager|ShardingManager)\b/;
  for (const entry of ['board-task-recovery.ts', 'board-task-stage.ts', 'board-backup.ts']) {
    const packages = loadedFrom(entry);
    expect(packages.size).toBeGreaterThan(3);
    expect([entry, connecting.exec(packages.get('discord.js') ?? '')?.[0]]).toEqual([entry, undefined]);
  }
  // The walk does find the client where the bridge constructs it.
  expect(loadedFrom('discord.ts').get('discord.js')).toMatch(connecting);
});
