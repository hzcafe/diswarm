import { cursorPage } from './pagination.js';
import type { Task } from './board.js';
import type { BoardService } from './board-service.js';
import type { BoardSearch, DirectoryEntry, SearchScope } from './board-search.js';

interface Binding { channel: string; recordAfter: string }
type Selection = () => Array<{ task: Task; binding: Binding[] }>;
type Participants = ReturnType<BoardSearch['participants']>;
type PostInfo = boolean | { name?: string };

export interface DirectoryRequest { cursor?: string; member?: string; guard?: () => Promise<void>; signal?: AbortSignal }
export interface DirectoryHost {
  board: BoardService;
  search: BoardSearch;
  taskIds: () => string[];
  resume: (cursor: string) => { text: string; after: string };
  save: (after: string) => string;
  selection: (ids: Iterable<string>, access: (channel: string) => Promise<boolean>) => Promise<Selection>;
  searchScope: (task: Task) => SearchScope;
  prepare: (signal?: AbortSignal) => Promise<void>;
}
interface Lookup extends DirectoryRequest { context: string; text: string }

const entryKey = (item: DirectoryEntry) => item.kind + '/' + item.id;

/** Remembers each post's audience answer, or its directory name when no member is asking. */
class PostCache {
  private readonly posts = new Map<string, PostInfo>();
  constructor(private readonly board: BoardService, private readonly member: string | undefined, private readonly signal?: AbortSignal) {}
  async access(id: string) {
    this.signal?.throwIfAborted();
    if (!this.posts.has(id)) {
      const info = this.member ? await this.board.postAccess(this.member, id, 'read') : { name: (await this.board.directoryNames('post', id))[0] };
      this.posts.set(id, info);
    }
    return !!this.posts.get(id);
  }
  get(id: string) { return this.posts.get(id); }
  clear() { this.posts.clear(); }
}

function directoryIds(host: DirectoryHost, member: string | undefined, context: string) {
  return member || context === 'all' ? host.taskIds() : [context];
}

async function actorAliases(board: BoardService, participants: Participants, signal?: AbortSignal) {
  const aliases = new Map<string, string[]>();
  for (const { actor: id } of participants) {
    signal?.throwIfAborted();
    if (/^discord:\d{1,20}$/.test(id)) aliases.set(id, await board.directoryNames('actor', id.slice(8)));
  }
  return aliases;
}

async function recheckMember(posts: PostCache, context: string, current: ReturnType<Selection>) {
  const channels = new Set(current.flatMap(({ binding }) => binding.map(b => b.channel)));
  posts.clear();
  if (!await posts.access(context)) throw new Error('The directory is unavailable here.');
  for (const channel of channels) await posts.access(channel);
}

function postEntries(current: ReturnType<Selection>, posts: PostCache, needle: string): DirectoryEntry[] {
  return current.flatMap(({ task }): DirectoryEntry[] => {
    if (!task.channel) return [];
    const info = posts.get(task.channel);
    const name = (typeof info === 'object' && info.name) || task.text;
    return [name, task.channel].some(v => v.toLowerCase().includes(needle)) ? [{ kind: 'post', id: task.channel, name }] : [];
  });
}

function actorEntries(participants: Participants, aliases: Map<string, string[]>, needle: string): DirectoryEntry[] {
  return participants.flatMap(({ actor: id, name }): DirectoryEntry[] => {
    const aliasesForActor = aliases.get(id) ?? [];
    const names = [name, ...aliasesForActor, id];
    return names.some(value => value?.toLowerCase().includes(needle))
      ? [{ kind: 'actor', id, name: name || (aliasesForActor[0] ?? id) }] : [];
  });
}

function startAfter(host: DirectoryHost, { text, cursor }: Lookup) {
  const needle = text.trim().toLowerCase();
  if (!needle || needle.length > 100) throw new Error('Enter 1–100 characters of a post name, participant name or ID.');
  const saved = cursor ? host.resume(cursor) : undefined;
  if (saved && saved.text !== text) throw new Error('Open the original directory search again.');
  return { needle, after: saved?.after ?? '' };
}

export async function directory(host: DirectoryHost, lookup: Lookup) {
  const { board, search } = host;
  const { context, member, guard, signal } = lookup;
  const { needle, after } = startAfter(host, lookup);
  const posts = new PostCache(board, member, signal);
  const access = (id: string) => posts.access(id);
  if (member && !await access(context)) throw new Error('Open the directory in the task forum.');
  await host.prepare(signal);
  const selection = await host.selection(directoryIds(host, member, context), access);
  const current = () => selection().filter(({ binding }) => binding.every(({ channel }) => posts.get(channel)));
  const participants = () => search.participants(current().map(({ task }) => host.searchScope(task)));
  const aliases = await actorAliases(board, participants(), signal);
  if (member) await recheckMember(posts, context, current());
  await guard?.();
  signal?.throwIfAborted();
  board.checkOpen();
  const entries = [...postEntries(current(), posts, needle), ...actorEntries(participants(), aliases, needle)];
  const page = entries.filter(item => entryKey(item) > after).toSorted((a, b) => entryKey(a) < entryKey(b) ? -1 : 1);
  const { items, next } = cursorPage(page, 5, last => host.save(entryKey(last)));
  return { entries: items, next };
}
