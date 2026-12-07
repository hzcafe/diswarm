import { randomUUID } from 'node:crypto';
import type { Store } from './store.js';

type Group = { id: string; name: string; collapsed: boolean; channels: string[] };
type Preferences = { groups: Group[]; ranks: [string, string][]; hideArchived?: boolean };
type Snapshot = { version: number; data: string; request: string; operation: string };
type ChannelLayout = { version: number; groups: Group[]; ungrouped: string[]; hideArchived: boolean; archived: string[] };
export type LayoutChange =
  | { action: 'archive-filter'; hide: boolean }
  | { action: 'create'; name: string }
  | { action: 'rename'; group: string; name: string }
  | { action: 'collapse'; group: string; collapsed: boolean }
  | { action: 'remove'; group: string }
  | { action: 'move-group'; group: string; direction: -1 | 1 }
  | { action: 'assign'; path: string; destination: string | null }
  | { action: 'move-channel'; path: string; direction: -1 | 1 };
export type LayoutEdit = { version: number; request: string; change: LayoutChange };

export class StaleChannelLayout extends Error {
  constructor() {
    super('Your layout changed on another interaction. Reopen My channels.');
  }
}

function groupName(value: string) {
  const name = value.trim().normalize('NFC');
  if (!name || name.length > 80 || /[\u0000-\u001f\u007f]/.test(value))
    throw Error('Use a group name of 1–80 characters without control characters.');
  return name;
}

function visibleLayout(prefs: Preferences, readable: Set<string>, version: number, archived: Set<string>): ChannelLayout {
  const visible = (path: string) => readable.has(path) && !(prefs.hideArchived && archived.has(path));
  const grouped = new Set(prefs.groups.flatMap((group) => group.channels));
  const ranks = new Map(prefs.ranks);
  const rank = (path: string) => ranks.get(path) ?? path;
  const ungrouped = [...readable].filter((path) => visible(path) && !grouped.has(path));
  ungrouped.sort((a, b) => {
    const first = rank(a),
      second = rank(b);
    if (first === second) return 0;
    return first < second ? -1 : 1;
  });
  return {
    version, hideArchived: !!prefs.hideArchived, archived: [...archived].filter(visible),
    groups: prefs.groups.map((group) => ({ ...group, channels: group.channels.filter(visible) })),
    ungrouped
  };
}

function swap<T>(values: T[], first: T, second: T) {
  const a = values.indexOf(first),
    b = values.indexOf(second);
  values[a] = second;
  values[b] = first;
}

function apply(prefs: Preferences, readable: Set<string>, change: LayoutChange, archived: Set<string>) {
  if (change.action === 'archive-filter') { prefs.hideArchived=change.hide; return; }
  if (change.action === 'create') {
    if (prefs.groups.length >= 50) throw Error('A personal layout can have up to 50 groups.');
    prefs.groups.push({ id: randomUUID(), name: groupName(change.name), collapsed: false, channels: [] });
    return;
  }
  if ('group' in change) {
    const index = prefs.groups.findIndex((group) => group.id === change.group),
      group = prefs.groups[index];
    if (!group) throw new StaleChannelLayout();
    switch (change.action) {
      case 'rename':
        group.name = groupName(change.name);
        break;
      case 'collapse':
        group.collapsed = change.collapsed;
        break;
      case 'remove':
        prefs.groups.splice(index, 1);
        break;
      case 'move-group': {
        const neighbor = prefs.groups[index + change.direction];
        if (neighbor) swap(prefs.groups, group, neighbor);
        break;
      }
    }
    return;
  }
  const path = change.path;
  if (!readable.has(path) || (prefs.hideArchived && archived.has(path))) throw Error('This Board or channel is unavailable.');
  const current = prefs.groups.find((group) => group.channels.includes(path));
  if (change.action === 'assign') {
    const target = prefs.groups.find((group) => group.id === change.destination);
    if (change.destination !== null && !target) throw Error('Reopen the destination group.');
    if (current === target) return;
    if (target && !current && prefs.groups.reduce((total, group) => total + group.channels.length, 0) >= 1000)
      throw Error('A personal layout can group up to 1,000 channels.');
    if (current) current.channels.splice(current.channels.indexOf(path), 1);
    target?.channels.push(path);
    return;
  }
  const visible = current?.channels.filter((p) => readable.has(p) && !(prefs.hideArchived && archived.has(p))) ?? visibleLayout(prefs, readable, 0, archived).ungrouped;
  const neighbor = visible[visible.indexOf(path) + change.direction];
  if (!neighbor) return;
  if (current) {
    swap(current.channels, path, neighbor);
  } else {
    // Swap only these two native sort positions, even if they live thousands of channels into the list.
    const ranks = new Map(prefs.ranks),
      a = ranks.get(path) ?? path,
      b = ranks.get(neighbor) ?? neighbor;
    if (path === b) ranks.delete(path);
    else ranks.set(path, b);
    if (neighbor === a) ranks.delete(neighbor);
    else ranks.set(neighbor, a);
    if (ranks.size > 1000) throw Error('A personal layout can customize up to 1,000 ungrouped channel positions.');
    prefs.ranks = [...ranks];
  }
}

export function personalChannels(
  store: Store,
  space: string,
  member: string,
  readable: Set<string>,
  edit?: LayoutEdit,
  archived = new Set<string>()
) {
  const snapshot = store.db.query<Snapshot, [string, string]>(
    'SELECT version,data,request,operation FROM board_channel_layouts WHERE space=? AND member=?'
  );
  const load = () => snapshot.get(space, member);
  const unpack = (saved: Snapshot | null): Preferences => (saved ? JSON.parse(saved.data) : { groups: [], ranks: [] });
  if (!edit) {
    const saved = load();
    return visibleLayout(unpack(saved), readable, saved?.version ?? 0, archived);
  }
  return store.db
    .transaction(() => {
      const saved = load(),
        version = saved?.version ?? 0,
        prefs = unpack(saved);
      const operation = JSON.stringify([edit.version, edit.change]);
      if (saved?.request === edit.request && saved.operation === operation)
        return visibleLayout(prefs, readable, version, archived);
      if (edit.version !== version || saved?.request === edit.request) throw new StaleChannelLayout();
      apply(prefs, readable, edit.change, archived);
      store.db
        .query(
          `INSERT INTO board_channel_layouts(space,member,version,data,request,operation) VALUES(?,?,?,?,?,?)
      ON CONFLICT(space,member) DO UPDATE SET version=excluded.version,data=excluded.data,request=excluded.request,operation=excluded.operation`
        )
        .run(space, member, version + 1, JSON.stringify(prefs), edit.request, operation);
      return visibleLayout(prefs, readable, version + 1, archived);
    })
    .immediate();
}
