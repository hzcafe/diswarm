import type { BoardSpaces } from './board-spaces.js';
import type { SpacePanel } from './discord-spaces.js';
import { discordButton, indexedSelect, textInput, type ControlRows as Rows } from './components.js';
import { compact } from './render.js';
import { pageOf } from './pagination.js';
import {
  type APIEmbed,
  TextInputStyle
} from 'discord.js';

export type { Rows };
export const button = (label: string, action: string, key: string) =>
  discordButton('dx:space:' + action + ':' + key, label);
type SpaceButton = [label: string, action: string] | [label: string, action: string, visible: boolean];
export function buttonsFor(token: string, ...options: SpaceButton[]) {
  return options.filter(([, , visible = true]) => visible).map(([label, action]) => button(label, action, token));
}
export { buttonRow as row } from './components.js';
export const select = (label: string, action: string, key: string, values: string[]) =>
  indexedSelect('dx:space:' + action + ':' + key, label, values);
export function selectRows(label: string, action: string, key: string, values: string[]): Rows {
  return values.length ? [select(label, action, key, values)] : [];
}
type ChoicePage<S> = { state: S; save: (page: S & { choices: string[]; next?: string }) => string; next?: string | null };
export function choiceMenu<S extends object>(label: string, action: string, options: ReadonlyArray<{ id: string; label: string }>,
  { state, save, next }: ChoicePage<S>) {
  const token = save({ ...state, choices: options.map(option => option.id), next: next ?? undefined });
  return { token, rows: selectRows(label, action, token, options.map(option => option.label)) };
}
export type FieldOptions = { long?: boolean; required?: boolean };
export const field = (key: string, label: string, max: number, { long = false, required = true }: FieldOptions = {}) =>
  textInput(key, label, max, long ? TextInputStyle.Paragraph : TextInputStyle.Short).setRequired(required);

type ListPaging = { size: number; current: number; action: string | undefined; previous: string; next: string };
export function listPage<T>(items: T[], { size, current, action, previous, next }: ListPaging) {
  const step = action === next ? 1 : action === previous ? -1 : 0;
  const { index, items: slice, more: hasMore } = pageOf(items, size, current + step);
  return {
    index, items: slice,
    buttons(token: string, back = 'Previous', more = 'Next') {
      return buttonsFor(token, [back, previous, index > 0], [more, next, hasMore]);
    }
  };
}

export function panelValue<T>(value: T | undefined, error: string): T {
  if (!value) throw new Error(error);
  return value;
}

type PanelFile = { name: string; attachment: Buffer };
type SpaceViewContext = {
  spaces: BoardSpaces;
  manager: boolean;
  jsonFile: (name: string, value: unknown) => PanelFile;
  panel: SpacePanel;
  item?: string;
  value: (field: string) => string;
  key: string;
  nav: string;
  save: (panel: Omit<SpacePanel, 'kind' | 'board' | 'identity' | 'prefix' | 'path'>) => string;
  show: (title: string, rows: Rows, embeds?: APIEmbed[], files?: PanelFile[]) => Promise<void>;
};

type BoardPanel = SpaceViewContext & {
  board: { readonly reader: { member: string }; readonly name: string };
};
type ChannelPanel = SpaceViewContext & {
  contextReader: { member: string; context: string };
  channel: { readonly reader: { member: string }; readonly name: string; readonly path: string };
  rights: Awaited<ReturnType<BoardSpaces['explain']>>;
  cursorFor: (nextAction: string) => string | undefined;
  request: string;
};
export type ChannelView = (context: ChannelPanel) => Promise<void>;
export type BoardView = (context: BoardPanel) => Promise<void>;

function viewActions<Context>() {
  return <A extends string>(actions: A[], render: (ctx: Context, action: A) => Promise<void>) =>
    actions.map(action => [action, (ctx: Context) => render(ctx, action)] as const);
}
export const on = viewActions<ChannelPanel>();
export const onBoard = viewActions<BoardPanel>();
export const channelLabel = (path: string) => '`' + compact(path, 300) + '`';
export const channelButton = (nav: string) => button('Channel', 'latest', nav);
