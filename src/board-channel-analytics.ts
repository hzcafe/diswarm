import type { ActorView, MessageView } from '@vercel/board';
import { activityMentions } from './board-activity.js';
import { canonicalBoardActor } from './board-authority.js';
import { channelMessagePages, visitChannelEvents } from './board-channel-export.js';
import { byTime, ConversationAnalytics, type AnalyticsMessage } from './conversation-analytics.js';
import type { ImportedArchive } from './board-channel-history.js';
import { archiveThreads, linkedFiles } from './msgboard-bundle.js';

type DirectoryActor = ActorView & { id: string };
type Api = <T>(path: string) => Promise<T>;
type Upload = (id: string) => { actor: string; created: number } | null;

function addCandidates(text: string, candidates: Set<string>) {
  for (const [, bracketed, bare] of text.matchAll(/@(?:\[([^\]\s]+)\]|([\w./-]+))/g)) {
    if (bracketed) candidates.add(bracketed);
    if (bare) candidates.add(bare.toLowerCase().replace(/[.,-]+$/, ''));
  }
}

export class ChannelAnalytics {
  private readonly agents: Set<string>;
  private readonly people = new Set<string>();
  private readonly metrics: ConversationAnalytics;
  private archivedMessages = 0;
  private readonly uploads = new Map<string, { at: number; actor: string; bytes: number; dated: boolean }>();
  private actors?: DirectoryActor[];
  constructor(
    from: number,
    to: number,
    enrolled: string[],
    private readonly api: Api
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
      addCandidates(m.text, candidates);
    }
    for (const a of this.actors) {
      if (!candidates.has(a.id) && !(a.handle && candidates.has(a.handle.toLowerCase()))) continue;
      // Use the native mention matcher to decide whether each candidate in prose addresses this actor.
      await visitChannelEvents(this.api, path, ({ message }) => {
        if (!message || message.channel !== path) return;
        const shown = current.get(message.id);
        if (shown && shown.revision === message.revision && shown.text === message.text)
          {result.get(message.id)?.add(this.identity(a.id));}
      }, a.id);
    }
    return result;
  }
  private history<T>(path: string, rows: T[], project: (row: T) => AnalyticsMessage & { thread: string | number }) {
    const metrics = this.metrics;
    metrics.channelHistory(path, 0, null);
    function* inWindow() {
      for (const row of rows) {
        const message = project(row);
        metrics.channelHistory(path, 1, message.at);
        if (metrics.inWindow(message.at)) yield message;
      }
    }
    let count = 0;
    for (const thread of Map.groupBy(inWindow(), message => message.thread).values()) {
      thread.sort(byTime);
      metrics.conversation(path, thread);
      count += thread.length;
    }
    return count;
  }
  async channel(path: string, upload: Upload, archive?: ImportedArchive) {
    const live: MessageView[] = [];
    for await (const page of channelMessagePages(this.api, path)) live.push(...page);
    const mentions = await this.mentions(path, live);
    const authors = new Map(live.map(m => [m.id, this.identity(m.by.actor)]));
    this.history(path, live, m => {
      const parent = m.replyTo ?? m.re;
      return {
        thread: m.re ?? m.id, at: Date.parse(m.createdAt), order: Number(m.id),
        body: m.text, actor: this.identity(m.by.actor), mentions: mentions.get(m.id) ?? [],
        replyAuthor: parent ? authors.get(parent) : undefined
      };
    });
    for (const m of live) for (const f of m.attachments) this.upload(f, Date.parse(m.createdAt), upload(f.id));
    if (archive) this.archive(archive, path);
  }
  private upload(f: MessageView['attachments'][number], at: number, source: ReturnType<Upload>) {
    const previous = this.uploads.get(f.id);
    if (previous && (previous.dated || (!source && at >= previous.at))) return;
    this.uploads.set(f.id, {
      at: source ? source.created * 1000 : at,
      actor: source?.actor ?? 'system:unknown-uploader',
      bytes: f.size,
      dated: !!source
    });
  }
  private archive({ manifest: m, keepDoc }: ImportedArchive, path: string) {
    const actor = (id: number) => 'import:' + m.source.board_id + ':' + id;
    for (const p of m.principals) {
      if (p.identity_type === 'agent') this.agents.add(actor(p.id));
      if (p.identity_type === 'user') this.people.add(actor(p.id));
    }
    const { byId, root } = archiveThreads(m.messages);
    const links = linkedFiles(m);
    const usedFiles = new Set(!keepDoc && m.doc ? links(m.doc.body) : []);
    this.archivedMessages += this.history(path, m.messages, msg => {
      for (const id of links(msg.body, msg.attachments)) usedFiles.add(id);
      const parent = msg.reply_to === null ? undefined : byId.get(msg.reply_to);
      return {
        thread: root(msg.id), at: msg.created_at * 1000, order: msg.seq,
        body: msg.body, actor: actor(msg.sender_id), mentions: [],
        replyAuthor: parent ? actor(parent.sender_id) : undefined
      };
    });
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
