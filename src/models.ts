import { pagedItems, readThread } from './codex.js';
import { connectedAt } from './types.js';
import { actionRow, discordButton } from './components.js';
import { ButtonStyle, ContainerBuilder, MessageFlags,
  StringSelectMenuBuilder, TextDisplayBuilder, escapeMarkdown } from 'discord.js';
import { compact } from './render.js';
import { pageBounds, pageOf } from './pagination.js';
import type { Binding, CodexPort, Page, Thread } from './types.js';

/** The model a run asks its workers to use. `provider` is absent for Codex. Workers of the other provider keep their default. */
export type WorkerModel = { model: string; effort?: string; provider?: 'claude' };
/** Reads a run model option value. A Claude model's value is `claude:<model>`. */
export function workerModelChoice(value: string, effort?: string): WorkerModel {
  const claude = value.startsWith('claude:');
  return { model: claude ? value.slice('claude:'.length) : value, ...(effort ? { effort } : {}), ...(claude ? { provider: 'claude' as const } : {}) };
}

export interface ModelOption {
  id: string; model: string; displayName: string; description: string; hidden: boolean;
  supportedReasoningEfforts: { reasoningEffort: string; description: string }[];
  defaultReasoningEffort: string;
}
type Settings = { model: string | null; effort: string | null; provider: string | null };
const modelActions = ['model', 'effort', 'prev', 'next', 'refresh', 'apply'] as const;
export type ModelAction = typeof modelActions[number];
export interface ModelPicker {
  token: string; revision: number; userId: string; threadId: string; channelId: string; epoch: string; expiresAt: number;
  current: Settings; models: ModelOption[]; selected: number; effort: string | null; page: number; notice: string;
}
const expired = () => new Error('This model picker is out of date. Run `/diswarm model` again.');
const settings = (thread: Thread): Settings => ({ model: thread.model ?? null,
  effort: thread.reasoningEffort ?? null, provider: thread.modelProvider ?? null });
const sameSettings = (a: Settings, b: Settings) => a.model === b.model && a.effort === b.effort && a.provider === b.provider;
function selectedEffort(model: ModelOption | undefined, preferred: string | null): string | null {
  const options = model?.supportedReasoningEfforts ?? [];
  return options.find(o => o.reasoningEffort === preferred)?.reasoningEffort
    ?? options.find(o => o.reasoningEffort === model?.defaultReasoningEffort)?.reasoningEffort
    ?? null;
}
function index(value: string | undefined, length: number): number {
  if (!value || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) >= length) throw new Error('Unknown model or effort selection. Run `/diswarm model` again.');
  return Number(value);
}
export function parseModelControl(id: string): { token: string; revision: number; action: ModelAction } {
  const [prefix, kind, token, revision, value, extra] = id.split(':');
  const action = modelActions.find(action => action === value);
  if (prefix !== 'dx' || kind !== 'model' || !token || !/^\d+$/.test(revision ?? '') || extra !== undefined || !action) throw expired();
  return { token, revision: Number(revision), action };
}

export async function availableModels(
  codex: CodexPort,
  provider: string | null = null,
  epoch = codex.epoch
): Promise<ModelOption[]> {
  const models = new Map<string, ModelOption>();
  const check = () => {
    if (!connectedAt(codex, epoch)) throw new Error('Codex reconnected. Load the model list again.');
  };
  const items = pagedItems(async cursor => {
    check();
    const page = await codex.request<Page<ModelOption>>('model/list', {
      cursor, limit: 100, includeHidden: false, ...(provider ? { modelProvider: provider } : {})
    });
    check();
    return page;
  }, 'The Codex model list repeated a page. Load the list again.');
  for await (const model of items) if (!model.hidden) models.set(model.model, model);
  check();
  return [...models.values()];
}

/**
 * Provider-neutral access to a session's model settings. `epoch` identifies the
 * connection; a picker opened on one epoch can never apply through another.
 */
export interface ModelCatalog {
  readonly name: string;
  /** The agent takes a change before its next response, even in a running turn. Otherwise it reads settings as a turn starts. */
  readonly immediate?: true;
  epoch(): string;
  /** Throws when the connection is gone or changed since `epoch`. */
  check(epoch: string): void;
  read(binding: Binding, epoch: string): Promise<Settings>;
  list(current: Settings, epoch: string): Promise<ModelOption[]>;
  apply(binding: Binding, choice: { model: string; effort: string | null }, epoch: string): Promise<void>;
}

export function codexModelCatalog(codex: CodexPort, eligible: (thread: Thread) => boolean): ModelCatalog {
  const check = (epoch: string) => {
    if (!connectedAt(codex, epoch)) throw new Error('Codex reconnected. Run `/diswarm model` again.');
  };
  return {
    name: 'Codex',
    epoch: () => codex.epoch,
    check,
    async read(binding, epoch) {
      check(epoch);
      const thread = await readThread(codex, binding.threadId);
      check(epoch);
      if (thread.id !== binding.threadId || !eligible(thread)) throw new Error('This project is outside the configured projectRoots');
      return settings(thread);
    },
    list: (current, epoch) => availableModels(codex, current.provider, epoch),
    async apply(binding, choice, epoch) {
      check(epoch);
      await codex.request('thread/settings/update', { threadId: binding.threadId, model: choice.model,
        ...(choice.effort !== null ? { effort: choice.effort } : {}) });
    },
  };
}

/** Private, short-lived drafts. Selecting an option never writes session settings. */
export class Models {
  private pickers = new Map<string, ModelPicker>();
  constructor(private catalog: ModelCatalog) {}
  private get words() {
    return this.catalog.immediate
      ? { hint: 'Choose a model and effort, then Apply. Changes apply from the next response.', saved: 'Saved. It applies from the next response, also in a turn that is running.' }
      : { hint: 'Choose a model and effort, then Apply. Changes affect subsequent turns.', saved: 'Saved for subsequent turns. Any current turn keeps its existing settings.' };
  }
  private remember(binding: Binding, userId: string, epoch: string, current: Settings, models: ModelOption[], notice = this.words.hint): ModelPicker {
    for (const [token, picker] of this.pickers) if (picker.expiresAt <= Date.now() || picker.epoch !== epoch) this.pickers.delete(token);
    if (this.pickers.size >= 200) this.pickers.delete(this.pickers.keys().next().value!);
    const selected = models.findIndex(m => m.model === current.model);
    const picker: ModelPicker = { token: crypto.randomUUID(), revision: 0, userId, threadId: binding.threadId,
      channelId: binding.channelId, epoch, expiresAt: Date.now() + 15 * 60_000, current, models, selected,
      effort: models[selected]?.supportedReasoningEfforts.find(o => o.reasoningEffort === current.effort)?.reasoningEffort ?? null,
      page: Math.max(0, Math.floor(selected / 25)), notice };
    this.pickers.set(picker.token, picker);
    return structuredClone(picker);
  }
  async open(binding: Binding, userId: string): Promise<ModelPicker> {
    const epoch = this.catalog.epoch();
    const current = await this.catalog.read(binding, epoch);
    const models = await this.catalog.list(current, epoch);
    return this.remember(binding, userId, epoch, current, models);
  }
  async act(binding: Binding, userId: string, token: string, revision: number, action: ModelAction, value?: string): Promise<ModelPicker> {
    const picker = this.pickers.get(token);
    if (!picker || picker.userId !== userId || picker.threadId !== binding.threadId || picker.channelId !== binding.channelId
      || picker.revision !== revision || picker.expiresAt <= Date.now()) throw expired();
    this.catalog.check(picker.epoch);
    // Claim this revision before awaiting anything; duplicate Apply clicks cannot write twice.
    picker.revision++;
    picker.notice = this.words.hint;
    if (action === 'model') {
      const selected = index(value, picker.models.length);
      if (Math.floor(selected / 25) !== picker.page) throw expired();
      picker.selected = selected;
      picker.effort = selectedEffort(picker.models[selected], picker.effort);
    } else if (action === 'effort') {
      const efforts = picker.models[picker.selected]?.supportedReasoningEfforts ?? [];
      picker.effort = efforts[index(value, efforts.length)]!.reasoningEffort;
    } else if (action === 'prev' || action === 'next') {
      picker.page = pageBounds(picker.models.length, 25, picker.page + (action === 'next' ? 1 : -1)).index;
    } else if (action === 'refresh') {
      this.pickers.delete(token);
      return this.open(binding, userId);
    } else if (action === 'apply') {
      this.pickers.delete(token);
      const chosen = picker.models[picker.selected];
      if (!chosen) throw new Error('Choose a model before applying. Run `/diswarm model` again.');
      const models = await this.catalog.list(picker.current, picker.epoch);
      const current = await this.catalog.read(binding, picker.epoch);
      if (!sameSettings(current, picker.current)) throw new Error('Session settings changed since this picker opened. Run `/diswarm model` again to see them.');
      const available = models.find(m => m.model === chosen.model);
      if (!available || (picker.effort !== null && !available.supportedReasoningEfforts.some(o => o.reasoningEffort === picker.effort))) {
        throw new Error('That model or effort is no longer available. Run `/diswarm model` again.');
      }
      if (current.model === chosen.model && (picker.effort === null || current.effort === picker.effort)) {
        return this.remember(binding, userId, picker.epoch, current, models, 'These settings are already active.');
      }
      // No retry after an uncertain response: the daemon may have accepted it.
      try {
        await this.catalog.apply(binding, { model: chosen.model, effort: picker.effort }, picker.epoch);
        const confirmed = await this.catalog.read(binding, picker.epoch);
        if (confirmed.provider !== current.provider || confirmed.model !== chosen.model ||
          (picker.effort !== null && confirmed.effort !== picker.effort)) throw new Error('Different settings reported');
        return this.remember(binding, userId, picker.epoch, confirmed, models, this.words.saved);
      } catch {
        throw new Error('Could not confirm the model change. Run `/diswarm model` to check the current settings before trying again.');
      }
    }
    return structuredClone(picker);
  }
}

export function modelPickerPayload(picker: ModelPicker) {
  const id = (action: ModelAction) => `dx:model:${picker.token}:${picker.revision}:${action}`;
  const selected = picker.models[picker.selected];
  const { items: models, pages, start } = pageOf(picker.models, 25, picker.page);
  const modelMenu = new StringSelectMenuBuilder().setCustomId(id('model'))
    .setPlaceholder(pages > 1 ? `Model · page ${picker.page + 1}/${pages}` : 'Model').setDisabled(!models.length)
    .addOptions(models.length ? models.map((m, i) => ({ label: compact(m.displayName || m.model, 100), value: String(start + i),
      ...(m.description ? { description: compact(m.description, 100) } : {}), default: picker.selected === start + i }))
      : [{ label: 'No models available', value: 'none' }]);
  const efforts = selected?.supportedReasoningEfforts ?? [];
  const effortMenu = new StringSelectMenuBuilder().setCustomId(id('effort')).setPlaceholder('Reasoning effort').setDisabled(!efforts.length)
    .addOptions(efforts.length ? efforts.map((o, i) => ({ label: compact(o.reasoningEffort, 100), value: String(i),
      ...(o.description ? { description: compact(o.description, 100) } : {}), default: picker.effort === o.reasoningEffort }))
      : [{ label: selected ? 'No reasoning options' : 'Choose a model first', value: 'none' }]);
  const buttons = actionRow(
    discordButton(id('apply'), 'Apply', ButtonStyle.Primary).setDisabled(!selected),
    discordButton(id('refresh'), 'Refresh'));
  if (pages > 1) buttons.addComponents(
    discordButton(id('prev'), 'Previous').setDisabled(!picker.page),
    discordButton(id('next'), 'Next').setDisabled(picker.page === pages - 1));
  const current = `${picker.current.model ?? 'Unknown model'} · ${picker.current.effort ?? 'Effort not reported'}`;
  const offPage = selected && Math.floor(picker.selected / 25) !== picker.page
    ? `\nSelected: ${escapeMarkdown(compact(`${selected.displayName || selected.model} · ${picker.effort ?? 'No effort selected'}`, 160))}` : '';
  const container = new ContainerBuilder().setAccentColor(0x7289da)
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(`**Session model**\nCurrent: ${escapeMarkdown(compact(current, 160))}${offPage}\n${picker.notice}`))
    .addActionRowComponents(actionRow(modelMenu))
    .addActionRowComponents(actionRow(effortMenu))
    .addActionRowComponents(buttons);
  return { flags: MessageFlags.IsComponentsV2 as const, components: [container], allowedMentions: { parse: [] as const } };
}
