import { withDeadline } from './deadline.js';
import { claudeSdkModule, Inbox, seededUuid } from './claude-query.js';
import { tmpdir } from 'node:os';
import type { CanUseTool, EffortLevel, ModelInfo, Options, Query, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { denyPermission } from './permission-relay.js';
import type { ClaudeSdkConfig } from './harness-config.js';
import type { WorkerModel } from './models.js';
import { WorkerSettingsMismatch, type WorkerSpec } from './swarm-provider.js';

/** The provider refused a worker request. The swarm fails the job instead of retrying. */
export class WorkerRejected extends Error {}

export const claudeWorkerHarness = { id: 'claude-swarm', name: 'Claude Code swarm worker' } as const;
/** Tools a read-only Review worker may use. Everything else is unavailable or denied. */
export const reviewerTools = ['Read', 'Grep', 'Glob'] as const;
/** Tools a writable worker may use. Edits stay in the checkout and other commands need a Discord approval. */
export const implementerTools = [...reviewerTools, 'Edit', 'Write', 'Bash'] as const;
// The SDK implements `outputFormat` with a tool of this name.
export const outputTool = 'StructuredOutput';
const deniedTools = ['Bash', 'BashOutput', 'KillShell', 'Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'WebFetch', 'WebSearch',
  'Task', 'Agent', 'Skill', 'SlashCommand', 'TodoWrite', 'ExitPlanMode', 'EnterWorktree', 'Monitor', 'CronCreate', 'RemoteTrigger'];

/** Permission settings for a writable worker, passed as flag settings, which take precedence over user, project and local files. */
export function implementerSettings(cwd: string) {
  return { permissions: { blockReadsOutsideWorkingDirectories: true, blockWritesOutsideWorkingDirectories: true,
    disableBypassPermissionsMode: 'disable' as const, disableAutoMode: 'disable' as const,
    deny: [`Edit(/${cwd}/.git)`, `Edit(/${cwd}/.git/**)`] } };
}

export interface WorkerAccess { tools: readonly string[]; permissionMode: 'dontAsk' | 'acceptEdits' }

export function workerAccess(readOnly: boolean | undefined): WorkerAccess {
  return readOnly ? { tools: reviewerTools, permissionMode: 'dontAsk' } : { tools: implementerTools, permissionMode: 'acceptEdits' };
}

/** The query options that give a worker its tools and permissions. */
export function accessOptions(readOnly: boolean | undefined, cwd: string, canUseTool: CanUseTool) {
  if (readOnly) {
    return { tools: [...reviewerTools], disallowedTools: deniedTools, permissionMode: 'dontAsk',
      canUseTool: async () => denyPermission('Review workers are read-only and cannot request permissions.') } satisfies Options;
  }
  const allowed: readonly string[] = implementerTools;
  return { tools: [...implementerTools], disallowedTools: deniedTools.filter(t => !allowed.includes(t)),
    permissionMode: 'acceptEdits', settings: implementerSettings(cwd),
    // Every shell command starts in the checkout root, so a `cd` in one command does not carry the worker out of it.
    env: { ...process.env, CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR: '1' },
    canUseTool } satisfies Options;
}

const efforts: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max'] satisfies EffortLevel[];
export const isEffort = (effort: string): effort is EffortLevel => efforts.includes(effort);

export function checkWorker(spec: WorkerSpec, selection?: WorkerModel): void {
  if (spec.provider !== 'claude') throw new WorkerSettingsMismatch('This worker is not configured for Claude.');
  if (selection && selection.provider !== 'claude') throw new WorkerSettingsMismatch('The run model is not a Claude model.');
  if (selection?.effort && !isEffort(selection.effort)) throw new WorkerSettingsMismatch('Claude does not offer this effort level.');
}

/** Model IDs that confirm the run's selection when Claude starts. */
export function expectedModels(models: ModelInfo[], selection: WorkerModel): string[] {
  const listed = models.find(m => m.value === selection.model);
  if (!listed) throw new Error('Claude does not offer the run model.');
  return listed.resolvedModel ? [listed.value, listed.resolvedModel] : [listed.value];
}

/** The model options of a run's selection. */
export function selectionOptions(selection: WorkerModel | undefined): Pick<Options, 'model' | 'effort'> {
  if (!selection) return {};
  const { effort } = selection;
  return { model: selection.model, ...(effort && isEffort(effort) ? { effort } : {}) };
}

export interface ClaudeWorkerSdk {
  query(prompt: AsyncIterable<SDKUserMessage>, options: Options): Promise<Query>;
  /** True when Claude already saved a transcript for this session in this directory. */
  saved(sessionId: string, cwd: string): Promise<boolean>;
  /** The models this Claude Code installation offers. */
  models(): Promise<ModelInfo[]>;
}

export function claudeWorkerSdk(config: Pick<ClaudeSdkConfig, 'executable'>): ClaudeWorkerSdk {
  const sdk = claudeSdkModule(config.executable);
  const query = (prompt: AsyncIterable<SDKUserMessage>, options: Options) => sdk.query(prompt, options);
  return {
    query,
    async saved(sessionId, cwd) { return Boolean(await (await sdk.load()).getSessionInfo(sessionId, { dir: cwd })); },
    // An idle query starts Claude Code without sending a prompt, which is enough to ask for its model list.
    async models() {
      const inbox = new Inbox();
      const idle = await query(inbox, { cwd: tmpdir(), tools: [], settingSources: [], strictMcpConfig: true, mcpServers: {}, persistSession: false, permissionMode: 'dontAsk' });
      try {
        return await withDeadline(idle.supportedModels(), 20_000, 'Claude did not list its models in time.');
      } finally { inbox.close(); try { idle.close(); } catch { /* Already closed. */ } }
    },
  };
}

/** A deterministic session UUID for one swarm worker. */
export function workerSession(workerId: string): string {
  return seededUuid('diswarm-worker:' + workerId);
}
