import { expect, test } from 'bun:test';
import { Bridge } from '../src/bridge.js';
import { ClaudeSdkSessions } from '../src/claude-sdk.js';
import { CodexClient } from '../src/codex.js';
import { DiscordAdapter } from '../src/discord.js';
import { claudePermissions, codexPermissions } from '../src/session-permissions.js';
import { Store } from '../src/store.js';
import { fakeSdk } from './claude-sdk-fixture.js';
import { forum, guild, owner } from './fixtures/forum.js';
import { gateway, member, privateMode } from './fixtures/forum-session.js';

test('only an approver can privately inspect or change mode in a linked post, even with an attached rule list', async () => {
  const store = new Store(':memory:');
  const config = { sessionForumId: forum, guildId: guild, channelId: 'parent', allowedUserIds: [owner, member],
    approverUserIds: [owner], stateDir: '/unused', projectRoots: ['/work'], socketPath: '/unused', autoDiscover: false,
    harnesses: { codex: { enabled: false } } };
  const adapter = new DiscordAdapter(config, store);
  const bridge = new Bridge({ config, codex: new CodexClient(config.socketPath), store, chat: adapter, log: () => {} });
  const sdk = fakeSdk();
  const allowedTools = ['Bash', ...Array.from({ length: 90 }, (_, n) => 'Read(./src/long/path/to/project-' + n + '/**/*.ts)')];
  bridge.runtimes.register(new ClaudeSdkSessions(bridge, sdk.port, { ownerUserId: owner, allowedTools }, () => {}));
  const chat = gateway(adapter);
  try {
    adapter.connect(bridge);
    bridge.start();
    const binding = await bridge.bindSession('claude-sdk', { id: crypto.randomUUID(), cwd: '/work' });
    for (const mode of [undefined, 'plan']) {
      const denied = await privateMode(adapter, member, mode);
      expect(denied.body).toContain('not configured as an approver');
      expect(denied.body).not.toContain('Bash');
      expect(denied.files).toHaveLength(0);
    }
    const report = await privateMode(adapter, owner);
    expect(report.body).toContain('All Bash commands');
    expect(report.body).toContain('Next start');
    expect(report.files.map(f => f.name)).toEqual(['approval-settings.txt']);
    const attachment = report.files[0]!.attachment;
    expect(Buffer.isBuffer(attachment) && attachment.toString()).toContain('project-89');
    expect(sdk.queries).toHaveLength(0);
    const changed = await privateMode(adapter, owner, 'plan');
    expect(changed.body).toContain('All Bash commands');
    expect((await privateMode(adapter, owner)).body).toContain('Plan (read and plan only)');
    expect(sdk.queries[0]?.calls).toEqual(['mode:plan']);
    expect(store.inputs(binding.threadId)).toHaveLength(0);
    expect(chat.cards.size).toBe(0);
  } finally {
    await adapter.close();
    await bridge.stop();
    store.close();
  }
});

test('Codex reports granular switches without exposing roots or guessing at new policy values', () => {
  const report = codexPermissions({
    sandbox: { type: 'workspaceWrite', networkAccess: true, writableRoots: ['/private'] },
    approvalPolicy: { granular: { sandbox_approval: false, rules: true, skill_approval: false,
      request_permissions: true, mcp_elicitations: false, detail: 'private' } },
    approvalsReviewer: 'future-reviewer', collaborationMode: { mode: 'private' }
  });
  for (const value of ['sandbox approval · disabled', 'rules · enabled', 'skill approval · disabled',
    'request permissions · enabled', 'mcp elicitations · disabled', 'Network · enabled', 'Reviewer · unreported'])
    {expect(report).toContain(value);}
  expect(report).not.toMatch(/private|future-reviewer/);
  expect(codexPermissions({ approvalPolicy: { granular: {} } })).toContain('Policy · unreported');
});

test('Claude shows escaped rule text and distinguishes a scoped rule from a blanket Bash grant', () => {
  const host = ['Read(`\n\u202e)'];
  const rules = (tools: string[]) => claudePermissions('Default', false, host, { tools, directories: ['/hidden'] });
  const scoped = rules(['Bash(git status:*)']);
  expect(scoped).toContain('Read(\\u0060\\n\\u202e)');
  expect(scoped).not.toMatch(/hidden|All Bash commands/);
  expect(rules(['Bash(*)'])).toContain('All Bash commands');
});
