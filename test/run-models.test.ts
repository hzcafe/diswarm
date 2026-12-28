import { expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { SlashCommandSubcommandGroupBuilder } from 'discord.js';
import { runCommands } from '../src/discord-runs.js';
import { openWorkerSession, workerProfile, type WorkerSpec } from '../src/swarm-provider.js';
import type { CodexPort, JsonObject } from '../src/types.js';

test('Pipeline start, plan and Review publish searchable model and effort options', () => {
  const group = runCommands(new SlashCommandSubcommandGroupBuilder()).toJSON();
  for (const name of ['start', 'plan', 'review']) {
    const sub = group.options?.find((s) => s.name === name);
    expect(sub?.options?.filter((o) => 'autocomplete' in o && o.autocomplete).map((o) => o.name)).toEqual([
      'model',
      'effort'
    ]);
  }
  const other = group.options?.filter((s) => !['start', 'plan', 'review'].includes(s.name));
  expect(other?.some((s) => s.options?.some((o) => o.name === 'model'))).toBe(false);
});

test('a model-only launch preserves the configured reasoning effort and permission profile', async () => {
  const spec: WorkerSpec = {
    id: 'owned',
    cwd: '/work/owned',
    repository: '/repo',
    revision: 'a'.repeat(40),
    permissionProfile: 'registered'
  };
  const requests: JsonObject[] = [];
  const thread = {
    id: 'session',
    threadSource: 'discordex-swarm/owned',
    cwd: spec.cwd,
    ephemeral: false,
    status: { type: 'idle' },
    model: 'chosen',
    reasoningEffort: 'host-default'
  };
  const client = Object.assign(new EventEmitter(), {
    connected: true,
    epoch: 'one',
    respond: async () => {},
    async request<T>(_method: string, params: JsonObject = {}) {
      requests.push(params);
      expect(params.permissions).toBe(workerProfile(spec));
      expect(params.config).toBeUndefined();
      const reply: unknown = {
        thread,
        cwd: spec.cwd,
        runtimeWorkspaceRoots: [spec.cwd],
        activePermissionProfile: { id: params.permissions },
        approvalPolicy: 'on-request',
        approvalsReviewer: 'user',
        model: 'chosen',
        reasoningEffort: 'host-default'
      };
      return reply as T;
    }
  }) satisfies CodexPort;
  await openWorkerSession(client, spec, undefined, { model: 'chosen' });
  await openWorkerSession(client, spec, thread.id, { model: 'chosen' });
  expect(requests[0]).toMatchObject({
    model: 'chosen',
    allowProviderModelFallback: false,
    threadSource: thread.threadSource
  });
  expect(requests[1]).toMatchObject({ model: 'chosen', threadId: thread.id });
  await expect(openWorkerSession(client, spec, undefined, { model: 'different' })).rejects.toThrow(
    'requested worker model'
  );
});
