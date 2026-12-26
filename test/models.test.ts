import { afterEach, expect, setSystemTime, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { ComponentType, MessageFlags, type Interaction } from 'discord.js';
import { Bridge } from '../src/bridge.js';
import { DiscordAdapter } from '../src/discord.js';
import { Store } from '../src/store.js';
import { modelKey, modelPickerPayload, parseModelControl, type ModelAction, type ModelControl, type ModelOption, type ModelPicker } from '../src/models.js';
import type { Config } from '../src/config.js';
import type { Binding, CodexPort, JsonObject, Thread } from '../src/types.js';

const config: Config = { guildId: 'guild', channelId: 'index', sessionForumId: '300000000000000001', allowedUserIds: ['alice', 'bob'], approverUserIds: ['alice'],
  autoDiscover: false, projectRoots: ['/work'], socketPath: '/unused', stateDir: '/unused' };
const binding: Binding = { threadId: 't1', channelId: 'c1', parentThreadId: null, label: 'Project', cwd: '/work/project', since: 0, initialTurnId: null, checkpoint: null };
const model = (name: string, efforts = ['low', 'high', 'xhigh'], defaultEffort = 'low'): ModelOption => ({ id: name, model: name,
  displayName: name.toUpperCase(), description: `Description of ${name}`, hidden: false,
  supportedReasoningEfforts: efforts.map(reasoningEffort => ({ reasoningEffort, description: `${reasoningEffort} reasoning` })), defaultReasoningEffort: defaultEffort });
class FakeCodex extends EventEmitter implements CodexPort {
  connected = true; epoch = 'first';
  thread: Thread & { modelProvider: string } = { id: 't1', cwd: '/work/project', model: 'model-a', reasoningEffort: 'xhigh', modelProvider: 'openai', status: { type: 'idle' } };
  models = [model('model-a'), model('model-b', ['low', 'medium'], 'medium'), { ...model('hidden'), hidden: true }];
  calls: Array<{ method: string; params: JsonObject }> = [];
  pageSize = 100;
  afterWrite?: () => Promise<void>;
  async request<T>(method: string, params: JsonObject = {}): Promise<T> {
    this.calls.push({ method, params });
    let result: unknown;
    if (method === 'thread/read') result = { thread: structuredClone(this.thread) };
    else if (method === 'model/list') {
      const offset = Number(params.cursor ?? 0);
      result = { data: structuredClone(this.models.slice(offset, offset + this.pageSize)),
        nextCursor: offset + this.pageSize < this.models.length ? String(offset + this.pageSize) : null };
    } else if (method === 'thread/settings/update') {
      this.thread.model = params.model as string | null;
      if (params.effort !== undefined) this.thread.reasoningEffort = params.effort as string | null;
      await this.afterWrite?.();
      result = {};
    } else throw new Error(`Unexpected method: ${method}`);
    return result as T;
  }
  async respond(): Promise<void> {}
  writes() { return this.calls.filter(c => c.method === 'thread/settings/update'); }
}
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { setSystemTime(); for (const fn of cleanup.splice(0).toReversed()) await fn(); });
interface RawComponent { type: ComponentType; custom_id?: string; components?: RawComponent[] }
interface PickerReply { flags: number; components: Array<{ toJSON(): { components: RawComponent[] } }> }
interface PickerResponses { defer?: PickerReply; update?: boolean; edit?: PickerReply; reply?: PickerReply }
function interaction(kind: 'command' | 'select' | 'button', customId = '', value = '') {
  const responses: PickerResponses = {};
  const event = { commandName: 'diswarm', guildId: 'guild', channelId: 'c1', user: { id: 'alice' }, customId, values: [value],
    options: { getSubcommand: () => 'model' }, isChatInputCommand: () => kind === 'command', isButton: () => kind === 'button',
    isStringSelectMenu: () => kind === 'select', isModalSubmit: () => false, deferred: false, replied: false,
    deferReply: async (p: PickerReply) => { responses.defer = p; event.deferred = true; },
    deferUpdate: async () => { responses.update = true; event.deferred = true; },
    editReply: async (p: PickerReply) => { responses.edit = p; }, reply: async (p: PickerReply) => { responses.reply = p; } };
  return { event: event as unknown as Interaction, responses };
}
function controlId(response: PickerResponses, action: string): string {
  return response.edit!.components[0]!.toJSON().components
    .filter(c => c.type === ComponentType.ActionRow).flatMap(c => c.components ?? [])
    .find(c => parseModelControl(c.custom_id!).action === action)!.custom_id!;
}
function fixture() {
  const store = new Store(':memory:'); store.saveBinding({ ...binding });
  const codex = new FakeCodex();
  const chat = { checkThread: async () => {}, createThread: async () => 'new', send: async () => 'sent', edit: async () => {} };
  const bridge = new Bridge({ config, codex, store, chat, log: () => {} });
  cleanup.push(() => store.close(), () => bridge.stop());
  const act = (picker: ModelPicker, action: ModelAction, value?: string) => bridge.modelAction('c1', 'alice', control(picker, action), value);
  return { store, codex, bridge, act };
}
function controls(picker: ModelPicker) {
  const container = modelPickerPayload(picker).components[0]!.toJSON();
  return container.components.filter(c => c.type === ComponentType.ActionRow).flatMap(c => c.components);
}
/** What a click on one of the picker's controls sends, read from the picker as Discord shows it. */
function control(picker: ModelPicker, action: ModelAction): ModelControl {
  const ids = controls(picker).flatMap(c => 'custom_id' in c ? [c.custom_id] : []);
  return parseModelControl(ids.find(id => parseModelControl(id).action === action)!);
}

test('model and supported effort selections stay local until Apply, then update the same session for future turns', async () => {
  const { bridge, codex, store, act } = fixture();
  await bridge.codexSessions.notification({ method: 'turn/started', params: { threadId: 't1', turn: { id: 'old', status: 'inProgress' } } });
  let picker = await bridge.modelPicker('c1', 'alice');
  expect(picker.models.map(m => m.model)).toEqual(['model-a', 'model-b']);
  expect(picker.effort).toBe('xhigh');
  expect(codex.calls.find(c => c.method === 'model/list')!.params).toEqual({ cursor: null, limit: 100, includeHidden: false, modelProvider: 'openai' });
  picker = await act(picker, 'model', modelKey('model-b'));
  expect(picker.effort).toBe('medium');
  const effort = controls(picker).find(c => 'custom_id' in c && parseModelControl(c.custom_id).action === 'effort')!;
  expect('options' in effort && effort.options.map(o => o.label)).toEqual(['low', 'medium']);
  picker = await act(picker, 'effort', 'low');
  expect(codex.writes()).toHaveLength(0);
  picker = await act(picker, 'apply');
  expect(codex.writes()).toEqual([{ method: 'thread/settings/update', params: { threadId: 't1', model: 'model-b', effort: 'low' } }]);
  expect(picker.current).toEqual({ model: 'model-b', effort: 'low', provider: 'openai' });
  expect(picker.notice).toContain('Saved for subsequent turns');
  expect(store.binding('t1')!.channelId).toBe('c1');
  expect(store.binding('t1')!.model).toBe('model-b');
  expect(store.turnState('t1', 'old')!.model?.name).toBe('model-a');
  await bridge.codexSessions.notification({ method: 'turn/started', params: { threadId: 't1', turn: { id: 'next', status: 'inProgress' } } });
  expect(store.turnState('t1', 'next')!.model).toMatchObject({ name: 'model-b', effort: 'low' });
  expect((await act(picker, 'apply')).notice).toBe('These settings are already active.');
  expect(codex.writes()).toHaveLength(1);
  expect(codex.calls.some(c => /thread\/(start|resume|queue)/.test(c.method))).toBe(false);
});

test('model controls require an authorized contributor and an eligible session', async () => {
  const { bridge, codex } = fixture();
  await expect(bridge.modelPicker('c1', 'outsider')).rejects.toThrow('not configured');
  await expect(bridge.modelPicker('index', 'alice')).rejects.toThrow('linked Discord thread');
  expect(codex.calls).toHaveLength(0);
  const picker = await bridge.modelPicker('c1', 'bob'); // Contributors need not be approval operators.
  await expect(bridge.modelAction('c1', 'outsider', control(picker, 'apply'))).rejects.toThrow('not configured');
  codex.thread.cwd = '/private';
  await expect(bridge.modelAction('c1', 'bob', control(picker, 'apply'))).rejects.toThrow('outside');
  expect(codex.writes()).toHaveLength(0);
});

test('an unreported effort stays unset until the user selects one', async () => {
  const { bridge, codex, act } = fixture();
  codex.thread.reasoningEffort = null;
  let picker = await bridge.modelPicker('c1', 'alice');
  expect(picker.effort).toBeNull();
  expect(JSON.stringify(modelPickerPayload(picker))).toContain('Effort not reported');
  picker = await act(picker, 'apply');
  expect(codex.writes()).toHaveLength(0);
  picker = await act(picker, 'effort', 'low');
  await act(picker, 'apply');
  expect(codex.writes()[0]!.params.effort).toBe('low');
});

test('settings the session reports differently after Apply are shown as they are, not claimed as saved', async () => {
  const { bridge, codex, act } = fixture();
  const picker = await act(await bridge.modelPicker('c1', 'alice'), 'model', modelKey('model-b'));
  codex.afterWrite = async () => { codex.thread.modelProvider = 'other-provider'; };
  const after = await act(picker, 'apply');
  expect(after.notice).toBe('The session reports different settings from the ones chosen. The current ones are shown above.');
  expect(after.current.provider).toBe('other-provider');
  expect(codex.writes()).toHaveLength(1);
});

test('an earlier picker still works: an old menu, a setting changed elsewhere, a reconnect and a long wait apply the choice to the settings as they are now', async () => {
  const { bridge, codex, act } = fixture();
  const old = await bridge.modelPicker('c1', 'alice');
  let picker = await act(old, 'model', modelKey('model-b'));
  // The first picker's effort menu still answers, for the model it showed.
  expect(await act(old, 'effort', 'high')).toMatchObject({ selected: 0, effort: 'high' });
  // Settings changed elsewhere since the picker was drawn: the choice still applies.
  codex.thread.reasoningEffort = 'high';
  picker = await act(picker, 'apply');
  expect(codex.writes().at(-1)!.params).toEqual({ threadId: 't1', model: 'model-b', effort: 'medium' });
  picker = await act(picker, 'model', modelKey('model-a'));
  codex.epoch = 'second';
  setSystemTime(new Date(Date.now() + 16 * 60_000));
  picker = await act(picker, 'apply');
  expect(picker.notice).toContain('Saved');
  expect(codex.writes()).toHaveLength(2);
  // A model the agent stopped offering is named, not applied, and the current list is shown.
  const gone = await act(picker, 'model', modelKey('model-b'));
  codex.models = codex.models.filter(m => m.model !== 'model-b');
  expect(await act(gone, 'apply')).toMatchObject({ selected: -1, notice: 'The model chosen earlier is no longer offered. Choose one from the current list.' });
  expect(codex.writes()).toHaveLength(2);
});

test('choices the agent does not offer are named, not applied', async () => {
  const { bridge, codex, act } = fixture();
  let picker = await bridge.modelPicker('c1', 'alice');
  expect((await act(picker, 'model', 'ffffffffffff')).notice).toBe('That model is no longer offered. Choose one from the current list.');
  expect((await act(picker, 'effort', 'none')).notice).toBe('That effort is not offered for this model. Choose another.');
  picker = await act(picker, 'model', modelKey('model-b'));
  codex.models[1]!.supportedReasoningEfforts = [{ reasoningEffort: 'low', description: '' }];
  expect(await act(picker, 'apply')).toMatchObject({ notice: 'That effort is not offered for this model. Choose another.' });
  expect(codex.writes()).toHaveLength(0);
  expect(() => parseModelControl('dx:model:apply:0:zz:-')).toThrow('Unknown model control');
});

test('a second Apply of the same choice writes nothing more, and an uncertain response is reported, not retried', async () => {
  const { bridge, codex, act } = fixture();
  let picker = await act(await bridge.modelPicker('c1', 'alice'), 'model', modelKey('model-b'));
  let release!: () => void;
  let writing!: () => void;
  const started = new Promise<void>(resolve => { writing = resolve; });
  codex.afterWrite = () => new Promise<void>(resolve => { release = resolve; writing(); });
  const first = act(picker, 'apply');
  const duplicate = act(picker, 'apply');
  await started; release(); await first;
  expect((await duplicate).notice).toBe('These settings are already active.');
  expect(codex.writes()).toHaveLength(1);
  picker = await act(await bridge.modelPicker('c1', 'alice'), 'model', modelKey('model-a'));
  codex.afterWrite = async () => { throw new Error('Lost reply after accepted update'); };
  expect((await act(picker, 'apply')).notice).toContain('Could not confirm');
  expect(codex.writes()).toHaveLength(2);
  expect((await bridge.modelPicker('c1', 'alice')).current.model).toBe('model-a');
  expect(codex.writes()).toHaveLength(2);
});

test('provider catalog pagination fits Discord menus and keeps the selected model and effort intact', async () => {
  const { bridge, codex, act } = fixture();
  codex.models = Array.from({ length: 28 }, (_, i) => ({ ...model(`model-${i}`), displayName: 'M'.repeat(150), description: 'D'.repeat(200) }));
  codex.pageSize = 10;
  codex.thread.model = 'model-27';
  let picker = await bridge.modelPicker('c1', 'alice');
  expect(picker.page).toBe(1);
  expect(codex.calls.filter(c => c.method === 'model/list').map(c => c.params.cursor)).toEqual([null, '10', '20']);
  const options = controls(picker).filter(c => c.type === ComponentType.StringSelect).flatMap(c => c.options);
  expect(options).toHaveLength(6); // Three models on the final page, three efforts.
  expect(options.every(o => o.label.length <= 100 && (o.description?.length ?? 0) <= 100)).toBe(true);
  expect(controls(picker).every(c => !('custom_id' in c) || c.custom_id.length <= 100)).toBe(true);
  picker = await act(picker, 'prev');
  const menu = controls(picker)[0]!;
  expect('options' in menu && menu.options).toHaveLength(25);
  expect(picker.selected).toBe(27);
  expect(JSON.stringify(modelPickerPayload(picker))).toContain('Selected:');
  picker = await act(picker, 'model', modelKey('model-1'));
  expect(picker.effort).toBe('xhigh');
  expect(codex.writes()).toHaveLength(0);
});

test('opening and editing the private draft bypass the work queue while Apply waits for it', async () => {
  const { bridge, codex, act } = fixture();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const occupied = bridge.serial(() => gate);
  try {
    const picker = await act(await bridge.modelPicker('c1', 'alice'), 'model', modelKey('model-b'));
    const applied = act(picker, 'apply');
    await Promise.resolve();
    expect(codex.writes()).toHaveLength(0);
    release(); await occupied; await applied;
    expect(codex.writes()).toHaveLength(1);
  } finally { release(); }
});

test('a disconnect after a settings write reports uncertainty without replaying the mutation', async () => {
  const { bridge, codex, act } = fixture();
  const picker = await act(await bridge.modelPicker('c1', 'alice'), 'model', modelKey('model-b'));
  codex.afterWrite = async () => { codex.connected = false; codex.epoch = 'replacement'; };
  expect((await act(picker, 'apply')).notice).toContain('Could not confirm');
  expect(codex.writes()).toHaveLength(1);
  codex.connected = true;
  expect((await bridge.modelPicker('c1', 'alice')).current.model).toBe('model-b');
  expect(codex.writes()).toHaveLength(1);
});

test('unknown current models, empty catalogs and models without reasoning controls render valid disabled choices', async () => {
  const { bridge, codex, act } = fixture();
  codex.models = [model('simple', [])];
  let picker = await bridge.modelPicker('c1', 'alice');
  expect(picker.selected).toBe(-1);
  expect(controls(picker).find(c => 'custom_id' in c && parseModelControl(c.custom_id).action === 'apply')!.disabled).toBe(true);
  picker = await act(picker, 'model', modelKey('simple'));
  expect(controls(picker).find(c => 'custom_id' in c && parseModelControl(c.custom_id).action === 'effort')!.disabled).toBe(true);
  await act(picker, 'apply');
  expect(codex.writes()[0]!.params).toEqual({ threadId: 't1', model: 'simple' });
  codex.models = [];
  picker = await bridge.modelPicker('c1', 'alice');
  expect(controls(picker)[0]!.disabled).toBe(true);
  expect(() => modelPickerPayload(picker).components[0]!.toJSON()).not.toThrow();
});

test('Discord slash and select interactions edit one private model picker and Apply persists both choices', async () => {
  const { bridge, codex, store } = fixture();
  const adapter = new DiscordAdapter(config, store); adapter['bridge'] = bridge;
  cleanup.push(() => adapter.close());
  const command = interaction('command'); await adapter['interact'](command.event);
  expect(command.responses.defer!.flags).toBe(MessageFlags.Ephemeral);
  expect(command.responses.edit!.flags).toBe(MessageFlags.IsComponentsV2);
  const select = interaction('select', controlId(command.responses, 'model'), modelKey('model-b')); await adapter['interact'](select.event);
  expect(select.responses.update).toBe(true);
  const effort = interaction('select', controlId(select.responses, 'effort'), 'low'); await adapter['interact'](effort.event);
  expect(effort.responses.update).toBe(true);
  expect(codex.writes()).toHaveLength(0);
  const apply = interaction('button', controlId(effort.responses, 'apply')); await adapter['interact'](apply.event);
  expect(JSON.stringify(apply.responses.edit)).toContain('Saved for subsequent turns');
  expect(codex.writes()[0]!.params).toEqual({ threadId: 't1', model: 'model-b', effort: 'low' });
  // The same Apply clicked again later, as from an old message, answers with the settings as they are.
  const again = interaction('button', controlId(effort.responses, 'apply')); await adapter['interact'](again.event);
  expect(JSON.stringify(again.responses.edit)).toContain('These settings are already active.');
  const forged = interaction('select', controlId(apply.responses, 'apply'), '0'); await adapter['interact'](forged.event);
  expect(forged.responses.reply!.flags & MessageFlags.Ephemeral).toBe(MessageFlags.Ephemeral);
  expect(JSON.stringify(forged.responses.reply!.components)).toContain('Unknown model control');
  expect(codex.writes()).toHaveLength(1);
  expect(() => parseModelControl('dx:model:token:1:apply:extra')).toThrow();
});
