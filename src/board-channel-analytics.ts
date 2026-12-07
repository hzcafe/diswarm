import type { ActorView, BoardEventView, MessageView } from '@vercel/board';
import { activityMentions } from './board-activity.js';
import { boardPrincipal } from './board-authority.js';
import { channelMessagePages, visibleArchive } from './board-channel-export.js';
import { ConversationAnalytics, type AnalyticsMessage } from './conversation-analytics.js';
import type { ChannelManifest } from './msgboard-bundle.js';

type DirectoryActor = ActorView & { id: string };
type Api = <T>(path: string) => Promise<T>;
type Identity = (actor: string) => string;
type Archive = { manifest: ChannelManifest; keepDoc: boolean };
type Upload = (id: string) => { actor: string; created: number } | null;

function conversations(metrics: ConversationAnalytics, threads: Map<string, AnalyticsMessage[]>, path: string) {
  for (const messages of threads.values()) {
    messages.sort((a, b) => a.at - b.at || a.order - b.order);
    metrics.conversation(path, messages);
  }
}
function append(threads: Map<string, AnalyticsMessage[]>, id: string, message: AnalyticsMessage) {
  const thread = threads.get(id);
  if (thread) thread.push(message);
  else threads.set(id, [message]);
}

export class ChannelAnalytics {
  private agents: Set<string>;
  private people = new Set<string>();
  private metrics: ConversationAnalytics;
  private archivedMessages = 0;
  private uploads = new Map<string, { at: number; actor: string; bytes: number; dated: boolean }>();
  private actors?: DirectoryActor[];
  constructor(
    from: number,
    to: number,
    enrolled: string[],
    private api: Api,
    private display: Identity
  ) {
    this.agents = new Set(enrolled);
    this.metrics = new ConversationAnalytics(from, to, this.agents, this.people);
  }
  private identity(raw: string) {
    const decoded = this.display(raw);
    return boardPrincipal(decoded) === raw ? decoded : 'external:' + raw;
  }
  private async mentions(path: string, items: MessageView[]) {
    const result = new Map<string, Set<string>>();
    const addressed = items.filter((m) => this.metrics.inWindow(Date.parse(m.createdAt)) && m.text.includes('@'));
    if (!addressed.length) return result;
    this.actors ??= (await this.api<{ actors: DirectoryActor[] }>('/actors')).actors;
    const known = new Set(this.actors.map((a) => this.identity(a.id)));
    const current = new Map(addressed.map((m) => [m.id, m]));
    const candidates = new Set<string>();
    for (const m of addressed) {
      result.set(m.id, new Set([...activityMentions(m.text).direct].filter((t) => known.has(t))));
      for (const match of m.text.matchAll(/@(?:\[([^\]\s]+)\]|([\w./-]+))/g)) {
        if (match[1]) candidates.add(match[1]);
        if (match[2]) candidates.add(match[2].toLowerCase().replace(/[.,-]+$/, ''));
      }
    }
    for (const a of this.actors) {
      if (!candidates.has(a.id) && !(a.handle && candidates.has(a.handle.toLowerCase()))) continue;
      // Use the native mention matcher to decide whether each candidate in prose addresses this actor.
      const query = new URLSearchParams({ channel: path, mentions: a.id, all: '1', after: '0', wait: '0' });
      for (;;) {
        const page = await this.api<{ events: BoardEventView[]; cursor: string }>('/events?' + query);
        for (const event of page.events) {
          const m = event.message;
          if (m?.channel === path && current.get(m.id)?.revision === m.revision && current.get(m.id)?.text === m.text)
            result.get(m.id)?.add(this.identity(a.id));
        }
        if (page.cursor === query.get('after')) break;
        query.set('after', page.cursor);
      }
    }
    return result;
  }
  async channel(path: string, upload: Upload, archive?: Archive) {
    this.metrics.channelHistory(path, 0, null);
    const live: MessageView[] = [];
    for await (const page of channelMessagePages(this.api, path)) live.push(...page);
    const mentions = await this.mentions(path, live);
    const threads = new Map<string, AnalyticsMessage[]>(),
      authors = new Map(live.map((m) => [m.id, this.identity(m.by.actor)]));
    for (const m of live) {
      const at = Date.parse(m.createdAt),
        actor = authors.get(m.id)!,
        parent = m.replyTo ?? m.re;
      this.metrics.channelHistory(path, 1, at);
      if (this.metrics.inWindow(at))
        append(threads, m.re ?? m.id, {
          at,
          order: Number(m.id),
          body: m.text,
          actor,
          mentions: mentions.get(m.id) ?? [],
          replyAuthor: parent ? authors.get(parent) : undefined
        });
      for (const f of m.attachments) {
        const source = upload(f.id);
        const previous = this.uploads.get(f.id);
        if (!previous || (source && !previous.dated) || (!source && !previous.dated && at < previous.at))
          this.uploads.set(f.id, {
            at: source ? source.created * 1000 : at,
            actor: source?.actor ?? 'system:unknown-uploader',
            bytes: f.size,
            dated: !!source
          });
      }
    }
    conversations(this.metrics, threads, path);
    if (archive) this.archive(archive, path);
  }
  private archive(archive: Archive, path: string) {
    const m = archive.manifest;
    const actor = (id: number) => 'import:' + m.source.board_id + ':' + id;
    for (const p of m.principals) {
      if (p.identity_type === 'agent') this.agents.add(actor(p.id));
      if (p.identity_type === 'user') this.people.add(actor(p.id));
    }
    const threads = new Map<string, AnalyticsMessage[]>(),
      byId = new Map(m.messages.map((msg) => [msg.id, msg]));
    const roots = new Map<number, number>();
    const root = (id: number) => {
      let next = id;
      const chain: number[] = [];
      while (!roots.has(next)) {
        chain.push(next);
        const parent = byId.get(next)?.reply_to;
        if (parent == null) break;
        next = parent;
      }
      const r = roots.get(next) ?? next;
      for (const child of chain) roots.set(child, r);
      return r;
    };
    for (const msg of m.messages) {
      const at = msg.created_at * 1000;
      this.metrics.channelHistory(path, 1, at);
      if (!this.metrics.inWindow(at)) continue;
      this.archivedMessages++;
      const parent = msg.reply_to === null ? undefined : byId.get(msg.reply_to);
      append(threads, String(root(msg.id)), {
        at,
        order: msg.seq,
        body: msg.body,
        actor: actor(msg.sender_id),
        mentions: [],
        replyAuthor: parent ? actor(parent.sender_id) : undefined
      });
    }
    conversations(this.metrics, threads, path);
    for (const f of visibleArchive(m.source, archive).attachments)
      this.metrics.file('import:' + m.source.board_id + ':' + f.id, f.created_at * 1000, actor(f.uploader_id), f.size);
  }
  result() {
    let uploadsUsingPublicationTime = 0;
    for (const [id, file] of this.uploads) {
      this.metrics.file(id, file.at, file.actor, file.bytes);
      if (!file.dated && this.metrics.inWindow(file.at)) uploadsUsingPublicationTime++;
    }
    return {
      ...this.metrics.result(),
      coverage: { archivedMessagesWithoutMentionRecords: this.archivedMessages, uploadsUsingPublicationTime }
    };
  }
}
