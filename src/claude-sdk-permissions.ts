import type { CanUseTool, ElicitationRequest, ElicitationResult, PermissionResult, PermissionUpdate } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { elicitationForm, selectedLabels } from './approvals.js';
import { currentInput, type ClaudeCore, type SessionState } from './claude-sdk-state.js';
import { requestedMode, sessionMode, type SessionMode } from './harness-config.js';
import { denyPermission, toolPermissionReview, type Review } from './permission-relay.js';
import { compact } from './render.js';
import { claudePermissions, grantNotice } from './session-permissions.js';
import type { Binding } from './types.js';

const permissionModes = { default: 'Default (ask when Claude requests approval)', acceptEdits: 'Accept edits (edit files without asking)',
  plan: 'Plan (read and plan only)', dontAsk: 'Do not ask (deny anything not already allowed)',
  bypassPermissions: 'Bypass permissions (every tool runs without asking)' } satisfies Record<SessionMode, string>;
const modeMeta = 'claude-sdk:mode:';
const grantsMeta = 'claude-sdk:session-grants:';
interface SessionGrants { tools: string[]; directories: string[] }
const savedGrants = z.object({ tools: z.unknown(), directories: z.unknown() }).partial();
const strings = (value: unknown) => Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string' && v.length > 0) : [];
const latest = (values: string[]) => [...new Set(values)].slice(-200);

const questionsSchema = z.array(z.object({
  question: z.string().refine(text => text.trim().length > 0),
  header: z.string().catch(''),
  multiSelect: z.boolean().catch(false),
  options: z.array(z.object({ label: z.string(), description: z.string().catch('') })).min(1),
})).min(1).max(5);
type AskedQuestion = z.infer<typeof questionsSchema>[number];
/**
 * One typed answer as Claude expects it: an option number or label becomes that option's label,
 * anything else is the user's own answer. Multi-select answers are comma-separated.
 */
function chosen(q: AskedQuestion, typed: string | number[] | undefined): string {
  if (Array.isArray(typed)) return selectedLabels(q, typed).join(', ');
  const text = typed?.trim();
  if (!text) throw new Error('Every question needs an answer.');
  const pick = (part: string) => {
    const n = /^\d+$/.test(part) ? Number(part) : NaN;
    return q.options[n - 1]?.label ?? q.options.find(o => o.label.toLowerCase() === part.toLowerCase())?.label ?? part;
  };
  const parts = q.multiSelect ? text.split(',').map(p => p.trim()).filter(Boolean) : [text];
  return parts.map(pick).join(', ');
}

function ruleName(rule: { toolName: string; ruleContent?: string }): string {
  return rule.ruleContent ? `${rule.toolName}(${rule.ruleContent})` : rule.toolName;
}

type Input = Record<string, unknown>;

function questionReview(toolUseID: string, input: Input, questions: AskedQuestion[]): Review<PermissionResult> {
  return {
    id: toolUseID, method: 'item/tool/requestUserInput', params: { questions: questions.map((q, i) => ({ id: String(i),
      header: compact(q.header || 'Question ' + (i + 1), 45), question: compact(q.question, 1000), multiSelect: q.multiSelect,
      options: q.options.map(o => ({ label: o.label, description: compact(o.description, 300) })) })) },
    actions: {
      skip: submit => submit({ behavior: 'deny', message: 'The user skipped these questions from Discord.', toolUseID }),
      answer: (submit, answers) => submit({ behavior: 'allow', toolUseID, updatedInput: {
        ...input, answers: Object.fromEntries(questions.map((q, i) => [q.question, chosen(q, answers?.[String(i)])])) } }),
    },
  };
}

function planReview(toolUseID: string, input: Input, plan: string): Review<PermissionResult> {
  return {
    id: toolUseID, method: 'harness/plan', params: { plan: compact(plan, 60000) },
    actions: {
      decline: submit => submit({ behavior: 'deny', message: 'The user wants to keep planning. Revise the plan or ask what to change.', toolUseID }),
      accept: submit => submit({ behavior: 'allow', updatedInput: input, toolUseID }),
      acceptEdits: submit => submit({ behavior: 'allow', updatedInput: input, toolUseID,
        updatedPermissions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }] }),
    },
  };
}

type SessionSuggestion = Extract<PermissionUpdate, { type: 'addRules' | 'addDirectories' | 'setMode' }>;

function suggestionText(s: SessionSuggestion): string {
  if (s.type === 'addRules') return s.rules.map(ruleName).join(', ');
  if (s.type === 'addDirectories') return 'access to ' + s.directories.join(', ');
  return 'permission mode ' + s.mode;
}

function sessionSuggestions(suggestions: PermissionUpdate[] | undefined) {
  const kept = (suggestions ?? []).filter((s): s is SessionSuggestion => s.type === 'addRules' || s.type === 'addDirectories' || s.type === 'setMode')
    .filter(s => s.type !== 'addRules' || s.behavior === 'allow');
  return structuredClone(kept).map(s => ({ ...s, destination: 'session' as const }));
}

/** The permission mode, the rules an approver allowed for the session, and the reviews Claude's requests become. */
export class ClaudePermissions {
  constructor(private readonly core: ClaudeCore) {}
  private get store() { return this.core.store; }
  private get settings() { return this.core.settings; }

  /** The mode a session last ran in, kept only while it differs from the configured default so a config change still applies. */
  savedMode(threadId: string): SessionMode {
    const usual = this.settings.permissionMode ?? 'default';
    const saved = sessionMode.safeParse(this.store.getMeta(modeMeta + threadId)).data;
    return saved === 'bypassPermissions' && !this.settings.allowBypassPermissions ? usual : saved ?? usual;
  }
  saveMode(threadId: string, mode: SessionMode): void {
    const next = mode === (this.settings.permissionMode ?? 'default') ? '' : mode;
    if ((this.store.getMeta(modeMeta + threadId) ?? '') !== next) this.store.setMeta(modeMeta + threadId, next);
  }
  /**
   * What an approver allowed for the rest of a session. Claude keeps such a rule only in its
   * process, so it is stored here and handed to the next process, as the Codex daemon keeps its own.
   */
  grants(threadId: string): SessionGrants {
    try {
      const saved = savedGrants.safeParse(JSON.parse(this.store.getMeta(grantsMeta + threadId) || '{}')).data ?? {};
      return { tools: strings(saved.tools), directories: strings(saved.directories) };
    } catch { return { tools: [], directories: [] }; }
  }
  private rememberGrants(threadId: string, suggestions: PermissionUpdate[]): void {
    const grants = this.grants(threadId);
    for (const s of suggestions) {
      if (s.type === 'addRules' && s.behavior === 'allow') grants.tools.push(...s.rules.map(ruleName));
      if (s.type === 'addDirectories') grants.directories.push(...s.directories);
    }
    this.store.setMeta(grantsMeta + threadId, JSON.stringify({ tools: latest(grants.tools), directories: latest(grants.directories) }));
  }

  async permissionMode(binding: Binding, name?: string): Promise<string> {
    const host = this.settings.allowedTools ?? [];
    if (name === undefined) {
      const label = permissionModes[this.savedMode(binding.threadId)];
      return claudePermissions(label, this.core.lives.has(binding.threadId), host, this.grants(binding.threadId));
    }
    const mode = requestedMode(name, 'claudeSdk', this.settings.allowBypassPermissions);
    const live = await this.core.ensure(binding);
    await live.query.setPermissionMode(mode);
    this.saveMode(binding.threadId, mode);
    return ['Mode: ' + permissionModes[mode] + '. It applies from the next tool call.',
      grantNotice(host, this.grants(binding.threadId).tools)].filter(Boolean).join('\n');
  }

  permission(live: SessionState, tool: string, input: Input, options: Parameters<CanUseTool>[2]): Promise<PermissionResult> {
    const toolUseID = options.toolUseID;
    return this.ask<PermissionResult>(live, options.signal, denyPermission, () => {
      const questions = tool === 'AskUserQuestion' && questionsSchema.safeParse(input.questions).data;
      if (questions) return questionReview(toolUseID, input, questions);
      if (tool === 'ExitPlanMode' && typeof input.plan === 'string') return planReview(toolUseID, input, input.plan);
      const suggestions = sessionSuggestions(options.suggestions);
      const sessionRule = suggestions.map(suggestionText).join('; ');
      return toolPermissionReview(tool, input, options, { suggestions, sessionRule: compact(sessionRule, 1000),
        remember: () => this.rememberGrants(live.key, suggestions),
        // The interrupted turn then ends as stopped, not as failed.
        cancelled: () => { live.interrupting = true; } });
    });
  }

  elicitation(live: SessionState, request: ElicitationRequest, options: { signal: AbortSignal; requestId: string }): Promise<ElicitationResult> {
    return this.ask<ElicitationResult>(live, options.signal, () => ({ action: 'cancel' }), () => {
      const requestedSchema = request.requestedSchema ? structuredClone(request.requestedSchema) : undefined;
      const params = { serverName: compact(request.serverName, 256), mode: request.mode ?? 'form',
        message: compact(request.message, 16384), ...(request.title ? { title: compact(request.title, 256) } : {}),
        ...(requestedSchema ? { requestedSchema } : {}), ...(request.url ? { url: request.url } : {}) };
      return { id: options.requestId, method: 'mcpServer/elicitation/request', params, actions: {
        accept: submit => submit({ action: 'accept' }),
        decline: submit => submit({ action: 'decline' }),
        cancel: submit => submit({ action: 'cancel' }),
        form: async (submit, answers) => {
          if (!requestedSchema) throw new Error('This request has no form to fill in.');
          return submit({ action: 'accept', content: await elicitationForm(requestedSchema, answers?.form) });
        },
      } };
    });
  }

  private ask<T>(live: SessionState, signal: AbortSignal, refused: (reason: string) => T, review: () => Review<T>): Promise<T> {
    const { core } = this;
    return core.host.serial(async () => {
      const binding = core.binding(live);
      if (binding && signal.aborted) { live.approvals.withdraw(review().id); core.resumeWorking(live, binding); core.flush(); }
      if (live.inbox.closed || !binding || signal.aborted) return { verdict: refused('The Discord session is unavailable.') };
      const verdict = live.approvals.ask(binding, review(), { signal, refused, cancelled: () => { if (!live.inbox.closed) core.resumeWorking(live, binding); } });
      const inputId = currentInput(live);
      if (inputId) core.publish(binding, inputId, { status: 'waiting', text: 'Waiting for your response…' });
      core.flush();
      // The serial queue moves on while Discord decides.
      return { verdict };
    }).then(({ verdict }) => verdict, () => refused('Diswarm could not relay this request.'));
  }
}
