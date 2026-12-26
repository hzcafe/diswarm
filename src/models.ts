import { createHash } from 'node:crypto';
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
  supportedReasoningEfforts: Array<{ reasoningEffort: string; description: string }>;
  defaultReasoningEffort: string;
}
type Settings = { model: string | null; effort: string | null; provider: string | null };
const modelActions = ['model', 'effort', 'prev', 'next', 'refresh', 'apply'] as const;
export type ModelAction = typeof modelActions[number];
/** A picker as drawn: the session's settings and the agent's models at that moment, and the choice on screen. */
export interface ModelPicker {
  current: Settings; models: ModelOption[]; selected: number; effort: string | null; page: number; notice: string;
}
/** One click on a picker: the control, and the choice on screen when the picker was drawn. */
export interface ModelControl { action: ModelAction; page: number; model: string | null; effort: string | null }
const malformed = () => new Error('Unknown model control. Run `/diswarm model` again.');
/** A short fixed-length name for a model, so a choice fits in a Discord custom id. */
export const modelKey = (model: string) => createHash('sha256').update(model).digest('hex').slice(0, 12);
const settings = (thread: Thread): Settings => ({ model: thread.model ?? null,
  effort: thread.reasoningEffort ?? null, provider: thread.modelProvider ?? null });
function selectedEffort(model: ModelOption | undefined, preferred: string | null): string | null {
  const options = model?.supportedReasoningEfforts ?? [];
  return options.find(o => o.reasoningEffort === preferred)?.reasoningEffort
    ?? options.find(o => o.reasoningEffort === model?.defaultReasoningEffort)?.reasoningEffort
    ?? null;
}
export function parseModelControl(id: string): ModelControl {
  const [prefix, kind, value, page, model, effort, extra] = id.split(':');
  const action = modelActions.find(action => action === value);
  if (prefix !== 'dx' || kind !== 'model' || !action || !/^\d{1,4}$/.test(page ?? '') || extra !== undefined
    || (model !== '-' && !/^[0-9a-f]{12}$/.test(model ?? '')) || !effort) throw malformed();
  return { action, page: Number(page), model: model === '-' ? null : model!, effort: effort === '-' ? null : decodeURIComponent(effort) };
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

/** Provider-neutral access to a session's model settings. `epoch` identifies the connection one interaction works through. */
export interface ModelCatalog {
  readonly name: string;
  /** The agent takes a change before its next response, even in a running turn. Otherwise it reads settings as a turn starts. */
  readonly immediate?: true;
  epoch(): string;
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

/**
 * The model picker. Each click carries the choice on screen and is applied to the session's
 * settings as they are now, so a picker opened earlier still works; Refresh redraws it.
 */
export class Models {
  constructor(private readonly catalog: ModelCatalog) {}
  private get words() {
    return this.catalog.immediate
      ? { hint: 'Choose a model and effort, then Apply. Changes apply from the next response.', saved: 'Saved. It applies from the next response, also in a turn that is running.' }
      : { hint: 'Choose a model and effort, then Apply. Changes affect subsequent turns.', saved: 'Saved for subsequent turns. Any current turn keeps its existing settings.' };
  }
  private async now(binding: Binding) {
    const epoch = this.catalog.epoch();
    const current = await this.catalog.read(binding, epoch);
    return { epoch, current, models: await this.catalog.list(current, epoch) };
  }
  private draw(current: Settings, models: ModelOption[], model: string | null, effort: string | null, notice: string, page?: number): ModelPicker {
    const selected = model === null ? -1 : models.findIndex(m => m.model === model);
    const pages = Math.max(1, Math.ceil(models.length / 25));
    return { current, models, selected, effort: selected < 0 ? null : effort, notice,
      page: Math.min(pages - 1, Math.max(0, page ?? Math.floor(Math.max(selected, 0) / 25))) };
  }
  async open(binding: Binding): Promise<ModelPicker> {
    const { current, models } = await this.now(binding);
    const shown = models.find(m => m.model === current.model);
    // An effort the agent did not report stays unset until one is chosen.
    const effort = shown?.supportedReasoningEfforts.find(o => o.reasoningEffort === current.effort)?.reasoningEffort ?? null;
    return this.draw(current, models, current.model, effort, this.words.hint);
  }
  async act(binding: Binding, control: ModelControl, value?: string): Promise<ModelPicker> {
    if (control.action === 'refresh') return this.open(binding);
    const { epoch, current, models } = await this.now(binding);
    const byKey = (key: string | null) => key === null ? undefined : models.find(m => modelKey(m.model) === key);
    let chosen = byKey(control.model); let effort = control.effort; let page = control.page; let notice = this.words.hint;
    if (control.model !== null && !chosen) notice = 'The model chosen earlier is no longer offered. Choose one from the current list.';
    if (control.action === 'model') {
      const picked = byKey(value ?? null);
      if (picked) { chosen = picked; effort = selectedEffort(picked, effort); }
      else notice = 'That model is no longer offered. Choose one from the current list.';
    } else if (control.action === 'effort') {
      if (chosen?.supportedReasoningEfforts.some(o => o.reasoningEffort === value)) effort = value!;
      else notice = 'That effort is not offered for this model. Choose another.';
    } else if (control.action === 'prev' || control.action === 'next') {
      page = pageBounds(models.length, 25, page + (control.action === 'next' ? 1 : -1)).index;
    } else if (control.action === 'apply') {
      if (!chosen) return this.draw(current, models, null, null, notice === this.words.hint ? 'Choose a model, then Apply.' : notice, page);
      if (effort !== null && !chosen.supportedReasoningEfforts.some(o => o.reasoningEffort === effort))
        {return this.draw(current, models, chosen.model, selectedEffort(chosen, null), 'That effort is not offered for this model. Choose another.', page);}
      if (current.model === chosen.model && (effort === null || current.effort === effort))
        {return this.draw(current, models, chosen.model, effort, 'These settings are already active.', page);}
      // After an uncertain response the agent may already have taken the change, so it is reported as uncertain.
      try {
        await this.catalog.apply(binding, { model: chosen.model, effort }, epoch);
        const confirmed = await this.catalog.read(binding, epoch);
        const taken = confirmed.provider === current.provider && confirmed.model === chosen.model && (effort === null || confirmed.effort === effort);
        return this.draw(confirmed, models, chosen.model, effort, taken ? this.words.saved
          : 'The session reports different settings from the ones chosen. The current ones are shown above.', page);
      } catch {
        return this.draw(current, models, chosen.model, effort, 'Could not confirm the model change. Choose Refresh to see the current settings before trying again.', page);
      }
    }
    return this.draw(current, models, chosen?.model ?? null, effort, notice, page);
  }
}

export function modelPickerPayload(picker: ModelPicker) {
  const selected = picker.models[picker.selected];
  const effort = picker.effort !== null && encodeURIComponent(picker.effort).length <= 40 ? encodeURIComponent(picker.effort) : '-';
  const id = (action: ModelAction) => `dx:model:${action}:${picker.page}:${selected ? modelKey(selected.model) : '-'}:${effort}`;
  const { items: models, pages, start } = pageOf(picker.models, 25, picker.page);
  const modelMenu = new StringSelectMenuBuilder().setCustomId(id('model'))
    .setPlaceholder(pages > 1 ? `Model · page ${picker.page + 1}/${pages}` : 'Model').setDisabled(!models.length)
    .addOptions(models.length ? models.map((m, i) => ({ label: compact(m.displayName || m.model, 100), value: modelKey(m.model),
      ...(m.description ? { description: compact(m.description, 100) } : {}), default: picker.selected === start + i }))
      : [{ label: 'No models available', value: 'none' }]);
  const efforts = selected?.supportedReasoningEfforts ?? [];
  const effortMenu = new StringSelectMenuBuilder().setCustomId(id('effort')).setPlaceholder('Reasoning effort').setDisabled(!efforts.length)
    .addOptions(efforts.length ? efforts.map(o => ({ label: compact(o.reasoningEffort, 100), value: o.reasoningEffort,
      ...(o.description ? { description: compact(o.description, 100) } : {}), default: picker.effort === o.reasoningEffort }))
      : [{ label: selected ? 'No reasoning options' : 'Choose a model first', value: 'none' }]);
  const buttons = actionRow(
    discordButton(id('apply'), 'Apply', ButtonStyle.Primary).setDisabled(!selected),
    discordButton(id('refresh'), 'Refresh'));
  if (pages > 1) {buttons.addComponents(
    discordButton(id('prev'), 'Previous').setDisabled(!picker.page),
    discordButton(id('next'), 'Next').setDisabled(picker.page === pages - 1));}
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
