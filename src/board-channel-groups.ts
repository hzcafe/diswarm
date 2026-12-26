import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import type { Store } from './store.js';

const group = z.looseObject({ id: z.string(), name: z.string(), collapsed: z.boolean(), channels: z.array(z.string()) });
const preferences = z.looseObject({
  groups: z.array(group), ranks: z.array(z.tuple([z.string(), z.string()])), hideArchived: z.boolean().optional()
});
type Preferences = z.infer<typeof preferences>;
type Snapshot = { version: number; data: string; request: string; operation: string };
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
    {throw new Error('Use a group name of 1–80 characters without control characters.');}
  return name;
}

function visiblePaths(prefs: Preferences, readable: Set<string>, archived: Set<string>) {
  return prefs.hideArchived ? new Set([...readable].filter(path => !archived.has(path))) : readable;
}

function ungrouped(prefs: Preferences, visible: Set<string>) {
  const grouped = new Set(prefs.groups.flatMap(group => group.channels));
  const ranks = new Map(prefs.ranks);
  return [...visible].filter(path => !grouped.has(path)).sort((a, b) => {
    const first = ranks.get(a) ?? a; const second = ranks.get(b) ?? b;
    return first === second ? 0 : first < second ? -1 : 1;
  });
}

function swap<T>(values: T[], first: T, second: T) {
  const a = values.indexOf(first);
    const b = values.indexOf(second);
  values[a] = second;
  values[b] = first;
}

function apply(prefs: Preferences, visible: Set<string>, change: LayoutChange) {
  if (change.action === 'archive-filter') { prefs.hideArchived=change.hide; return; }
  if (change.action === 'create') {
    if (prefs.groups.length >= 50) throw new Error('A personal layout can have up to 50 groups.');
    prefs.groups.push({ id: randomUUID(), name: groupName(change.name), collapsed: false, channels: [] });
    return;
  }
  if ('group' in change) {
    const index = prefs.groups.findIndex((group) => group.id === change.group);
      const group = prefs.groups[index];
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
  if (!visible.has(path)) throw new Error('This Board or channel is unavailable.');
  const current = prefs.groups.find((group) => group.channels.includes(path));
  if (change.action === 'assign') {
    const target = prefs.groups.find((group) => group.id === change.destination);
    if (change.destination !== null && !target) throw new Error('Reopen the destination group.');
    if (current === target) return;
    if (target && !current && prefs.groups.reduce((total, group) => total + group.channels.length, 0) >= 1000)
      {throw new Error('A personal layout can group up to 1,000 channels.');}
    if (current) current.channels.splice(current.channels.indexOf(path), 1);
    target?.channels.push(path);
    return;
  }
  const siblings = current?.channels.filter(p => visible.has(p)) ?? ungrouped(prefs, visible);
  const neighbor = siblings[siblings.indexOf(path) + change.direction];
  if (!neighbor) return;
  if (current) {
    swap(current.channels, path, neighbor);
  } else {
    // Swap only these two native sort positions, even if they live thousands of channels into the list.
    const ranks = new Map(prefs.ranks);
      const a = ranks.get(path) ?? path;
      const b = ranks.get(neighbor) ?? neighbor;
    if (path === b) ranks.delete(path);
    else ranks.set(path, b);
    if (neighbor === a) ranks.delete(neighbor);
    else ranks.set(neighbor, a);
    if (ranks.size > 1000) throw new Error('A personal layout can customize up to 1,000 ungrouped channel positions.');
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
  function layout(edit?: LayoutEdit) {
    const saved = store.db.query<Snapshot, [string, string]>(
      'SELECT version,data,request,operation FROM board_channel_layouts WHERE space=? AND member=?'
    ).get(space, member);
    const prefs: Preferences = saved ? preferences.parse(JSON.parse(saved.data)) : { groups: [], ranks: [] };
    let version = saved?.version ?? 0;
    if (edit) {
      const operation = JSON.stringify([edit.version, edit.change]);
      if (saved?.request === edit.request) {
        if (saved.operation !== operation) throw new StaleChannelLayout();
      } else {
        if (edit.version !== version) throw new StaleChannelLayout();
        apply(prefs, visiblePaths(prefs, readable, archived), edit.change);
        version++;
        store.db.query(
          `INSERT INTO board_channel_layouts(space,member,version,data,request,operation) VALUES(?,?,?,?,?,?)
           ON CONFLICT(space,member) DO UPDATE SET version=excluded.version,data=excluded.data,request=excluded.request,operation=excluded.operation`
        ).run(space, member, version, JSON.stringify(prefs), edit.request, operation);
      }
    }
    const visible = visiblePaths(prefs, readable, archived);
    return {
      version, hideArchived: !!prefs.hideArchived, archived: [...archived].filter(path => visible.has(path)),
      groups: prefs.groups.map(group => ({ ...group, channels: group.channels.filter(path => visible.has(path)) })),
      ungrouped: ungrouped(prefs, visible)
    };
  }
  return edit ? store.db.transaction(layout).immediate(edit) : layout();
}
