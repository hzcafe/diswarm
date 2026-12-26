import type { Config } from './config.js';
import { connectedAt, type Binding, type CodexPort, type Thread } from './types.js';
import { readThread, RpcError } from './codex.js';
import { requestedMode, type SessionMode } from './harness-config.js';
import { codexPermissions, type CodexPermissions } from './session-permissions.js';
import type { Store } from './store.js';
import { isSwarmWorker } from './swarm-provider.js';

/**
 * The same five modes a Claude session has, in Codex's terms: an approval policy, a collaboration
 * mode and, for bypass, the sandbox. `acceptEdits` is the default, because Codex already edits
 * inside its sandbox without asking.
 */
const codexModes = {
  default: { policy: 'on-request', collaboration: 'default', label: 'Default (ask when Codex requests approval)' },
  acceptEdits: { policy: 'on-request', collaboration: 'default', label: 'Default (Codex already edits inside its sandbox without asking)' },
  plan: { policy: 'on-request', collaboration: 'plan', label: 'Plan (read and plan only)' },
  dontAsk: { policy: 'never', collaboration: 'default', label: 'Do not ask (never request approval; the sandbox still applies)' },
  bypassPermissions: { policy: 'never', collaboration: 'default', label: 'Bypass permissions (no sandbox and no approval requests)' },
} satisfies Record<SessionMode, { policy: 'on-request' | 'never'; collaboration: 'default' | 'plan'; label: string }>;
/** The sandbox a session had before it was switched to bypass, restored by any other mode. */
const sandboxBeforeBypass = 'codex:sandbox-before-bypass:';
type ThreadSettings = CodexPermissions & { thread: Thread; model?: string; reasoningEffort?: string | null };

export interface ModeHost {
  config: Config;
  codex: CodexPort;
  store: Store;
  inProject(binding: Binding): Binding | undefined;
  eligible(thread: Thread): boolean;
}

/** Reads and changes the permission mode of a linked Codex session. */
export class CodexModes {
  constructor(private readonly host: ModeHost) {}

  private checkInspection(binding: Binding, thread: Thread) {
    if (thread.id !== binding.threadId || thread.cwd !== binding.cwd || !this.host.eligible(thread))
      {throw new Error('The linked project changed. Check the session before inspecting permissions.');}
    if (isSwarmWorker(thread)) throw new Error('The swarm manages the permissions of worker sessions.');
    if (thread.status.type !== 'idle' && thread.status.type !== 'active')
      {throw new Error('Codex cannot show settings for an unloaded or unavailable session.');}
  }
  private async permissionSettings(threadId: string, inspect: boolean) {
    try { return await this.host.codex.request<ThreadSettings>('thread/resume', { threadId, excludeTurns: true }); }
    catch (error) {
      // Codex keeps no settings for a session that has not had its first message.
      if (error instanceof RpcError) {throw new Error('Codex could not read this session’s settings. ' +
        (inspect ? 'Try again after its next turn.' : 'Send it a first message, then change the mode.'), { cause: error });}
      throw error;
    }
  }
  private selection(name: string | undefined) {
    if (name === undefined) return undefined;
    return requestedMode(name, 'codex', this.host.config.harnesses?.codex?.allowBypassPermissions);
  }
  async permissionMode(binding: Binding, name?: string): Promise<string> {
    const { codex } = this.host;
    const selection = this.selection(name);
    if (!this.host.inProject(binding)) throw new Error('This project is outside the configured projectRoots');
    if (!codex.connected) throw new Error('Codex is reconnecting. Try again shortly.');
    const epoch = codex.epoch;
    if (!selection) {
      this.checkInspection(binding, await readThread(codex, binding.threadId));
      if (!connectedAt(codex, epoch)) throw new Error('Codex reconnected. Try again.');
    }
    const now = await this.permissionSettings(binding.threadId, !selection);
    if (!connectedAt(codex, epoch)) throw new Error('Codex reconnected. Try again.');
    if (!selection) {
      this.checkInspection(binding, now.thread);
      return codexPermissions(now);
    }
    return this.updatePermissions(binding, now, selection);
  }
  /** The sandbox settings the selected mode sends, and whether the saved pre-bypass sandbox is used up. */
  private sandbox(binding: Binding, now: ThreadSettings, bypass: boolean) {
    const key = sandboxBeforeBypass + binding.threadId;
    const saved = this.host.store.getMeta(key);
    if (bypass) {
      // Keep what the session had, once, so leaving bypass puts it back.
      const profile = now.activePermissionProfile?.id;
      if (!saved) this.host.store.setMeta(key, JSON.stringify(profile ? { permissions: profile } : { sandboxPolicy: now.sandbox }));
      return { settings: { sandboxPolicy: { type: 'dangerFullAccess' } }, restored: false };
    }
    const settings: Record<string, unknown> = saved ? JSON.parse(saved) : {};
    return { settings, restored: !!saved };
  }
  private async updatePermissions(binding: Binding, now: ThreadSettings, selection: SessionMode) {
    const mode = codexModes[selection];
    // The swarm sets and verifies a worker's permissions with every turn it starts.
    if (isSwarmWorker(now.thread)) throw new Error('The swarm manages the permissions of worker sessions.');
    const model = now.model ?? now.thread.model ?? binding.model;
    if (!model) throw new Error('Codex did not report this session’s model. Try again after its next turn.');
    const sandbox = this.sandbox(binding, now, selection === 'bypassPermissions');
    const effort = now.reasoningEffort ?? now.thread.reasoningEffort ?? null;
    await this.host.codex.request('thread/settings/update', { threadId: binding.threadId, approvalPolicy: mode.policy, ...sandbox.settings,
      collaborationMode: { mode: mode.collaboration, settings: { model, reasoning_effort: effort, developer_instructions: null } } });
    if (sandbox.restored) this.host.store.setMeta(sandboxBeforeBypass + binding.threadId, '');
    return 'Mode: ' + mode.label + '. It applies from the next turn.';
  }
}
