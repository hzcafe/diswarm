import { afterEach, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { Bridge } from '../src/bridge.js';
import { Store } from '../src/store.js';
import { listenConfiguredHarnesses, harnessSocketPath } from '../src/harness-socket.js';
import { harnessStatusFile, parseClaudeStatusline, readHarnessStatus, writeHarnessStatus, type HarnessStatus } from '../src/harness-status.js';
import { SessionHarnesses } from '../src/session-harness.js';
import type { Config } from '../src/config.js';
import type { ChatPort, CodexPort, Delivery } from '../src/types.js';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const id = '6f1c0f58-8f43-4a47-9d0b-2b8f8c4f9a11';
const cli = join(import.meta.dir, '../src/cli.ts');
const now = 1_800_000_000;
// Abbreviated from the documented Claude Code status line input.
const statusline = (extra: Record<string, unknown> = {}) => ({
  session_id: id, cwd: '/w', transcript_path: '/t.jsonl', version: '2.1.332',
  model: { id: 'claude-opus-5-5', display_name: 'Opus' }, effort: { level: 'high' },
  cost: { total_cost_usd: 0.01234, total_duration_ms: 45000 },
  context_window: { total_input_tokens: 15500, context_window_size: 200000, used_percentage: 8, remaining_percentage: 92 },
  rate_limits: { five_hour: { used_percentage: 23.5, resets_at: now + 3600 }, seven_day: { used_percentage: 41.2, resets_at: now + 86400 } },
  ...extra,
});

test('the status line input is normalized to the provider-neutral subset and unknown values stay unknown', () => {
  expect(parseClaudeStatusline(statusline(), now)).toEqual({ sessionId: id, status: {
    model: { id: 'claude-opus-5-5', name: 'Opus' }, effort: 'high', costUsd: 0.01234,
    context: { usedPercent: 8, windowTokens: 200000 },
    limits: [{ id: 'five_hour', usedPercent: 23.5, windowMins: 300, resetsAt: now + 3600 },
      { id: 'seven_day', usedPercent: 41.2, windowMins: 10080, resetsAt: now + 86400 }],
    reportedAt: now,
  } });
  // Early in a session: no rate limits, null context percentage, no effort support.
  const early = parseClaudeStatusline(statusline({ rate_limits: undefined, effort: undefined,
    context_window: { used_percentage: null, context_window_size: 200000 } }), now).status;
  expect(early).toEqual({ model: { id: 'claude-opus-5-5', name: 'Opus' }, costUsd: 0.01234,
    context: { usedPercent: null, windowTokens: 200000 }, reportedAt: now });
  // Malformed optional sections are dropped instead of failing the whole report.
  const odd = parseClaudeStatusline(statusline({ model: 'x', cost: { total_cost_usd: 'NaN' },
    rate_limits: { five_hour: { used_percentage: 140, resets_at: '2026-01-01' } } }), now).status;
  expect(odd).toEqual({ effort: 'high', context: { usedPercent: 8, windowTokens: 200000 },
    limits: [{ id: 'five_hour', usedPercent: 100, windowMins: 300, resetsAt: null }], reportedAt: now });
  expect(() => parseClaudeStatusline({ model: { id: 'x' } })).toThrow();
});

test('the status line command saves a private snapshot and still renders when Diswarm is unavailable', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'diswarm-statusline-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const socket = join(dir, 'harnesses', 'claude.sock');
  const run = async (args: string[], input: string) => {
    const child = Bun.spawn([process.execPath, cli, 'harness', 'claude-statusline', ...args], { stdin: new TextEncoder().encode(input), stdout: 'pipe', stderr: 'pipe' });
    return { out: (await new Response(child.stdout).text()).trim(), err: await new Response(child.stderr).text(), code: await child.exited };
  };
  const plain = await run([socket], JSON.stringify(statusline()));
  expect(plain).toMatchObject({ out: 'Opus · high · ctx 8% · 5h 24%', code: 0 });
  const file = harnessStatusFile(socket, id);
  expect((await stat(file)).mode & 0o777).toBe(0o600);
  expect((await stat(join(dir, 'harnesses', 'claude.status'))).mode & 0o777).toBe(0o700);
  expect((await readHarnessStatus(file))?.model).toEqual({ id: 'claude-opus-5-5', name: 'Opus' });
  // An existing status line keeps its own output and receives the same input.
  const wrapped = await run([socket, '--', 'sh', '-c', 'echo custom; wc -c'], JSON.stringify(statusline()));
  expect(wrapped.out.split('\n')[0]).toBe('custom');
  expect(Number(wrapped.out.split('\n')[1])).toBe(JSON.stringify(statusline()).length);
  const broken = await run(['relative.sock'], 'not json');
  expect(broken).toMatchObject({ out: 'Diswarm', code: 0 });
  expect(broken.err).toContain('absolute');
});

async function host(extra: Partial<Config['harnesses']> = {}, autoDiscover = true) {
  const dir = await mkdtemp(join(tmpdir(), 'diswarm-status-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const config: Config = { stateDir: dir, guildId: 'guild', channelId: 'parent', projectRoots: [dir], allowedUserIds: ['owner'],
    approverUserIds: ['owner'], autoDiscover, socketPath: '/unused', harnesses: { codex: { enabled: false }, claude: { ownerUserId: 'owner' }, ...extra } };
  const deliveries: Delivery[] = [];
  const chat: ChatPort = { createThread: async t => 'discord/' + t.id, checkThread: async () => {},
    send: async (_c, d) => { deliveries.push(d); return { id: String(deliveries.length) }; },
    edit: async (_c, _id, d) => { deliveries.push(d); } };
  const never = () => { throw Error('Codex was contacted.'); };
  const codex = Object.assign(new EventEmitter(), { epoch: 'codex', connected: false, request: async () => never(), respond: async () => never() }) as CodexPort;
  const store = new Store(join(dir, 'state.sqlite'));
  const bridge = new Bridge(config, codex, store, chat, () => {});
  bridge.start();
  cleanup.push(() => bridge.stop().finally(() => store.close()));
  return { dir, bridge, store, deliveries };
}
const until = async (check: () => boolean) => {
  for (let i = 0; i < 200 && !check(); i++) await Bun.sleep(25);
  expect(check()).toBe(true);
};

test('a Claude session reports its model and allowance through the channel, and cards show the model when written', async () => {
  const h = await host();
  cleanup.push(await listenConfiguredHarnesses(h.bridge));
  const socket = harnessSocketPath(h.dir, 'claude');
  const client = new Client({ name: 'status-fixture', version: '1' });
  const registered = Promise.withResolvers<void>();
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => registered.resolve());
  client.setNotificationHandler(z.object({ method: z.literal('notifications/claude/channel'), params: z.any() }), () => {});
  cleanup.push(() => client.close());
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, 'harness', 'claude-channel', socket],
    cwd: h.dir, env: { CLAUDE_CODE_SESSION_ID: id }, stderr: 'inherit' }));
  await registered.promise;
  const binding = () => h.store.binding('claude/' + id)!;
  expect(binding().model ?? null).toBeNull();
  expect((await h.bridge.usage(binding().channelId, 'owner')).content).toContain('No usage reported yet');
  await h.bridge.serial(() => h.bridge.submit(binding().channelId, '201', 'owner', 'Alice', 'Hello'));
  await client.callTool({ name: 'reply', arguments: { message_id: '201', text: 'Before status.', phase: 'progress' } });
  await h.bridge.flush();
  expect(h.deliveries.at(-1)?.card?.footer).toBe('Claude Code · Working');

  const reportedAt = Math.floor(Date.now() / 1000);
  const report = parseClaudeStatusline(statusline(), reportedAt).status;
  await writeHarnessStatus(harnessStatusFile(socket, id), report);
  await until(() => binding().model === 'claude-opus-5-5');
  expect(binding().reasoningEffort).toBe('high');
  await client.callTool({ name: 'reply', arguments: { message_id: '201', text: 'Done.', phase: 'final' } });
  h.store.db.query("UPDATE outbox SET nextAttempt=0 WHERE key='harness-reply:201'").run();
  await h.bridge.flush();
  expect(h.deliveries.at(-1)).toMatchObject({ content: 'Done.', card: { footer: 'Claude Code · claude-opus-5-5 · high · Complete' } });

  const usage = await h.bridge.usage(binding().channelId, 'owner');
  expect(usage.card).toMatchObject({ title: 'Claude Code usage', footer: 'Subscription allowance · Reported by this session' });
  expect(usage.content).toContain('**5-hour allowance · 76.5% left**');
  expect(usage.content).toContain('**Weekly allowance · 58.8% left**');
  expect(usage.content).toContain('**Context · 8% used**');
  expect(usage.content).toContain('$0.0123 estimated');
  expect(usage.content).toContain(`Last reported <t:${reportedAt}:R>`);
  const account = await h.bridge.usage('parent', 'owner');
  expect(account.content).toContain('5-hour allowance');
  expect(account.content).not.toContain('Context');

  // An older snapshot never replaces a newer one; a newer model applies to later cards only.
  await h.bridge.serial(async () => {
    const session = (h.bridge.harnesses as any).online.get('claude/' + id);
    h.bridge.harnesses.status(session, { ...report, model: { id: 'stale' }, reportedAt: reportedAt - 10 });
    h.bridge.harnesses.status(session, { ...report, model: { id: 'claude-sonnet-5-5' }, effort: undefined, reportedAt: reportedAt + 1 });
  });
  expect(binding()).toMatchObject({ model: 'claude-sonnet-5-5', reasoningEffort: null });
  expect(h.deliveries.at(-1)?.card?.footer).toBe('Claude Code · claude-opus-5-5 · high · Complete');
});

test('a reported model does not defeat replay protection for a pre-upgrade unphased reply', async () => {
  const h = await host();
  const provider = { id: 'external', name: 'External', permissions: false, images: false, usage: true };
  h.bridge.harnesses.register(provider, 'owner');
  const session = await h.bridge.harnesses.connect(provider.id, id, h.dir, { send: async () => {} });
  const b = h.store.binding(session.key)!;
  const key = 'harness-reply:301', ack = 'On it.';
  await h.bridge.submit(b.channelId, '301', 'owner', 'Alice', 'Please review');
  h.store.enqueue(key, b.channelId, { content: ack });
  h.store.setMeta(key, new Bun.CryptoHasher('sha256').update(ack).digest('hex'));
  h.store.inputState('301', 'delivered');
  await h.bridge.flush();
  const revision = () => h.store.db.query<{ revision: number }, [string]>('SELECT revision FROM outbox WHERE key=?').get(key)!.revision;
  const before = revision();
  h.bridge.harnesses.status(session, { model: { id: 'native-model' }, reportedAt: now });
  h.bridge.harnesses.reply(session, '301', ack);
  expect(revision()).toBe(before);
  h.bridge.harnesses.reply(session, '301', 'Reviewed.');
  const payload = JSON.parse(h.store.db.query<{ payload: string }, [string]>('SELECT payload FROM outbox WHERE key=?').get(key)!.payload);
  expect(payload).toMatchObject({ content: 'Reviewed.', card: { footer: 'External · native-model · Reply' } });
});

test('account usage shows every provider that reports one instead of refusing in the parent channel', async () => {
  const providers = new SessionHarnesses(['owner'], () => true, () => {});
  const base = { status: () => 'ok', list: () => [], link: async () => { throw Error('unused'); }, drain: async () => {} };
  providers.register({ ...base, id: 'codex', name: 'Codex', usage: async () => ({ content: 'Weekly 65% left', card: { title: 'Codex usage', tone: 'info', footer: 'Host account' } }) });
  providers.register({ ...base, id: 'claude', name: 'Claude Code', owner: 'owner', usage: async () => ({ content: '5-hour 10% left', card: { title: 'Claude Code usage', tone: 'danger' } }) });
  const merged = await providers.accountUsage('owner');
  expect(merged.card).toMatchObject({ title: 'Account usage', tone: 'danger' });
  expect(merged.content).toBe('### Codex usage\nWeekly 65% left\n-# Host account\n\n### Claude Code usage\n5-hour 10% left');
  providers.register({ ...base, id: 'broken', name: 'Broken', usage: async () => { throw Error('down'); } });
  expect((await providers.accountUsage('owner')).content).toContain('### Broken usage\nUsage is unavailable right now.');
});

test('the status file reader ignores corrupt or foreign snapshots', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'diswarm-status-file-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const file = harnessStatusFile(join(dir, 'claude.sock'), id);
  expect(await readHarnessStatus(file)).toBeUndefined();
  await writeHarnessStatus(file, { reportedAt: now, extra: true } as unknown as HarnessStatus);
  expect(await readHarnessStatus(file)).toBeUndefined();
  expect(() => harnessStatusFile('/s.sock', '../escape')).toThrow();
});

test('a status reported before a manual link applies to the new binding', async () => {
  const h = await host({}, false);
  const provider = { id: 'external', name: 'External', permissions: false, images: false };
  h.bridge.harnesses.register(provider, 'owner');
  const session = await h.bridge.harnesses.connect(provider.id, id, h.dir, { send: async () => {} });
  h.bridge.harnesses.status(session, { model: { id: 'native-model' }, effort: 'low', reportedAt: now });
  expect(h.store.binding(session.key)).toBeUndefined();
  const linked = await h.bridge.linkSession('external/' + id, 'owner');
  expect(linked).toMatchObject({ model: 'native-model', reasoningEffort: 'low' });
  expect(h.store.binding(session.key)).toMatchObject({ model: 'native-model', reasoningEffort: 'low' });
  expect(h.bridge.runtimes.controls(linked, 'owner')).toBe('External thread supports messages');
});
