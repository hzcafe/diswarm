import type { ActorView, MessageView } from '@vercel/board';
import { activityMentions } from './board-activity.js';
import { canonicalBoardActor } from './board-authority.js';
import { channelMessagePages, visitChannelEvents } from './board-channel-export.js';
import { ConversationAnalytics, type AnalyticsMessage } from './conversation-analytics.js';
import { archiveThreads, linkedFiles, type ChannelManifest } from './msgboard-bundle.js';

type DirectoryActor = ActorView & { id: string };
type Api = <T>(path: string) => Promise<T>;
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
    private api: Api
  ) {
    this.agents = new Set(enrolled);
    this.metrics = new ConversationAnalytics(from, to, this.agents, this.people);
  }
  private identity(raw: string) {
    return canonicalBoardActor(raw) ?? 'external:' + raw;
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
      await visitChannelEvents(this.api, path, ({ message }) => {
        if (!message || message.channel !== path) return;
        const addressed = current.get(message.id);
        if (addressed && addressed.revision === message.revision && addressed.text === message.text)
          result.get(message.id)?.add(this.identity(a.id));
      }, a.id);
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
    const threads = new Map<string, AnalyticsMessage[]>();
    const { byId, root } = archiveThreads(m.messages);
    const links = linkedFiles(m);
    const usedFiles = new Set(!archive.keepDoc && m.doc ? links(m.doc.body) : []);
    for (const msg of m.messages) {
      for (const id of links(msg.body, msg.attachments)) usedFiles.add(id);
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
    for (const f of m.attachments) {
      if (usedFiles.has(f.id)) this.metrics.file('import:' + m.source.board_id + ':' + f.id, f.created_at * 1000, actor(f.uploader_id), f.size);
    }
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
