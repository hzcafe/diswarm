import type { SDKSessionInfo, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { ClaudeCore } from './claude-sdk-state.js';
import { compact } from './render.js';
import type { Binding } from './types.js';

const otherClaudeHarnesses = ['claude-swarm', 'claude'];
const discoveryMs = 15_000;
const discoveryMeta = 'claude-sdk:discover-since';
const sessionUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
type SavedSession = SDKSessionInfo & { cwd: string };
type Images = Exclude<SDKUserMessage['message']['content'], string>;
type MediaType = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
const mediaTypes: readonly string[] = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] satisfies MediaType[];
const isMediaType = (value: string | undefined): value is MediaType => value !== undefined && mediaTypes.includes(value);

function imageUrl(image: unknown): string {
  return typeof image === 'object' && image !== null && 'url' in image && typeof image.url === 'string' ? image.url : '';
}

/** The images of a Discord input, as the content blocks Claude reads. */
export function inputImages(stored: string): Images {
  const images: unknown = JSON.parse(stored);
  if (!Array.isArray(images)) return [];
  return images.flatMap((image: unknown) => {
    const [, mediaType, data] = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/=]+)$/.exec(imageUrl(image)) ?? [];
    return isMediaType(mediaType) && data !== undefined ? [{ type: 'image' as const, source: { type: 'base64' as const, media_type: mediaType, data } }] : [];
  });
}

/** Saved Claude sessions: the ones that may be linked, and discovery of new ones. */
export class ClaudeSessionLinks {
  private discovery?: ReturnType<typeof setInterval>;
  private discovering = false;
  /** Sessions discovery tried and could not link, so it does not retry them every poll. */
  private readonly undiscoverable = new Set<string>();

  constructor(private readonly core: ClaudeCore) {}

  start(): void {
    if (!this.core.host.config.autoDiscover) return;
    this.discovery = setInterval(() => void this.discover(), discoveryMs);
    void this.discover();
  }
  stop(): void {
    if (this.discovery) clearInterval(this.discovery);
    this.discovery = undefined;
  }

  private discoverable(sessions: SDKSessionInfo[], since: number): SavedSession[] {
    const workers = this.core.host.config.swarm?.workspaceRoot;
    const inWorkers = (cwd: string) => !!workers && (cwd === workers || cwd.startsWith(workers + '/'));
    return this.savedSessions(sessions, true).filter(s => (s.createdAt ?? 0) >= since
      && !s.archived && !this.undiscoverable.has(s.sessionId) && this.core.host.eligible(s) && !inWorkers(s.cwd));
  }
  private async linkDiscovered(fresh: SavedSession[]): Promise<number> {
    const { core } = this;
    let linked = 0;
    for (const s of fresh) {
      if (linked >= 5) break;
      if (await core.sdk.openElsewhere(s.sessionId)) continue;
      try {
        await core.host.serial(() => this.link(s.sessionId));
        linked++;
        core.log('Discovered Claude session ' + s.sessionId);
      } catch (error) {
        this.undiscoverable.add(s.sessionId);
        core.log('Claude session discovery ' + s.sessionId + ': ' + String(error));
      }
    }
    return linked;
  }
  /**
   * With `autoDiscover`, link Claude sessions created since discovery was first enabled, once no
   * terminal has them open. Older saved sessions stay in `/diswarm sessions`; linking all of them would flood Discord.
   */
  async discover(): Promise<void> {
    if (this.discovering) return;
    this.discovering = true;
    const { store } = this.core;
    try {
      let since = Number(store.getMeta(discoveryMeta));
      if (!since) { since = Date.now(); store.setMeta(discoveryMeta, String(since)); }
      const fresh = this.discoverable(await this.core.sdk.listSessions({ limit: 200 }), since);
      if (fresh.length && await this.linkDiscovered(fresh)) await this.core.host.flush();
    } catch (error) { this.core.log('Claude session discovery: ' + String(error)); }
    finally { this.discovering = false; }
  }

  private excludedSessionIds(includeLinked: boolean) {
    const { id } = this.core;
    const excluded = new Set<string>();
    for (const binding of this.core.store.bindings()) {
      const ref = binding.harness;
      if (ref && otherClaudeHarnesses.includes(ref.id)) excluded.add(ref.nativeId);
      if (includeLinked && binding.threadId.startsWith(id + '/')) excluded.add(binding.threadId.slice(id.length + 1));
    }
    return excluded;
  }
  private savedSessions(sessions: SDKSessionInfo[], onlyUnlinked: boolean) {
    const excluded = this.excludedSessionIds(onlyUnlinked);
    return sessions.filter((s): s is SavedSession => !!s.cwd && sessionUuid.test(s.sessionId) && !excluded.has(s.sessionId));
  }
  async list() {
    const { core } = this;
    return this.savedSessions(await core.sdk.listSessions({ limit: 200 }), false).map(s => ({ id: s.sessionId, cwd: s.cwd, name: s.customTitle || compact(s.summary, 80),
      status: { type: core.lives.has(core.id + '/' + s.sessionId) ? 'active' : 'notLoaded' } }));
  }
  async link(nativeId: string): Promise<Binding> {
    const { core } = this;
    if (!sessionUuid.test(nativeId)) throw new Error('Claude session IDs are UUIDs.');
    if (this.excludedSessionIds(false).has(nativeId)) throw new Error('This Claude session is already linked through another harness.');
    const existing = core.store.binding(core.id + '/' + nativeId);
    if (existing) return core.host.bindSession(core.id, { id: nativeId, cwd: existing.cwd, name: existing.label });
    const info = (await core.sdk.listSessions({ limit: 200 })).find(s => s.sessionId === nativeId);
    if (!info?.cwd) throw new Error('No saved Claude session has this ID.');
    if (await core.sdk.openElsewhere(nativeId)) throw new Error('This Claude session is open in another Claude process. Close it there first.');
    return core.host.bindSession(core.id, { id: nativeId, cwd: info.cwd, name: info.customTitle || compact(info.summary, 80) });
  }
}
